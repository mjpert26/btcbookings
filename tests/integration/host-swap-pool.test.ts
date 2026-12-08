import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { loadAvailability, loadEventTypeById, loadPoolHost } from "@/server/booking/load";
import { confirmSlot, insertBookingHosts } from "@/server/booking/engine";

/**
 * Engine inputs for one chosen user (spec 2.2 and 2.8): loadPoolHost, own schedules with
 * loadAvailability({ hostSchedules: true }), confirmSlot for a fixed pool, and the assignment
 * columns written by insertBookingHosts.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(5);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const NY = "America/New_York";
const MONDAY_ONLY_9_TO_10 = { mon: [{ start: "09:00", end: "10:00" }], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] };

/** A Monday at least a week ahead, at a local New York time. */
function nextMonday(time: string): number {
  const [hour, minute] = time.split(":").map(Number);
  let d = DateTime.now().setZone(NY).plus({ days: 7 }).startOf("day");
  while (d.weekday !== 1) d = d.plus({ days: 1 });
  return d.set({ hour, minute }).toMillis();
}

async function loaded(eventTypeId: string) {
  const l = await loadEventTypeById(sql, eventTypeId);
  if (!l) throw new Error("event type not found");
  return l;
}

describe("loadPoolHost", () => {
  it("loads one active user with their settings, without a team", async () => {
    const bob = await makeHost(sql, { name: "Bob", timezone: "America/Chicago" });
    await sql`update app.user_settings set unavailable_show_as = ${["busy", "oof"]}, daily_booking_cap = 4 where user_id = ${bob.id}`;
    expect(await loadPoolHost(sql, bob.id, null)).toMatchObject({
      userId: bob.id,
      teamMemberId: null,
      name: "Bob",
      timezone: "America/Chicago",
      eligible: true,
      isRequired: true,
      dailyCap: 4,
      unavailableShowAs: ["busy", "oof"],
    });
  });

  it("adds the user's active member row on a team page, and loads non-members without one", async () => {
    const member = await makeHost(sql);
    const outsider = await makeHost(sql);
    const team = await makeTeam(sql, [member.id]);
    await sql`update app.team_members set weight = 3, priority_tier = 2, rr_assignment_count = 7 where id = ${team.memberIds[member.id]}`;
    expect(await loadPoolHost(sql, member.id, team.id)).toMatchObject({
      teamMemberId: team.memberIds[member.id],
      weight: 3,
      priorityTier: 2,
      rrAssignmentCount: 7,
    });
    expect(await loadPoolHost(sql, outsider.id, team.id)).toMatchObject({ userId: outsider.id, teamMemberId: null, weight: 1 });
    await sql`update app.team_members set status = 'paused' where id = ${team.memberIds[member.id]}`;
    expect(await loadPoolHost(sql, member.id, team.id)).toMatchObject({ teamMemberId: null });
  });

  it("answers null for inactive or unknown users, and not eligible without a healthy calendar", async () => {
    const gone = await makeHost(sql);
    await sql`update app.users set is_active = false where id = ${gone.id}`;
    expect(await loadPoolHost(sql, gone.id, null)).toBeNull();
    expect(await loadPoolHost(sql, "00000000-0000-4000-8000-0000000000aa", null)).toBeNull();
    const broken = await makeHost(sql, { calendar: "broken" });
    expect(await loadPoolHost(sql, broken.id, null)).toMatchObject({ eligible: false });
  });
});

