import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import type { JobHandler } from "@/server/jobs/types";
import { runJobs } from "@/server/jobs/worker";
import { createRepNoShowHandlers, type RepNoShowJobDeps } from "@/server/no-shows/jobs";
import { runRepNoShowSweep } from "@/server/no-shows/sweep";
import { REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS, REP_NO_SHOW_LEAD_WAIT_MS } from "@/lib/no-show-rules";
import {
  blockNetwork,
  fakeN8n,
  HOUR,
  LEAD,
  leadStatusAnswer,
  MINUTE,
  OTHER_SF,
  REP_SF,
  repWorld,
  resetSwitches,
  setMode,
  type FakeN8n,
  type RepWorld,
} from "./rep-no-show-fixtures";

/**
 * rep_no_show_check (spec 6.3 handler steps 1 to 12): preconditions from the database, the
 * lead_status request, the decision, the recording transaction with its re-check, record-mode
 * silence, notify-mode side effects, retries and the error outcome.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetSwitches();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetSwitches();
  blockNetwork();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSwitches();
});

type CheckRow = {
  id: string;
  attempt: number;
  outcome: string;
  reason: string | null;
  mode: string | null;
  rep_user_id: string | null;
  checked_at: Date | null;
  evidence: Record<string, unknown>;
};

const checkRows = () => sql<CheckRow[]>`
  select id, attempt, outcome, reason, mode, rep_user_id, checked_at, evidence from app.rep_no_show_checks order by attempt
`;
const latestCheck = async () => (await checkRows()).at(-1)!;
const jobsOf = (kind: string) =>
  sql<{ id: string; status: string; payload: Record<string, unknown>; idempotency_key: string; run_at: Date; result: Record<string, unknown> | null; max_attempts: number; attempts: number; last_error: string | null }[]>`
    select id, status::text as status, payload, idempotency_key, run_at, result, max_attempts, attempts, last_error from app.jobs where kind = ${kind} order by created_at
  `;

/** Runs the sweep (when no check is pending) and then one rep_no_show_check job. */
async function runCheck(n8n: FakeN8n | null, deps: Partial<RepNoShowJobDeps> = {}) {
  const pending = await sql`select 1 from app.rep_no_show_checks where outcome = 'pending'`;
  if (!pending.length) await runRepNoShowSweep();
  const handlers: Record<string, JobHandler> = createRepNoShowHandlers({ sql, fetch: n8n?.fetch, ...deps });
  return runJobs(handlers, { sql, kinds: ["rep_no_show_check"], maxJobs: 1 });
}

const ok = (w: RepWorld, over: Record<string, unknown> = {}, lead: Record<string, unknown> = {}) =>
  fakeN8n(() => ({ json: leadStatusAnswer(over, lead, w.start) }));

