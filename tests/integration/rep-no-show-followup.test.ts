import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { runJobs } from "@/server/jobs/worker";
import { createRepNoShowHandlers } from "@/server/no-shows/jobs";
import { enqueueRepNoShowFollowup } from "@/server/no-shows/job-enqueue";
import { blockNetwork, fakeN8n, HOUR, LEAD, leadStatusAnswer, MINUTE, repWorld, resetSwitches, setMode, type FakeN8n, type RepWorld } from "./rep-no-show-fixtures";

/**
 * rep_no_show_followup (spec 6.7): 24 hours after the due time, the same lead_status read stores
 * the first user change after the due time in the check's evidence, and changes nothing else.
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

/** A decided rep no-show check with its follow-up job due now. */
async function decided(w: RepWorld): Promise<string> {
  const [c] = await sql<{ id: string }[]>`
    insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, evidence)
    values (${w.bookingId}, 1, ${w.due}, ${w.due}, ${w.rep.id}, 'record', 'rep_no_show', ${sql.json({ statusDetail: "Meeting Booked" })})
    returning id
  `;
  await enqueueRepNoShowFollowup(sql, { bookingId: w.bookingId, checkId: c.id, runAt: new Date(Date.now() - 1000) });
  return c.id;
}

const run = (n8n: FakeN8n | null) => runJobs(createRepNoShowHandlers({ sql, fetch: n8n?.fetch }), { sql, kinds: ["rep_no_show_followup"], maxJobs: 1 });
const check = async (id: string) => (await sql<{ outcome: string; evidence: Record<string, unknown> }[]>`select outcome, evidence from app.rep_no_show_checks where id = ${id}`)[0];

describe("rep_no_show_followup", () => {
  it("stores the first user change after the due time and nothing else", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const checkId = await decided(w);
    const at = (ms: number) => new Date(w.due.getTime() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    const changes = [
      { field: "Status", at: at(-MINUTE), actor: "integration", oldValue: "a", newValue: "b" },
      { field: "csbs__Status_Detail__c", at: at(2 * HOUR), actor: "integration", oldValue: "Meeting Booked", newValue: "Meeting Booked" },
      { field: "csbs__Status_Detail__c", at: at(5 * HOUR), actor: "user", oldValue: "Meeting Booked", newValue: "Meeting No Show" },
    ];
    const n8n = fakeN8n(() => ({ json: leadStatusAnswer({ changes }, { statusDetail: "Meeting No Show" }, w.start) }));
    await run(n8n);

    expect(n8n.calls).toHaveLength(1);
    expect(n8n.calls[0].body).toMatchObject({
      action: "lead_status",
      idempotencyKey: `${w.bookingId}:rep_no_show_followup:${checkId}`,
      leadId: LEAD,
      since: w.start.toISOString().replace(/\.\d{3}Z$/, "Z"),
    });
    const c = await check(checkId);
    expect(c.outcome).toBe("rep_no_show");
    expect(c.evidence).toMatchObject({ statusDetail: "Meeting Booked", lateAction: { at: at(5 * HOUR), field: "csbs__Status_Detail__c", actor: "user" } });
    const [job] = await sql`select status::text as status, result from app.jobs where kind = 'rep_no_show_followup'`;
    expect(job).toEqual({ status: "succeeded", result: { checkId, lateAction: { at: at(5 * HOUR), field: "csbs__Status_Detail__c", actor: "user" } } });
    expect(await sql`select id from app.booking_no_shows`).toEqual([]);
  });

  it("stores null without a late action, and says when the history could not be read", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const checkId = await decided(w);
    await run(fakeN8n(() => ({ json: leadStatusAnswer({}, {}, w.start) })));
    expect((await check(checkId)).evidence).toMatchObject({ lateAction: null });
    expect((await check(checkId)).evidence.lateActionUnavailable).toBeUndefined();

    const v = await repWorld(sql, { startH: -5 });
    const other = await decided(v);
    await run(fakeN8n(() => ({ json: leadStatusAnswer({ truncated: true }, {}, v.start) })));
    expect((await check(other)).evidence).toMatchObject({ lateAction: null, lateActionUnavailable: "history_unavailable" });
  });

  it("reads once, and not while the mode is off", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const checkId = await decided(w);
    await run(fakeN8n(() => ({ json: leadStatusAnswer({}, {}, w.start) })));
    await sql`update app.jobs set status = 'pending', run_at = now() where kind = 'rep_no_show_followup'`;
    const again = fakeN8n(() => ({ json: leadStatusAnswer({}, {}, w.start) }));
    await run(again);
    expect(again.calls).toHaveLength(0);
    void checkId;

    const v = await repWorld(sql, { startH: -5 });
    const off = await decided(v);
    setMode("off");
    const n8n = fakeN8n(() => ({ json: leadStatusAnswer({}, {}, v.start) }));
    await run(n8n);
    expect(n8n.calls).toHaveLength(0);
    expect((await check(off)).evidence.lateAction).toBeUndefined();
  });

  it("retries a transient failure", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const checkId = await decided(w);
    await run(fakeN8n(() => ({ status: 503, json: { status: "error", error: "down", retryable: true } })));
    const [job] = await sql`select status::text as status from app.jobs where kind = 'rep_no_show_followup'`;
    expect(job.status).toBe("failed");
    expect((await check(checkId)).evidence.lateAction).toBeUndefined();
  });
});