describe("loadAvailability with hostSchedules", () => {
  it("gives a chosen host on an individual page their own schedule, time off and holds", async () => {
    const ann = await makeHost(sql, { name: "Ann" });
    const bob = await makeHost(sql, { name: "Bob", weekly: MONDAY_ONLY_9_TO_10 });
    const page = await makeEvent(sql, { userId: ann.id });
    const l = await loaded(page.id);
    const from = nextMonday("08:00");
    const to = nextMonday("12:00");
    await sql`insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone) values (${bob.id}, ${new Date(from)}, ${new Date(from + 3_600_000)}, false, ${NY})`;
    const holdId = await makeBooking(sql, { eventTypeId: page.id, hosts: [{ userId: bob.id }], start: new Date(nextMonday("11:00")), end: new Date(nextMonday("11:30")) });
    const pool = [(await loadPoolHost(sql, bob.id, null))!];

    const own = await loadAvailability(sql, l, pool, { from, to }, { hostSchedules: true });
    expect(own.schedule).toBeNull();
    expect(own.hosts[0].schedule?.weekly.mon).toEqual([{ start: "09:00", end: "10:00" }]);
    expect(own.hosts[0].timeOff).toEqual([{ start: from, end: from + 3_600_000 }]);
    expect(own.hosts[0].booked).toHaveLength(1);
    const excluded = await loadAvailability(sql, l, pool, { from, to }, { hostSchedules: true, excludeBookingId: holdId });
    expect(excluded.hosts[0].booked).toEqual([]);

    // Without the option an individual page keeps a page schedule and no host schedule.
    const page2 = await loadAvailability(sql, l, pool, { from, to });
    expect(page2.schedule).not.toBeNull();
    expect(page2.hosts[0].schedule).toBeNull();

    // A page with a schedule of its own keeps it, intersected with the host's.
    await sql`update app.event_types set schedule_id = ${ann.scheduleId} where id = ${page.id}`;
    const withPage = await loadAvailability(sql, await loaded(page.id), pool, { from, to }, { hostSchedules: true });
    expect(withPage.schedule?.weekly.mon).toEqual([{ start: "00:00", end: "24:00" }]);
    expect(withPage.hosts[0].schedule?.weekly.mon).toEqual([{ start: "09:00", end: "10:00" }]);
  });
});

describe("confirmSlot for a fixed pool", () => {
  it("checks the chosen hosts against their own schedules", async () => {
    const ann = await makeHost(sql, { name: "Ann" });
    const bob = await makeHost(sql, { name: "Bob", weekly: MONDAY_ONLY_9_TO_10 });
    const l = await loaded((await makeEvent(sql, { userId: ann.id })).id);
    const pool = [(await loadPoolHost(sql, bob.id, null))!];
    const now = Date.now();
    const at = (start: number, own: boolean) =>
      confirmSlot(sql, l, { startMs: start, durationMin: 30, now, pool, hostSchedules: own, mode: own ? "collective" : undefined });
    expect((await at(nextMonday("09:00"), true))?.slot.freeHostIds).toEqual([bob.id]);
    expect(await at(nextMonday("11:00"), true)).toBeNull();
    // The page's rules alone would have accepted 11:00.
    expect((await at(nextMonday("11:00"), false))?.slot.freeHostIds).toEqual([bob.id]);
  });
});

describe("insertBookingHosts assignment columns", () => {
  it("writes assignment and copies assigned_at only when asked", async () => {
    const [a, b, c] = [await makeHost(sql), await makeHost(sql), await makeHost(sql)];
    const page = await makeEvent(sql, { userId: a.id });
    const start = new Date(nextMonday("09:00"));
    const end = new Date(nextMonday("09:30"));
    const bookingId = await makeBooking(sql, { eventTypeId: page.id, hosts: [], start, end });
    const earlier = new Date("2026-11-30T12:00:00Z");
    await insertBookingHosts(
      sql,
      bookingId,
      [
        { userId: a.id, role: "primary", assignment: "swap_forced" },
        { userId: b.id, role: "collective", assignment: "swap", assignedAt: earlier },
        { userId: c.id, role: "collective", assignedAt: null },
      ],
      { from: start, to: end },
    );
    const rows = await sql<{ user_id: string; assignment: string | null; assigned_at: Date | null; recent: boolean }[]>`
      select user_id, assignment, assigned_at, assigned_at > now() - interval '1 minute' as recent
      from app.booking_hosts where booking_id = ${bookingId}
    `;
    const by = new Map(rows.map((r) => [r.user_id, r]));
    expect(by.get(a.id)).toMatchObject({ assignment: "swap_forced", recent: true });
    expect(by.get(b.id)).toMatchObject({ assignment: "swap", assigned_at: earlier });
    expect(by.get(c.id)).toMatchObject({ assignment: null, assigned_at: null });
  });
});