describe("preconditions (no request to n8n)", () => {
  it("records mode_off when the mode is off at run time", async () => {
    const w = await repWorld(sql);
    setMode("record");
    await runRepNoShowSweep();
    setMode("off");
    const n8n = ok(w);
    await runCheck(n8n);
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason: "mode_off", mode: "off" });
    expect(n8n.calls).toHaveLength(0);
  });

  it.each([
    ["rescheduled", `update app.bookings set status = 'rescheduled' where id = $1`, "booking_not_live"],
    ["cancelled before the start", `update app.bookings set status = 'cancelled', cancelled_at = start_at - interval '1 minute' where id = $1`, "booking_not_live"],
    ["without an active primary", `update app.booking_hosts set active = false where booking_id = $1`, "no_host"],
    ["with a forced swap", `update app.booking_hosts set assignment = 'swap_forced', assigned_at = start_at - interval '5 hours' from app.bookings b where b.id = booking_id and booking_id = $1`, "forced_assignment"],
    ["with a late reassignment", `update app.booking_hosts set assigned_at = start_at - interval '1 hour' from app.bookings b where b.id = booking_id and booking_id = $1`, "late_assignment"],
    ["without an Outlook event", `update app.booking_hosts set graph_event_id = null where booking_id = $1`, "outlook_event_missing"],
    ["without a Lead", `update app.bookings set sf_lead_id = null, sf_lead_status = null where id = $1`, "no_lead"],
    ["with a skipped Lead", `update app.bookings set sf_lead_status = 'skipped' where id = $1`, "no_lead"],
  ])("records not_evaluated for a booking %s", async (_label, update, reason) => {
    const w = await repWorld(sql);
    setMode("record");
    await runRepNoShowSweep();
    await sql.unsafe(update, [w.bookingId]);
    const n8n = ok(w);
    await runCheck(n8n);
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason, mode: "record" });
    expect(n8n.calls).toHaveLength(0);
  });

  it("records cancelled_after_start with who cancelled and when, charged to no one", async () => {
    const w = await repWorld(sql);
    await sql`update app.bookings set status = 'cancelled', cancelled_at = start_at + interval '5 minutes', cancelled_by = 'host' where id = ${w.bookingId}`;
    await sql`update app.booking_hosts set active = false where booking_id = ${w.bookingId}`;
    setMode("notify");
    await runCheck(null);
    const c = await latestCheck();
    expect(c).toMatchObject({ outcome: "not_evaluated", reason: "cancelled_after_start", rep_user_id: w.rep.id });
    expect(c.evidence).toEqual({ cancelledByKind: "host", cancelledAt: new Date(w.start.getTime() + 5 * MINUTE).toISOString() });
    expect(await sql`select id from app.booking_no_shows`).toEqual([]);
  });

  it("records flagged with the flag category, and merchant_no_show for an active mark", async () => {
    const w = await repWorld(sql);
    await sql`update app.bookings set status = 'flagged', flagged_reason = 'The event was deleted from the host''s Outlook calendar.' where id = ${w.bookingId}`;
    setMode("record");
    await runCheck(null);
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason: "flagged", evidence: { flagCategory: "outlook_deleted" } });

    const v = await repWorld(sql, { startH: -5 });
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${v.bookingId}, 'merchant', ${v.rep.id}, 'host', 'web')`;
    await runCheck(null);
    const [m] = await sql<CheckRow[]>`select outcome, reason, rep_user_id from app.rep_no_show_checks where booking_id = ${v.bookingId}`;
    expect(m).toMatchObject({ outcome: "merchant_no_show", reason: null, rep_user_id: v.rep.id });
  });

  it("waits while the Lead job is open (pending or in a retry backoff), then records lead_pending", async () => {
    const w = await repWorld(sql);
    await sql`update app.bookings set sf_lead_id = null, sf_lead_status = 'pending' where id = ${w.bookingId}`;
    await sql`insert into app.jobs (kind, payload, booking_id, status) values ('sf_lead_create', ${sql.json({ bookingId: w.bookingId })}, ${w.bookingId}, 'failed')`;
    setMode("record");
    const report = await runCheck(null);
    expect(report).toMatchObject({ retried: 1 });
    const [job] = await jobsOf("rep_no_show_check");
    expect(job).toMatchObject({ status: "pending", attempts: 0 });
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now() + 14 * MINUTE);
    expect(await latestCheck()).toMatchObject({ outcome: "pending" });

    // 24 hours after the due time the check stops waiting.
    await sql`update app.jobs set run_at = now() where kind = 'rep_no_show_check'`;
    await runCheck(null, { clock: () => new Date(w.due.getTime() + REP_NO_SHOW_LEAD_WAIT_MS + MINUTE) });
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason: "lead_pending" });
  });
});

describe("evaluation", () => {
  it("asks n8n for the Lead's status since the start, as the rep (with the admin's override)", async () => {
    const w = await repWorld(sql);
    await sql`insert into app.salesforce_user_links (user_id, sf_user_id) values (${w.rep.id}, ${REP_SF})`;
    setMode("record");
    const n8n = ok(w);
    await runCheck(n8n);
    expect(n8n.calls).toHaveLength(1);
    expect(n8n.calls[0].body).toEqual({
      source: "btc-scheduler",
      contract: 1,
      action: "lead_status",
      idempotencyKey: `${w.bookingId}:rep_no_show_check:1`,
      bookingId: w.bookingId,
      leadId: LEAD,
      since: w.start.toISOString().replace(/\.\d{3}Z$/, "Z"),
      rep: { email: w.rep.email.toLowerCase(), sfUserId: REP_SF },
    });
  });

  it("record mode: writes a shadow record and the admin-only audit entry, and sends nothing", async () => {
    const w = await repWorld(sql);
    await sql`
      insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix)
      values ('https://hooks.example.com/rep', array['booking.rep_no_show'], 'enc', 'whsec_x')
    `;
    setMode("record");
    await runCheck(ok(w));

    const c = await latestCheck();
    expect(c).toMatchObject({ outcome: "rep_no_show", reason: null, mode: "record", rep_user_id: w.rep.id });
    expect(c.checked_at).not.toBeNull();
    expect(c.evidence).toMatchObject({ statusDetail: "Meeting Booked", ownerAtStartMatches: true, assignment: null, repTimeOff: false });

    const rows = await sql`select kind, user_id, mode, check_id, marked_by, marked_by_role, source, undone_at from app.booking_no_shows`;
    expect(rows).toEqual([{ kind: "rep", user_id: w.rep.id, mode: "record", check_id: c.id, marked_by: null, marked_by_role: "system", source: "system", undone_at: null }]);
    const [{ id: noShowId }] = await sql<{ id: string }[]>`select id from app.booking_no_shows`;

    const audit = await sql`select action, entity_type, entity_id, actor_user_id, via, after from app.audit_log`;
    expect(audit).toEqual([
      {
        action: "rep_no_show.recorded",
        entity_type: "rep_no_show",
        entity_id: noShowId,
        actor_user_id: null,
        via: "system",
        after: { bookingId: w.bookingId, userId: w.rep.id, checkId: c.id, attempt: 1, mode: "record" },
      },
    ]);
    // Invisible to the rep and the team admin; visible to managers and admins.
    for (const u of [w.rep, w.teamAdmin]) {
      expect(await withUser(u.id, (tx) => tx`select id from app.booking_no_shows`)).toHaveLength(0);
      expect(await withUser(u.id, (tx) => tx`select id from app.audit_log`)).toHaveLength(0);
    }
    expect(await withUser(w.manager.id, (tx) => tx`select id from app.booking_no_shows`)).toHaveLength(1);

    for (const kind of ["slack_dm_send", "slack_admin_alert", "sf_rep_no_show_task", "webhook_dispatch"]) expect(await jobsOf(kind), kind).toEqual([]);
    const [followup] = await jobsOf("rep_no_show_followup");
    expect(followup).toMatchObject({ payload: { bookingId: w.bookingId, checkId: c.id }, idempotency_key: `${w.bookingId}:rep_no_show_followup:${c.id}` });
    expect(followup.run_at.getTime()).toBe(w.due.getTime() + REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS);

    const [job] = await jobsOf("rep_no_show_check");
    expect(job).toMatchObject({ status: "succeeded", result: { checkId: c.id, attempt: 1, outcome: "rep_no_show", reason: null, mode: "record", noShowId } });
  });

  it("notify mode: DM, admin post, Task job, webhook and booking audit in the same transaction as the record", async () => {
    const w = await repWorld(sql);
    await sql`
      insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix)
      values ('https://hooks.example.com/rep', array['booking.rep_no_show'], 'enc', 'whsec_x')
    `;
    setMode("notify");
    await runCheck(ok(w));
    const [{ id: noShowId }] = await sql<{ id: string }[]>`select id from app.booking_no_shows where mode = 'notify'`;
    const c = await latestCheck();

    const [dm] = await jobsOf("slack_dm_send");
    expect(dm).toMatchObject({
      payload: { template: "rep_no_show", bookingId: w.bookingId, userId: w.rep.id, noShowId },
      idempotency_key: `${w.bookingId}:rep_no_show_dm:${noShowId}`,
    });
    const [post] = await jobsOf("slack_admin_alert");
    expect(post.idempotency_key).toBe(`${noShowId}:admin_post`);
    expect(String(post.payload.text)).toMatch(/^Rep no-show: Rob Rep, Intro Call, .+ E[SD]T\.\n<http:\/\/localhost:3000\/bookings\/[0-9a-f-]+\|Open booking>$/);
    expect(JSON.stringify(post.payload)).not.toMatch(/Jane|merchant\.example|5551234567/);
    const [task] = await jobsOf("sf_rep_no_show_task");
    expect(task).toMatchObject({ payload: { bookingId: w.bookingId, noShowId, action: "create" }, idempotency_key: `${w.bookingId}:sf_task:rep_no_show:${noShowId}` });
    const [hook] = await jobsOf("webhook_dispatch");
    expect(hook.payload).toMatchObject({ bookingId: w.bookingId, event: "booking.rep_no_show", noShowId });

    const audit = await sql`select action, entity_type, entity_id, via, after from app.audit_log`;
    expect(audit).toEqual([
      { action: "booking.rep_no_show", entity_type: "booking", entity_id: w.bookingId, via: "system", after: { noShowId, userId: w.rep.id, checkId: c.id, attempt: 1 } },
    ]);
    // The rep sees the notify record and its history entry.
    expect(await withUser(w.rep.id, (tx) => tx`select id from app.booking_no_shows`)).toHaveLength(1);
    expect(await withUser(w.rep.id, (tx) => tx`select action from app.audit_log`)).toEqual([{ action: "booking.rep_no_show" }]);
  });

  it("notify mode without REP_NO_SHOW_SF_TASK writes no Task job", async () => {
    const w = await repWorld(sql);
    setMode("notify", { REP_NO_SHOW_SF_TASK: "off" });
    await runCheck(ok(w));
    expect(await latestCheck()).toMatchObject({ outcome: "rep_no_show", mode: "notify" });
    expect(await jobsOf("sf_rep_no_show_task")).toEqual([]);
    expect(await jobsOf("slack_dm_send")).toHaveLength(1);
  });

  it("records held and not-evaluated answers without a record or follow-up", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const changed = [{ field: "csbs__Status_Detail__c", at: new Date(w.end.getTime() + 5 * MINUTE).toISOString(), actor: "user", oldValue: "Meeting Booked", newValue: "Meeting No Show" }];
    await runCheck(ok(w, { changes: changed }, { statusDetail: "Meeting No Show" }));
    expect(await latestCheck()).toMatchObject({ outcome: "held", reason: "status_detail_changed", rep_user_id: w.rep.id, mode: "notify" });

    const v = await repWorld(sql, { startH: -5 });
    await runCheck(ok(v, { otherRecords: { openLeads: 1, contacts: 0 } }));
    const [m] = await sql<CheckRow[]>`select outcome, reason from app.rep_no_show_checks where booking_id = ${v.bookingId}`;
    expect(m).toMatchObject({ outcome: "not_evaluated", reason: "multiple_records" });
    expect(await sql`select id from app.booking_no_shows`).toEqual([]);
    expect(await jobsOf("rep_no_show_followup")).toEqual([]);
    expect(await jobsOf("slack_dm_send")).toEqual([]);
  });

  it("records the rep's time off in the evidence (A15)", async () => {
    const w = await repWorld(sql);
    await sql`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone)
      values (${w.rep.id}, ${new Date(w.start.getTime() - HOUR)}, ${new Date(w.end.getTime() + HOUR)}, false, 'America/Chicago')
    `;
    setMode("record");
    await runCheck(ok(w));
    expect(await latestCheck()).toMatchObject({ outcome: "rep_no_show", evidence: { repTimeOff: true } });
  });

  it("charges a host swapped in more than 2 hours before the start only when they owned the Lead at the start", async () => {
    const w = await repWorld(sql);
    const newHost = await makeUser(sql, { name: "Nia New" });
    await sql`update app.booking_hosts set active = false, reassigned_at = start_at - interval '6 hours' from app.bookings b where b.id = booking_id and booking_id = ${w.bookingId}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, graph_event_id, active, assigned_at, assignment)
      select id, ${newHost.id}, 'primary', tstzrange(start_at, end_at), 'AAMkAD-new', true, start_at - interval '6 hours', 'swap'
      from app.bookings where id = ${w.bookingId}
    `;
    setMode("record");
    // The Lead was still owned by the previous rep at the start (owner sync off or skipped).
    await runCheck(ok(w, { owner: { atStart: OTHER_SF, now: OTHER_SF } }));
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason: "lead_owned_by_other", rep_user_id: newHost.id, evidence: { assignment: "swap" } });

    const v = await repWorld(sql, { startH: -5 });
    const other = await makeUser(sql, { name: "Nate New" });
    await sql`update app.booking_hosts set active = false, reassigned_at = start_at - interval '6 hours' from app.bookings b where b.id = booking_id and booking_id = ${v.bookingId}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, graph_event_id, active, assigned_at, assignment)
      select id, ${other.id}, 'primary', tstzrange(start_at, end_at), 'AAMkAD-new2', true, start_at - interval '6 hours', 'swap'
      from app.bookings where id = ${v.bookingId}
    `;
    const n8n = ok(v);
    await runCheck(n8n);
    expect(n8n.calls[0].body.rep).toEqual({ email: expect.stringMatching(/@bigthinkcapital\.com$/), sfUserId: null });
    const [r] = await sql`select user_id from app.booking_no_shows where booking_id = ${v.bookingId}`;
    expect(r.user_id).toBe(other.id);
  });

  it("gives a late check the same answer (changes after the due time do not count)", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const late = [{ field: "Status", at: new Date(w.due.getTime() + 3 * HOUR).toISOString(), actor: "user", oldValue: "a", newValue: "b" }];
    await runCheck(ok(w, { changes: late }), { clock: () => new Date(w.due.getTime() + 50 * HOUR) });
    expect(await latestCheck()).toMatchObject({ outcome: "rep_no_show" });
  });

  it("keeps Salesforce Ids out of the evidence and emails out of results and attempt logs", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const owners = [{ field: "Owner", at: new Date(w.end.getTime()).toISOString(), actor: "user", oldValue: REP_SF, newValue: OTHER_SF }];
    await runCheck(ok(w, { changes: owners, owner: { atStart: REP_SF, now: OTHER_SF } }));
    const c = await latestCheck();
    expect(c.outcome).toBe("rep_no_show");
    expect(JSON.stringify(c.evidence)).not.toMatch(/00[5QGT][A-Za-z0-9]{12}/);
    const attempts = await sql`select request_summary, error from app.job_attempts`;
    const results = await sql`select result from app.jobs`;
    for (const blob of [JSON.stringify(attempts), JSON.stringify(results), JSON.stringify(c.evidence)]) {
      expect(blob).not.toContain("@");
      expect(blob).not.toContain("Jane");
    }
  });
});

describe("recording transaction", () => {
  it("lets a merchant no-show marked during the n8n call win", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const n8n = fakeN8n(async () => {
      await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${w.bookingId}, 'merchant', ${w.rep.id}, 'host', 'web')`;
      return { json: leadStatusAnswer({}, {}, w.start) };
    });
    await runCheck(n8n);
    expect(await latestCheck()).toMatchObject({ outcome: "merchant_no_show" });
    expect(await sql`select kind from app.booking_no_shows`).toEqual([{ kind: "merchant" }]);
    expect(await jobsOf("slack_dm_send")).toEqual([]);
  });

  it("lets a cancellation or flag that arrived during the call win", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const n8n = fakeN8n(async () => {
      await sql`update app.bookings set status = 'flagged', flagged_reason = 'Reassignment needed: x' where id = ${w.bookingId}`;
      return { json: leadStatusAnswer({}, {}, w.start) };
    });
    await runCheck(n8n);
    expect(await latestCheck()).toMatchObject({ outcome: "not_evaluated", reason: "flagged", evidence: { flagCategory: "reassignment_needed" } });
  });

  it("a merchant mark after the record raises a dispute; mark then undo before the check triggers a re-check", async () => {
    const w = await repWorld(sql);
    setMode("record");
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${w.bookingId}, 'merchant', ${w.rep.id}, 'host', 'web')`;
    await runCheck(null);
    expect(await latestCheck()).toMatchObject({ attempt: 1, outcome: "merchant_no_show" });

    await withUser(w.rep.id, (tx) => tx`select app.undo_merchant_no_show(${w.bookingId}, null)`);
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 1 });
    const n8n = ok(w);
    await runCheck(n8n);
    expect(n8n.calls[0].body).toMatchObject({ idempotencyKey: `${w.bookingId}:rep_no_show_check:2`, since: w.start.toISOString().replace(/\.\d{3}Z$/, "Z") });
    expect(await latestCheck()).toMatchObject({ attempt: 2, outcome: "rep_no_show" });

    await withUser(w.rep.id, (tx) => tx`select * from app.mark_merchant_no_show(${w.bookingId}, null, 'web')`);
    const [rep] = await sql`select disputed_at is not null as disputed, undone_at from app.booking_no_shows where kind = 'rep'`;
    expect(rep).toEqual({ disputed: true, undone_at: null });
  });

  it("re-checks when the host's undo began before the check recorded merchant_no_show", async () => {
    const w = await repWorld(sql);
    setMode("record");
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${w.bookingId}, 'merchant', ${w.rep.id}, 'host', 'web')`;
    await runRepNoShowSweep();
    // The undo transaction starts first, so its now() is earlier, but the check takes the booking
    // lock first and records merchant_no_show; the undo commits after it with an earlier undone_at.
    await withUser(w.rep.id, async (tx) => {
      await tx`select 1`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      await runCheck(null);
      await tx`select app.undo_merchant_no_show(${w.bookingId}, null)`;
    });
    const [c] = await sql<{ outcome: string; checked_at: Date }[]>`select outcome, checked_at from app.rep_no_show_checks where attempt = 1`;
    const [m] = await sql<{ undone_at: Date }[]>`select undone_at from app.booking_no_shows where kind = 'merchant'`;
    expect(c.outcome).toBe("merchant_no_show");
    expect(m.undone_at.getTime()).toBeLessThan(c.checked_at.getTime());

    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 1 });
    const n8n = ok(w);
    await runCheck(n8n);
    expect(await latestCheck()).toMatchObject({ attempt: 2, outcome: "rep_no_show" });
  });

  it("does nothing when the check was already decided", async () => {
    const w = await repWorld(sql);
    setMode("record");
    await runCheck(ok(w));
    await sql`update app.jobs set status = 'pending', run_at = now() where kind = 'rep_no_show_check'`;
    const n8n = ok(w);
    await runCheck(n8n);
    expect(n8n.calls).toHaveLength(0);
    expect(await sql`select id from app.booking_no_shows`).toHaveLength(1);
    const [job] = await jobsOf("rep_no_show_check");
    expect(job.result).toMatchObject({ outcome: "rep_no_show", mode: "record" });
  });
});

