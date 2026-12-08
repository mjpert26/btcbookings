import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { installGraphMock, json, resetGraph, type GraphMock } from "../helpers/graph-mock";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { encryptSecret } from "@/server/crypto/aes";
import { deltaWindow, longestBookingWindowDays, syncDelta } from "@/server/graph/delta";

/**
 * Outlook changes after the start (spec 6.8): deleting or moving the event of a meeting that has
 * started neither cancels nor flags the booking, on auto_cancel and flag pages alike, so a host
 * cannot take a meeting out of the rep no-show check from Outlook. Changes before the start
 * behave as before. The sync's clock (syncDelta's `now`) decides what has started.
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
});
afterEach(() => resetGraph());

const NOW = new Date("2026-10-10T12:00:00Z");
const MIN = 60_000;
const LINK_1 = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=token-one";
const LINK_2 = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=token-two";
const LINK_1_RE = /\$deltatoken=token-one$/;
const INITIAL = /\/me\/calendarView\/delta\?startDateTime=/;

const iso = (d: Date) => d.toISOString().slice(0, 19);
const ev = (id: string, start: Date, end: Date) => ({
  id,
  iCalUId: `ical-${id}`,
  start: { dateTime: `${iso(start)}.0000000`, timeZone: "UTC" },
  end: { dateTime: `${iso(end)}.0000000`, timeZone: "UTC" },
  showAs: "busy",
  isAllDay: false,
  isCancelled: false,
});
const removed = (id: string) => ({ id, "@removed": { reason: "deleted" } });

async function withDeltaState(userId: string) {
  const w = deltaWindow(NOW, await longestBookingWindowDays());
  await sql`
    update app.calendar_connections set delta_link_enc = ${encryptSecret(LINK_1, userId)},
      delta_window_start = ${w.start}, delta_window_end = ${w.end}
    where user_id = ${userId}
  `;
}

/** A host's page with the given Outlook conflict policy (individual for auto_cancel, team for flag). */
async function page(hostId: string, policy: "auto_cancel" | "flag"): Promise<string> {
  if (policy === "auto_cancel") return makeIndividualEventType(sql, hostId, { policy });
  return (await makeTeamEventType(sql, { policy, mode: "round_robin" })).eventTypeId;
}

async function untouched(bookingId: string) {
  const [b] = await sql<{ status: string; flagged_reason: string | null }[]>`select status::text as status, flagged_reason from app.bookings where id = ${bookingId}`;
  const jobs = await sql`select kind from app.jobs where booking_id = ${bookingId}`;
  const audit = await sql`select action from app.audit_log where entity_id = ${bookingId}`;
  const [h] = await sql<{ active: boolean }[]>`select active from app.booking_hosts where booking_id = ${bookingId}`;
  return { status: b.status, flagged: b.flagged_reason, jobs: jobs.length, audit: audit.length, hostActive: h.active };
}
const UNTOUCHED = { status: "confirmed", flagged: null, jobs: 0, audit: 0, hostActive: true };

describe.each(["auto_cancel", "flag"] as const)("Outlook delta on a %s page", (policy) => {
  it("ignores a deleted event of a meeting in progress and of one that has ended", async () => {
    const host = await makeUser(sql);
    const et = await page(host.id, policy);
    const live = await makeBooking(sql, { eventTypeId: et, start: new Date(NOW.getTime() - 15 * MIN), end: new Date(NOW.getTime() + 15 * MIN), hosts: [{ userId: host.id, graphEventId: "own-live" }] });
    const ended = await makeBooking(sql, { eventTypeId: et, start: new Date(NOW.getTime() - 120 * MIN), end: new Date(NOW.getTime() - 90 * MIN), hosts: [{ userId: host.id, graphEventId: "own-ended" }] });
    await withDeltaState(host.id);
    mock.on("GET", LINK_1_RE, json(200, { value: [removed("own-live"), removed("own-ended")], "@odata.deltaLink": LINK_2 }));

    expect((await syncDelta(host.id, NOW)).conflicts).toEqual([]);
    expect(await untouched(live)).toEqual(UNTOUCHED);
    expect(await untouched(ended)).toEqual(UNTOUCHED);
  });

  it("ignores a started meeting's event that was moved", async () => {
    const host = await makeUser(sql);
    const et = await page(host.id, policy);
    const start = new Date(NOW.getTime() - 10 * MIN);
    const end = new Date(NOW.getTime() + 20 * MIN);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start, end, hosts: [{ userId: host.id, graphEventId: "own-moved" }] });
    await withDeltaState(host.id);
    mock.on("GET", LINK_1_RE, json(200, { value: [ev("own-moved", new Date(NOW.getTime() + 60 * MIN), new Date(NOW.getTime() + 90 * MIN))], "@odata.deltaLink": LINK_2 }));

    expect((await syncDelta(host.id, NOW)).conflicts).toEqual([]);
    expect(await untouched(bookingId)).toEqual(UNTOUCHED);
  });

  it("ignores a started meeting whose event is missing from a full round", async () => {
    const host = await makeUser(sql);
    const et = await page(host.id, policy);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start: new Date(NOW.getTime() - 5 * MIN), end: new Date(NOW.getTime() + 25 * MIN), hosts: [{ userId: host.id, graphEventId: "own-gone" }] });
    mock.on("GET", INITIAL, json(200, { value: [], "@odata.deltaLink": LINK_2 }));

    const report = await syncDelta(host.id, NOW);
    expect(report).toMatchObject({ mode: "full", conflicts: [] });
    expect(await untouched(bookingId)).toEqual(UNTOUCHED);
  });

  it("still acts on a deleted event before the meeting starts", async () => {
    const host = await makeUser(sql);
    const et = await page(host.id, policy);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start: new Date(NOW.getTime() + 5 * MIN), end: new Date(NOW.getTime() + 35 * MIN), hosts: [{ userId: host.id, graphEventId: "own-soon" }] });
    await withDeltaState(host.id);
    mock.on("GET", LINK_1_RE, json(200, { value: [removed("own-soon")], "@odata.deltaLink": LINK_2 }));

    expect((await syncDelta(host.id, NOW)).conflicts).toEqual([{ bookingId, kind: "deleted", policy }]);
    expect((await untouched(bookingId)).status).toBe(policy === "auto_cancel" ? "cancelled" : "flagged");
  });
});
