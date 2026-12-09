import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { runRepNoShowSweep } from "@/server/no-shows/sweep";
import { REP_NO_SHOW_CHECK_MAX_ATTEMPTS } from "@/server/no-shows/job-enqueue";
import { REP_NO_SHOW_SWEEP_BATCH } from "@/lib/no-show-rules";
import { GET } from "@/app/api/cron/salesforce-jobs/route";
import { anotherBooking, blockNetwork, HOUR, repWorld, resetSwitches, setMode, setSwitches } from "./rep-no-show-fixtures";

/**
 * The rep no-show sweep (spec 6.3 schedule): first checks of ended bookings, re-checks after an
 * undone merchant no-show, and nothing while the effective mode is off.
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

const checks = () => sql<{ booking_id: string; attempt: number; due_at: Date; outcome: string }[]>`
  select booking_id, attempt, due_at, outcome from app.rep_no_show_checks order by booking_id, attempt
`;
const checkJobs = () => sql<{ idempotency_key: string; max_attempts: number; payload: Record<string, unknown>; booking_id: string }[]>`
  select idempotency_key, max_attempts, payload, booking_id from app.jobs where kind = 'rep_no_show_check' order by idempotency_key
`;

describe("runRepNoShowSweep first checks", () => {
  it("does nothing while the mode is off or REP_NO_SHOW_SINCE is missing", async () => {
    await repWorld(sql);
    expect(await runRepNoShowSweep()).toEqual({ firstChecks: 0, rechecks: 0, mode: "off" });
    setSwitches({ REP_NO_SHOW_MODE: "notify" });
    expect(await runRepNoShowSweep()).toEqual({ firstChecks: 0, rechecks: 0, mode: "off" });
    expect(await checks()).toEqual([]);
    expect(await checkJobs()).toEqual([]);
  });

  it("selects a booking 30 minutes after its end, once, and enqueues its check", async () => {
    const w = await repWorld(sql);
    setMode("record");
    expect(await runRepNoShowSweep()).toEqual({ firstChecks: 1, rechecks: 0, mode: "record" });
    expect(await checks()).toEqual([{ booking_id: w.bookingId, attempt: 1, due_at: w.due, outcome: "pending" }]);
    expect(await checkJobs()).toEqual([
      {
        idempotency_key: `${w.bookingId}:rep_no_show_check:1`,
        max_attempts: REP_NO_SHOW_CHECK_MAX_ATTEMPTS,
        payload: { bookingId: w.bookingId, attempt: 1 },
        booking_id: w.bookingId,
      },
    ]);
    // Once across runs.
    setMode("notify");
    expect(await runRepNoShowSweep()).toEqual({ firstChecks: 0, rechecks: 0, mode: "notify" });
    expect(await checkJobs()).toHaveLength(1);
  });

  it("skips future, not yet due, too old, before the since time, cancelled before the start, rescheduled and imported bookings", async () => {
    const w = await repWorld(sql, { startH: 1 }); // future
    const notDue = await anotherBooking(sql, w, -0.6); // ended 6 minutes ago, due in 24 minutes
    const tooOld = await anotherBooking(sql, w, -26); // ended 25.5 hours ago
    const cancelledBefore = await anotherBooking(sql, w, -3, { status: "cancelled" });
    await sql`update app.bookings set cancelled_at = start_at - interval '1 hour', cancelled_by = 'invitee' where id = ${cancelledBefore}`;
    const rescheduled = await anotherBooking(sql, w, -4);
    await sql`update app.bookings set status = 'rescheduled' where id = ${rescheduled}`;
    const imported = await anotherBooking(sql, w, -5);
    await sql`update app.bookings set import_source = 'calendly' where id = ${imported}`;
    const beforeSince = await anotherBooking(sql, w, -8);
    setSwitches({ REP_NO_SHOW_MODE: "record", REP_NO_SHOW_SINCE: new Date(Date.now() - 7 * HOUR).toISOString() });

    expect(await runRepNoShowSweep()).toMatchObject({ firstChecks: 0 });
    void notDue;
    void tooOld;
    void beforeSince;
    expect(await checks()).toEqual([]);
  });

  it("selects flagged bookings and bookings cancelled at or after the start", async () => {
    const w = await repWorld(sql);
    await sql`update app.bookings set status = 'flagged', flagged_reason = 'x' where id = ${w.bookingId}`;
    const cancelledAfter = await anotherBooking(sql, w, -3, { status: "cancelled" });
    await sql`update app.bookings set cancelled_at = start_at, cancelled_by = 'host' where id = ${cancelledAfter}`;
    setMode("record");
    expect(await runRepNoShowSweep()).toMatchObject({ firstChecks: 2 });
    expect((await checks()).map((c) => c.booking_id).sort()).toEqual([w.bookingId, cancelledAfter].sort());
  });

  it("selects at most one batch per run, oldest first", async () => {
    const w = await repWorld(sql);
    await sql`
      insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
      select ${w.eventTypeId}, 'confirmed', now() - interval '3 hours' + make_interval(secs => i), now() - interval '150 minutes' + make_interval(secs => i),
             'Batch', 'batch@example.com', 'UTC', 'teams', md5(random()::text || i)
      from generate_series(1, ${REP_NO_SHOW_SWEEP_BATCH}) i
    `;
    setMode("record");
    expect(await runRepNoShowSweep()).toMatchObject({ firstChecks: REP_NO_SHOW_SWEEP_BATCH });
    // The fixture's booking ended last and waits for the next run.
    expect((await checks()).some((c) => c.booking_id === w.bookingId)).toBe(false);
    expect(await runRepNoShowSweep()).toMatchObject({ firstChecks: 1 });
  });
});

describe("runRepNoShowSweep re-checks", () => {
  async function decidedMerchant(w: { bookingId: string; due: Date }, checkedAt: Date) {
    await sql`
      insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, outcome, mode)
      values (${w.bookingId}, 1, ${w.due}, ${checkedAt}, 'merchant_no_show', 'record')
    `;
    const [m] = await sql<{ id: string }[]>`
      insert into app.booking_no_shows (booking_id, kind, marked_by_role, source, created_at)
      values (${w.bookingId}, 'merchant', 'host', 'web', ${new Date(checkedAt.getTime() - HOUR)})
      returning id
    `;
    return m.id;
  }

  it("re-checks with the original window after the merchant no-show is undone", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const markId = await decidedMerchant(w, new Date(Date.now() - 30 * 60_000));
    expect(await runRepNoShowSweep()).toMatchObject({ firstChecks: 0, rechecks: 0 });

    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'host' where id = ${markId}`;
    expect(await runRepNoShowSweep()).toEqual({ firstChecks: 0, rechecks: 1, mode: "record" });
    expect((await checks()).map((c) => [c.attempt, c.due_at, c.outcome])).toEqual([
      [1, w.due, "merchant_no_show"],
      [2, w.due, "pending"],
    ]);
    expect((await checkJobs()).map((j) => j.idempotency_key)).toEqual([`${w.bookingId}:rep_no_show_check:2`]);
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 0 });
  });

  it("re-checks an undo whose undone_at is earlier than checked_at (its transaction began first)", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const markId = await decidedMerchant(w, new Date(Date.now() - 30 * 60_000));
    await sql`update app.booking_no_shows set undone_at = now() - interval '31 minutes', undone_by_role = 'host' where id = ${markId}`;
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 1 });
    expect((await checks()).map((c) => [c.attempt, c.due_at, c.outcome])).toEqual([
      [1, w.due, "merchant_no_show"],
      [2, w.due, "pending"],
    ]);
  });

  it("does not re-check a mark undone more than 30 days ago, or one marked again", async () => {
    const w = await repWorld(sql);
    setMode("record");
    const markId = await decidedMerchant(w, new Date(Date.now() - 40 * 24 * HOUR));
    await sql`update app.booking_no_shows set undone_at = now() - interval '31 days', undone_by_role = 'host' where id = ${markId}`;
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 0 });

    // Undone recently but marked again: the active mark still stands.
    await sql`update app.booking_no_shows set undone_at = now() - interval '1 minute' where id = ${markId}`;
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'host', 'web')`;
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 0 });
    expect(await checks()).toHaveLength(1);
  });

  it("does not re-check while the mode is off", async () => {
    const w = await repWorld(sql);
    const markId = await decidedMerchant(w, new Date(Date.now() - 30 * 60_000));
    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'host' where id = ${markId}`;
    expect(await runRepNoShowSweep()).toMatchObject({ rechecks: 0, mode: "off" });
  });
});

describe("GET /api/cron/salesforce-jobs", () => {
  it("refuses requests without the cron secret and runs nothing", async () => {
    await repWorld(sql);
    setMode("record");
    const res = await GET(new Request("http://localhost/api/cron/salesforce-jobs", { headers: { authorization: "Bearer wrong" } }));
    expect(res.status).toBe(401);
    expect(await checks()).toEqual([]);
  });

  it("runs the sweep first", async () => {
    const w = await repWorld(sql);
    // No Lead, so the check that the lane then runs ends without asking n8n.
    await sql`update app.bookings set sf_lead_id = null, sf_lead_status = null where id = ${w.bookingId}`;
    setMode("record");
    const res = await GET(new Request("http://localhost/api/cron/salesforce-jobs", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ sweep: { firstChecks: 1, rechecks: 0, mode: "record" }, claimed: 1 });
  });
});