describe("failures", () => {
  it("retries a transient failure with the check's budget and keeps the check pending", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const n8n = fakeN8n(() => ({ status: 503, json: { status: "error", error: "Salesforce unavailable", retryable: true } }));
    await runCheck(n8n);
    const [job] = await jobsOf("rep_no_show_check");
    expect(job).toMatchObject({ status: "failed", attempts: 1, max_attempts: 12 });
    expect(job.run_at.getTime()).toBeGreaterThan(Date.now() + 50_000);
    expect(await latestCheck()).toMatchObject({ outcome: "pending" });
    void w;
  });

  it("records error: attempts_exhausted on the last attempt and on a permanent failure", async () => {
    const w = await repWorld(sql);
    setMode("record");
    await runRepNoShowSweep();
    await sql`update app.jobs set attempts = max_attempts - 1 where kind = 'rep_no_show_check'`;
    await runCheck(fakeN8n(() => ({ status: 503, json: { status: "error", error: "down", retryable: true } })));
    expect(await latestCheck()).toMatchObject({ outcome: "error", reason: "attempts_exhausted", mode: "record", rep_user_id: w.rep.id });
    expect((await jobsOf("rep_no_show_check"))[0].status).toBe("dead");

    const v = await repWorld(sql, { startH: -5 });
    await runCheck(fakeN8n(() => ({ status: 422, json: { status: "error", error: "invalid lead", retryable: false } })));
    const [c] = await sql<CheckRow[]>`select outcome, reason from app.rep_no_show_checks where booking_id = ${v.bookingId}`;
    expect(c).toMatchObject({ outcome: "error", reason: "attempts_exhausted" });
    const [dead] = await sql`select status::text as status, result from app.jobs where kind = 'rep_no_show_check' and booking_id = ${v.bookingId}`;
    expect(dead).toMatchObject({ status: "dead", result: { outcome: "error", reason: "attempts_exhausted" } });

    // An admin retry puts the check back to pending (app.retry_sf_job).
    const [job] = await sql<{ id: string }[]>`select id from app.jobs where kind = 'rep_no_show_check' and booking_id = ${v.bookingId}`;
    await withUser(w.admin.id, (tx) => tx`select * from app.retry_sf_job(${job.id})`);
    await runCheck(ok(v));
    const [again] = await sql<CheckRow[]>`select outcome from app.rep_no_show_checks where booking_id = ${v.bookingId}`;
    expect(again.outcome).toBe("rep_no_show");
  });
});
