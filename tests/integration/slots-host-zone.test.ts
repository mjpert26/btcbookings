import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, truncateAll } from "../helpers/db";
import { invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { getAvailableSlots } from "@/server/booking/slots";
import { SlotTakenError, type BookingInput, type PublicSlot } from "@/server/booking/types";

const LA = "America/Los_Angeles";
const NY = "America/New_York";
/** Wednesday 2026-12-02, 12:00 in Los Angeles. */
const NOW = Date.parse("2026-12-02T20:00:00Z");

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

const weekdays = (start: string, end: string) =>
  Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [{ start, end }]]));

/** Local HH:mm start times on a local date. */
function on(slots: PublicSlot[], date: string, zone: string): string[] {
  return slots
    .map((s) => DateTime.fromISO(s.start, { zone }))
    .filter((d) => d.toISODate() === date)
    .map((d) => d.toFormat("HH:mm"));
}

const range = { from: new Date("2026-12-07T08:00:00Z"), to: new Date("2026-12-10T08:00:00Z"), now: NOW };

/** Books a local wall time through the public booking engine (the in-transaction check). */
function book(owner: BookingInput["owner"], eventSlug: string, localStart: string, zone: string, durationMin = 30) {
  const start = DateTime.fromISO(localStart, { zone }).toUTC().toISO()!;
  return createBooking({ owner, eventSlug, language: "en", start, durationMin, ...invitee() }, { now: NOW });
}

async function hostsOf(bookingId: string): Promise<string[]> {
  const rows = await sql<{ user_id: string }[]>`select user_id from app.booking_hosts where booking_id = ${bookingId} and active`;
  return rows.map((r) => r.user_id);
}

describe("all-day Outlook events in the busy cache", () => {
  it("block the Los Angeles host's local day, including rows cached before the fix", async () => {
    const host = await makeHost(sql, { timezone: LA, weekly: weekdays("09:00", "17:00") });
    const ev = await makeEvent(sql, { userId: host.id });
    // A row as the delta sync has always stored it: the event's dates at UTC midnight.
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as, is_all_day)
      values (${host.id}, 'pto', '2026-12-08T00:00Z', '2026-12-09T00:00Z', 'oof', true)
    `;
    const slots = await getAvailableSlots({ kind: "user", slug: host.slug }, ev.slug, "en", range);
    expect(on(slots, "2026-12-08", LA)).toEqual([]);
    const fullDay = on(slots, "2026-12-09", LA);
    expect(fullDay).toHaveLength(16);
    expect(on(slots, "2026-12-07", LA)).toEqual(fullDay);
    expect(fullDay.slice(-2)).toEqual(["16:00", "16:30"]);
  });

  it("refuse a booking late on the day off and accept one late on the day before", async () => {
    const host = await makeHost(sql, { timezone: LA, weekly: weekdays("09:00", "17:00") });
    const ev = await makeEvent(sql, { userId: host.id });
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as, is_all_day)
      values (${host.id}, 'pto', '2026-12-08T00:00Z', '2026-12-09T00:00Z', 'oof', true)
    `;
    const owner = { kind: "user" as const, slug: host.slug };
    await expect(book(owner, ev.slug, "2026-12-08T16:00", LA)).rejects.toBeInstanceOf(SlotTakenError);
    const before = await book(owner, ev.slug, "2026-12-07T16:00", LA);
    expect(await hostsOf(before.bookingId)).toEqual([host.id]);
  });
});

describe("team event types without a schedule", () => {
  it("use each host's working hours for the slot grid", async () => {
    const ny = await makeHost(sql, { timezone: NY, weekly: weekdays("09:30", "18:30") });
    const team = await makeTeam(sql, [ny.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { durations: [45] });
    const slots = await getAvailableSlots({ kind: "team", slug: team.slug }, ev.slug, "en", { ...range, duration: 45 });
    expect(on(slots, "2026-12-08", NY)).toEqual([
      "09:30", "10:15", "11:00", "11:45", "12:30", "13:15", "14:00", "14:45", "15:30", "16:15", "17:00", "17:45",
    ]);
  });

  it("keep slots that cross midnight UTC", async () => {
    const la = await makeHost(sql, { timezone: LA, weekly: weekdays("09:00", "17:00") });
    const team = await makeTeam(sql, [la.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { durations: [60] });
    await sql`update app.event_types set slot_interval_min = 30 where id = ${ev.id}`;
    const slots = await getAvailableSlots({ kind: "team", slug: team.slug }, ev.slug, "en", { ...range, duration: 60 });
    // 15:30-16:30 PST is 23:30-00:30 UTC.
    expect(on(slots, "2026-12-08", LA)).toContain("15:30");
    expect(on(slots, "2026-12-08", LA)).toHaveLength(15);
  });

  it("book the listed starts that the UTC grid did not offer", async () => {
    const ny = await makeHost(sql, { timezone: NY, weekly: weekdays("09:30", "18:30") });
    const la = await makeHost(sql, { timezone: LA, weekly: weekdays("09:00", "17:00") });
    const nyTeam = await makeTeam(sql, [ny.id]);
    const laTeam = await makeTeam(sql, [la.id]);
    const nyEvent = await makeEvent(sql, { teamId: nyTeam.id }, { mode: "round_robin", durations: [45] });
    const laEvent = await makeEvent(sql, { teamId: laTeam.id }, { mode: "round_robin", durations: [60] });
    await sql`update app.event_types set slot_interval_min = 30 where id = ${laEvent.id}`;

    const first = await book({ kind: "team", slug: nyTeam.slug }, nyEvent.slug, "2026-12-08T09:30", NY, 45);
    expect(await hostsOf(first.bookingId)).toEqual([ny.id]);
    // 15:30-16:30 PST crosses 00:00 UTC.
    const late = await book({ kind: "team", slug: laTeam.slug }, laEvent.slug, "2026-12-08T15:30", LA, 60);
    expect(await hostsOf(late.bookingId)).toEqual([la.id]);
    // A free start off the host's own grid (09:30 + 45-minute steps) is still refused.
    await expect(book({ kind: "team", slug: nyTeam.slug }, nyEvent.slug, "2026-12-08T14:30", NY, 45)).rejects.toBeInstanceOf(
      SlotTakenError,
    );
  });
});
