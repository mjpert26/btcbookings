import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { installGraphMock, resetGraph, type GraphMock } from "../helpers/graph-mock";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/worker";
import { graphHandlers } from "@/server/graph/jobs";
import { clearOldTeamsLink, enqueueGraphDelete } from "@/server/booking/side-effects";

/**
 * The Outlook removal after a host swap (spec 2.5): a delete whose payload names the role
 * 'primary' is skipped only when the user is again an active primary, so a former primary who
 * comes back as a collective co-host still loses the old organizer event. Payloads without a
 * role keep the 2-argument check.
 */

let sql: Sql;
let mock: GraphMock;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetGraph();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  mock = installGraphMock();
  mock.on("DELETE", /\/me\/events\/evt-old$/, new Response(null, { status: 204 }));
});
afterEach(() => resetGraph());

const start = new Date(Date.now() + 3 * 86_400_000);
const end = new Date(start.getTime() + 30 * 60_000);

/** A collective booking where `former` was the primary and is now on it as `role`. */
async function world(role: "primary" | "collective") {
  const former = await makeUser(sql, { name: "Ann Former" });
  const other = await makeUser(sql, { name: "Bob Other" });
  const { eventTypeId } = await makeTeamEventType(sql, { mode: "collective" });
  const hosts =
    role === "primary"
      ? [{ userId: former.id, role: "primary" as const }, { userId: other.id, role: "collective" as const }]
      : [{ userId: other.id, role: "primary" as const }, { userId: former.id, role: "collective" as const }];
  const bookingId = await makeBooking(sql, { eventTypeId, start, end, hosts });
  return { former, other, bookingId };
}

async function run(payload: Record<string, unknown>, key: string) {
  await enqueue(sql, { kind: "graph_event_delete", payload, idempotencyKey: key });
  await runJobs(graphHandlers, { sql, deadlineMs: 5000 });
  const [job] = await sql<{ status: string; result: Record<string, unknown> }[]>`
    select status, result from app.jobs where kind = 'graph_event_delete' and idempotency_key = ${key}
  `;
  return job;
}

describe("graph_event_delete with a role", () => {
  it("removes the old organizer event of a former primary who is now a collective co-host", async () => {
    const w = await world("collective");
    const job = await run({ bookingId: w.bookingId, userId: w.former.id, graphEventId: "evt-old", role: "primary" }, "r1");
    expect(job).toMatchObject({ status: "succeeded", result: { deleted: true } });
    expect(mock.callsTo("DELETE", /\/me\/events\/evt-old$/)).toHaveLength(1);
  });

  it("keeps the event of a former primary who is the active primary again", async () => {
    const w = await world("primary");
    const job = await run({ bookingId: w.bookingId, userId: w.former.id, graphEventId: "evt-old", role: "primary" }, "r2");
    expect(job).toMatchObject({ status: "succeeded", result: { skipped: "host_active_again" } });
    expect(mock.callsTo("DELETE", /evt-old/)).toHaveLength(0);
  });

  it("keeps the 2-argument check for payloads without a role", async () => {
    const w = await world("collective");
    const job = await run({ bookingId: w.bookingId, userId: w.former.id, graphEventId: "evt-old" }, "r3");
    expect(job).toMatchObject({ status: "succeeded", result: { skipped: "host_active_again" } });
    expect(mock.callsTo("DELETE", /evt-old/)).toHaveLength(0);
  });

  it("refuses a payload with an unknown role", async () => {
    const w = await world("collective");
    const job = await run({ bookingId: w.bookingId, userId: w.former.id, graphEventId: "evt-old", role: "owner" }, "r4");
    expect(job.status).toBe("dead");
    expect(mock.callsTo("DELETE", /evt-old/)).toHaveLength(0);
  });
});

describe("enqueueGraphDelete", () => {
  it("carries the role, waits until runAt and keys by user and suffix", async () => {
    const w = await world("collective");
    const runAt = new Date(Date.now() + 60_000);
    await enqueueGraphDelete(sql, w.bookingId, { userId: w.former.id, graphEventId: "evt-old" }, "swap-1", { role: "primary", runAt });
    const [job] = await sql<{ payload: Record<string, unknown>; idempotency_key: string; run_at: Date; booking_id: string }[]>`
      select payload, idempotency_key, run_at, booking_id from app.jobs where kind = 'graph_event_delete'
    `;
    expect(job).toMatchObject({
      payload: { bookingId: w.bookingId, userId: w.former.id, graphEventId: "evt-old", role: "primary" },
      idempotency_key: `${w.bookingId}:delete:${w.former.id}:swap-1`,
      run_at: runAt,
      booking_id: w.bookingId,
    });
  });

  it("leaves a dead primary removal on the booking page's failure list for the co-host", async () => {
    const w = await world("collective");
    const admin = await makeUser(sql, { role: "admin" });
    await enqueueGraphDelete(sql, w.bookingId, { userId: w.former.id, graphEventId: "evt-old" }, "swap-2", { role: "primary" });
    await sql`update app.jobs set status = 'dead', last_error = 'Graph said no' where kind = 'graph_event_delete'`;
    const rows = await withUser(admin.id, (tx) => tx`select user_id from app.booking_outlook_delete_failures(${w.bookingId})`);
    expect(rows).toEqual([{ user_id: w.former.id }]);
  });
});

describe("clearOldTeamsLink", () => {
  it("forgets the Teams link of Teams bookings only", async () => {
    const w = await world("primary");
    const { eventTypeId } = await makeTeamEventType(sql, { mode: "collective", locationType: "phone" });
    const later = new Date(end.getTime() + 3_600_000);
    const phone = await makeBooking(sql, { eventTypeId, start: later, end: new Date(later.getTime() + 1_800_000), locationType: "phone", hosts: [{ userId: w.other.id }] });
    await sql`update app.bookings set online_meeting_url = 'https://teams.example/join'`;
    await clearOldTeamsLink(sql, w.bookingId);
    await clearOldTeamsLink(sql, phone);
    const rows = await sql<{ id: string; online_meeting_url: string | null }[]>`select id, online_meeting_url from app.bookings`;
    const by = new Map(rows.map((r) => [r.id, r.online_meeting_url]));
    expect(by.get(w.bookingId)).toBeNull();
    expect(by.get(phone)).toBe("https://teams.example/join");
  });
});
