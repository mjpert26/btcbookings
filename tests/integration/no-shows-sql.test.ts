import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql, type Tx } from "@/server/db/client";
import { handleWebhookDispatch } from "@/server/webhooks/jobs";

/**
 * Migrations 20261209120300_no_shows.sql and 20261209120400_webhook_no_show_events.sql:
 * row-level security of app.booking_no_shows and app.rep_no_show_checks per role and mode, the
 * SECURITY DEFINER functions with their refusals, disputes, the webhook trigger, the webhook
 * event checks and the 4-argument enqueue.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR);

/** A team page with a host, a page-team admin, a manager, an admin and another rep. */
async function world(opts: { startH?: number; endH?: number } = {}) {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const teamAdmin = await makeUser(sql);
  const host = await makeUser(sql);
  const other = await makeUser(sql);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    hosts: [{ userId: host.id }],
    start: at(opts.startH ?? -1),
    end: at(opts.endH ?? -0.5),
  });
  return { admin, manager, teamAdmin, host, other, teamId, eventTypeId, bookingId };
}

async function repRow(bookingId: string, userId: string, mode: "record" | "notify"): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, sf_task_id)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}, ${mode === "notify" ? "00THp00000xYzAbMAK" : null})
    returning id
  `;
  return r.id;
}

const mark = (bookingId: string, note: string | null = null, source = "web") => (tx: Tx) =>
  tx<{ id: string; created: boolean }[]>`select id, created from app.mark_merchant_no_show(${bookingId}, ${note}, ${source})`;
const undo = (bookingId: string, reason: string | null = null) => (tx: Tx) =>
  tx<{ id: string }[]>`select app.undo_merchant_no_show(${bookingId}, ${reason}) as id`;
const clear = (bookingId: string, reason: string) => (tx: Tx) =>
  tx<{ no_show_id: string; mode: string; task_job_id: string | null }[]>`select * from app.clear_rep_no_show(${bookingId}, ${reason})`;
const keep = (bookingId: string, note: string | null = null) => (tx: Tx) =>
  tx<{ no_show_id: string; mode: string }[]>`select * from app.keep_rep_no_show(${bookingId}, ${note})`;

describe("booking_no_shows visibility", () => {
  it("shows record-mode rep rows to managers and admins only", async () => {
    const w = await world();
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${w.bookingId}, 'merchant', ${w.host.id}, 'host', 'web')`;
    await repRow(w.bookingId, w.host.id, "record");
    const kinds = async (userId: string) =>
      (await withUser(userId, (tx) => tx<{ kind: string }[]>`select kind from app.booking_no_shows order by kind`)).map((r) => r.kind);
    expect(await kinds(w.admin.id)).toEqual(["merchant", "rep"]);
    expect(await kinds(w.manager.id)).toEqual(["merchant", "rep"]);
    expect(await kinds(w.host.id)).toEqual(["merchant"]);
    expect(await kinds(w.teamAdmin.id)).toEqual(["merchant"]);
    expect(await kinds(w.other.id)).toEqual([]);
  });

  it("shows notify-mode rep rows to anyone who can read the booking", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    for (const u of [w.admin, w.manager, w.host, w.teamAdmin]) {
      expect(await withUser(u.id, (tx) => tx`select id from app.booking_no_shows`), u.id).toHaveLength(1);
    }
  });

  it("hides everything from a host who was reassigned away", async () => {
    const w = await world();
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`;
    await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${w.bookingId}`;
    expect(await withUser(w.host.id, (tx) => tx`select id from app.booking_no_shows`)).toHaveLength(0);
  });

  it("never lets app_user read sf_task_id or write rows directly", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    await expect(withUser(w.admin.id, (tx) => tx`select sf_task_id from app.booking_no_shows`)).rejects.toThrow(/permission denied/);
    await expect(
      withUser(w.admin.id, (tx) => tx`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`),
    ).rejects.toThrow(/permission denied/);
    await expect(withUser(w.admin.id, (tx) => tx`update app.booking_no_shows set undone_at = now()`)).rejects.toThrow(/permission denied/);
  });

  it("shows rep_no_show_checks to managers and admins only", async () => {
    const w = await world();
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at) values (${w.bookingId}, 1, now())`;
    expect(await withUser(w.manager.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(1);
    expect(await withUser(w.admin.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(1);
    expect(await withUser(w.host.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(0);
    expect(await withUser(w.teamAdmin.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(0);
  });

  it("enforces one active row per kind and one rep row per booking", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "record");
    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'admin'`;
    await expect(repRow(w.bookingId, w.host.id, "record")).rejects.toThrow(/booking_no_shows_one_rep_idx/);
    await expect(
      sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source, mode) values (${w.bookingId}, 'merchant', 'host', 'web', 'record')`,
    ).rejects.toThrow(/booking_no_shows_rep_mode/);
  });
});

describe("app.mark_merchant_no_show", () => {
  it("lets an active host mark once the meeting started, and replays without a second row", async () => {
    const w = await world();
    const [first] = await withUser(w.host.id, mark(w.bookingId, " Merchant did not join "));
    expect(first.created).toBe(true);
    const [again] = await withUser(w.host.id, mark(w.bookingId));
    expect(again).toEqual({ id: first.id, created: false });
    const rows = await sql`select marked_by, marked_by_role, source, note from app.booking_no_shows`;
    expect(rows).toEqual([{ marked_by: w.host.id, marked_by_role: "host", source: "web", note: "Merchant did not join" }]);
  });

  it("refuses before the start (BTC21), unreadable bookings (P0002) and other callers (BTC20)", async () => {
    const w = await world({ startH: 1, endH: 1.5 });
    await expect(withUser(w.host.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC21" });
    const started = await world();
    await expect(withUser(started.other.id, mark(started.bookingId))).rejects.toMatchObject({ code: "P0002" });
    await expect(withUser(started.teamAdmin.id, mark(started.bookingId))).rejects.toMatchObject({ code: "BTC20" });
    await expect(withUser(started.manager.id, mark(started.bookingId))).rejects.toMatchObject({ code: "BTC20" });
  });

  it("limits hosts to 7 days after the end; admins may mark any time", async () => {
    const w = await world({ startH: -24 * 8, endH: -24 * 8 + 0.5 });
    await expect(withUser(w.host.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC20" });
    const [r] = await withUser(w.admin.id, mark(w.bookingId, null, "api"));
    expect(r.created).toBe(true);
    const [row] = await sql`select marked_by_role, source from app.booking_no_shows`;
    expect(row).toEqual({ marked_by_role: "admin", source: "api" });
  });

  it("refuses imported (BTC25) and bookings that are not live (BTC22), and bad input (22023)", async () => {
    const w = await world();
    await expect(withUser(w.host.id, mark(w.bookingId, null, "system"))).rejects.toMatchObject({ code: "22023" });
    await expect(withUser(w.host.id, mark(w.bookingId, "x".repeat(501)))).rejects.toMatchObject({ code: "22023" });
    await sql`update app.bookings set status = 'cancelled', cancelled_at = now() where id = ${w.bookingId}`;
    await expect(withUser(w.admin.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC22" });
    await sql`update app.bookings set status = 'confirmed', import_source = 'calendly' where id = ${w.bookingId}`;
    await expect(withUser(w.admin.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC25" });
  });

  it("refuses while an admin is signed in as someone (BTC24)", async () => {
    const w = await world();
    await expect(withUser({ id: w.host.id, impersonator: { id: w.admin.id } }, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC24" });
    await expect(withUser({ id: w.host.id, impersonator: { id: w.admin.id } }, undo(w.bookingId))).rejects.toMatchObject({ code: "BTC24" });
  });

  it("raises a dispute on an active rep row without naming it, audited admin-only", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "record");
    const [r] = await withUser(w.host.id, mark(w.bookingId));
    expect(r.created).toBe(true);
    const [rep] = await sql`select disputed_at is not null as disputed, disputed_by, dispute_closed_at from app.booking_no_shows where id = ${repId}`;
    expect(rep).toEqual({ disputed: true, disputed_by: w.host.id, dispute_closed_at: null });
    const audit = await sql`select action, entity_type, entity_id, actor_user_id, via from app.audit_log`;
    expect(audit).toEqual([{ action: "rep_no_show.dispute", entity_type: "rep_no_show", entity_id: repId, actor_user_id: w.host.id, via: "web" }]);
    expect(await withUser(w.host.id, (tx) => tx`select id from app.audit_log`)).toHaveLength(0);
  });
});

describe("app.undo_merchant_no_show", () => {
  it("undoes the active mark and withdraws the dispute it raised", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "notify");
    const [m] = await withUser(w.host.id, mark(w.bookingId));
    const [u] = await withUser(w.host.id, undo(w.bookingId, "Merchant joined late"));
    expect(u.id).toBe(m.id);
    const [row] = await sql`select undone_by, undone_by_role, undo_reason from app.booking_no_shows where id = ${m.id}`;
    expect(row).toEqual({ undone_by: w.host.id, undone_by_role: "host", undo_reason: "Merchant joined late" });
    const [rep] = await sql`select dispute_closed_at is not null as closed, dispute_closed_by from app.booking_no_shows where id = ${repId}`;
    expect(rep).toEqual({ closed: true, dispute_closed_by: w.host.id });
    await expect(withUser(w.host.id, undo(w.bookingId))).rejects.toMatchObject({ code: "BTC23" });
  });
});

describe("app.clear_rep_no_show and app.keep_rep_no_show", () => {
  it("are admin-only and need a reason of 3 to 500 characters to clear", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    await expect(withUser(w.manager.id, clear(w.bookingId, "Rep was on the call"))).rejects.toMatchObject({ code: "42501" });
    await expect(withUser(w.admin.id, clear(w.bookingId, "no"))).rejects.toMatchObject({ code: "22023" });
    await expect(withUser(w.manager.id, keep(w.bookingId))).rejects.toMatchObject({ code: "42501" });
  });

  it("clears a notify row and enqueues the Task clear job; a record row gets no job", async () => {
    const notify = await world();
    const notifyId = await repRow(notify.bookingId, notify.host.id, "notify");
    const [c] = await withUser(notify.admin.id, clear(notify.bookingId, "Rep was on the call"));
    expect(c.no_show_id).toBe(notifyId);
    expect(c.mode).toBe("notify");
    const [job] = await sql`select id, payload, idempotency_key, max_attempts from app.jobs where kind = 'sf_rep_no_show_task'`;
    expect(job.id).toBe(c.task_job_id);
    expect(job.payload).toEqual({ bookingId: notify.bookingId, noShowId: notifyId, action: "clear" });
    expect(job.idempotency_key).toBe(`${notify.bookingId}:sf_task:rep_no_show_clear:${notifyId}`);
    await expect(withUser(notify.admin.id, clear(notify.bookingId, "Again"))).rejects.toMatchObject({ code: "BTC23" });

    const record = await world();
    await repRow(record.bookingId, record.host.id, "record");
    const [r] = await withUser(record.admin.id, clear(record.bookingId, "Rep was on the call"));
    expect(r).toMatchObject({ mode: "record", task_job_id: null });
  });

  it("closes an open dispute on clear and on keep", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "record");
    await expect(withUser(w.admin.id, keep(w.bookingId))).rejects.toMatchObject({ code: "BTC23" });
    await withUser(w.host.id, mark(w.bookingId));
    const [k] = await withUser(w.admin.id, keep(w.bookingId, "Rep confirmed the merchant joined"));
    expect(k).toEqual({ no_show_id: repId, mode: "record" });
    const [kept] = await sql`select undone_at, dispute_closed_by from app.booking_no_shows where id = ${repId}`;
    expect(kept).toEqual({ undone_at: null, dispute_closed_by: w.admin.id });

    // Clearing a disputed record also closes its dispute.
    const c = await world();
    const clearedId = await repRow(c.bookingId, c.host.id, "record");
    await withUser(c.host.id, mark(c.bookingId));
    const [open] = await sql`select disputed_at is not null as disputed, dispute_closed_at from app.booking_no_shows where id = ${clearedId}`;
    expect(open).toEqual({ disputed: true, dispute_closed_at: null });
    await withUser(c.admin.id, clear(c.bookingId, "Rep was on the call"));
    const [cleared] = await sql`
      select undone_at is not null as undone, dispute_closed_at is not null as closed, dispute_closed_by
      from app.booking_no_shows where id = ${clearedId}
    `;
    expect(cleared).toEqual({ undone: true, closed: true, dispute_closed_by: c.admin.id });
  });
});

describe("no-show webhook trigger", () => {
  it("enqueues events with the row id; rep events only in notify mode", async () => {
    const w = await world();
    await sql`
      insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix)
      values ('https://hooks.example.com/btc', ${["booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"]}, 'x', 'whsec_x')
    `;
    const [m] = await withUser(w.host.id, mark(w.bookingId));
    await withUser(w.host.id, undo(w.bookingId));
    await repRow(w.bookingId, w.host.id, "record");
    const other = await world();
    const notifyId = await repRow(other.bookingId, other.host.id, "notify");
    await withUser(other.admin.id, clear(other.bookingId, "Rep was on the call"));

    const jobs = await sql<{ idempotency_key: string; payload: Record<string, unknown> }[]>`
      select idempotency_key, payload from app.jobs where kind = 'webhook_dispatch' order by created_at, idempotency_key
    `;
    expect(jobs.map((j) => [j.payload.event, j.payload.noShowId, j.idempotency_key])).toEqual([
      ["booking.no_show", m.id, `${w.bookingId}:webhook:booking.no_show:${m.id}`],
      ["booking.no_show_removed", m.id, `${w.bookingId}:webhook:booking.no_show_removed:${m.id}`],
      ["booking.rep_no_show", notifyId, `${other.bookingId}:webhook:booking.rep_no_show:${notifyId}`],
      ["booking.rep_no_show_cleared", notifyId, `${other.bookingId}:webhook:booking.rep_no_show_cleared:${notifyId}`],
    ]);
  });

  it("enqueues nothing while no endpoint subscribes", async () => {
    const w = await world();
    await withUser(w.host.id, mark(w.bookingId));
    expect(await sql`select id from app.jobs where kind = 'webhook_dispatch'`).toEqual([]);
  });

  it("ignores imported bookings", async () => {
    const w = await world();
    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/btc', ${["booking.no_show"]}, 'x', 'whsec_x')`;
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`;
    expect(await sql`select id from app.jobs where kind = 'webhook_dispatch'`).toEqual([]);
  });
});

describe("webhook event checks", () => {
  async function endpoint(events: string[], teamId: string | null = null) {
    return sql`
      insert into app.webhook_endpoints (url, events, team_id, secret_enc, secret_prefix)
      values ('https://hooks.example.com/btc', ${events}, ${teamId}, 'x', 'whsec_x')
      returning id
    `;
  }

  it("accepts the four no-show events and keeps rep events off team-limited endpoints", async () => {
    const { teamId } = await makeTeamEventType(sql);
    await endpoint(["booking.created", "booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"]);
    await endpoint(["booking.no_show", "booking.no_show_removed"], teamId);
    await expect(endpoint(["booking.rep_no_show"], teamId)).rejects.toThrow(/webhook_endpoints_rep_events_unscoped/);
    await expect(endpoint(["booking.rep_no_show_cleared", "booking.created"], teamId)).rejects.toThrow(/webhook_endpoints_rep_events_unscoped/);
    await expect(endpoint(["booking.unknown"])).rejects.toThrow(/webhook_endpoints_events_check/);
  });

  it("merges extra keys into the dispatch payload with the 4-argument enqueue, and keeps the 3-argument one", async () => {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: at(48), end: at(48.5) });
    await endpoint(["booking.no_show", "booking.cancelled"]);
    const noShowId = randomUUID();
    await sql`select app.enqueue_booking_webhook(${bookingId}, 'booking.no_show', ${"k4:" + bookingId}, ${sql.json({ noShowId, bookingId: "spoofed" })})`;
    await sql`select app.enqueue_booking_webhook(${bookingId}, 'booking.cancelled', ${"k3:" + bookingId})`;
    const jobs = await sql<{ payload: Record<string, unknown> }[]>`select payload from app.jobs where kind = 'webhook_dispatch' order by idempotency_key desc`;
    expect(jobs[0].payload).toMatchObject({ bookingId, event: "booking.no_show", noShowId });
    expect(jobs[1].payload).toMatchObject({ bookingId, event: "booking.cancelled" });
    expect(jobs[1].payload).not.toHaveProperty("noShowId");
  });
});

describe("webhook dispatch of no-show events", () => {
  it("never sends them with the full booking body before the slim body exists", async () => {
    const w = await world();
    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/btc', ${["booking.no_show"]}, 'x', 'whsec_x')`;
    const out = await handleWebhookDispatch(
      { payload: { bookingId: w.bookingId, event: "booking.no_show", eventId: randomUUID(), occurredAt: new Date().toISOString(), noShowId: randomUUID() } },
      { sql },
    );
    expect(out).toEqual({ result: { skipped: "no_show_body_unavailable" } });
    expect(await sql`select id from app.webhook_deliveries`).toEqual([]);
  });
});
