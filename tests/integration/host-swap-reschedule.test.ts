import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, truncateAll } from "../helpers/db";
import { installGraphMock, resetGraph } from "../helpers/graph-mock";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { rescheduleByInvitee, rescheduleSlots } from "@/server/booking/manage";
import { SlotTakenError, type BookingInput } from "@/server/booking/types";
import { sha256Hex } from "@/server/crypto/random";
import { swapBookingHost } from "@/server/booking/swap";
import { loadPrimaryHost } from "@/server/salesforce/booking-data";
import { rescheduleBooking } from "@/server/api/services/bookings";
import { loadActiveUser } from "@/server/auth/session";
import { actorOf, addTimeOff, busyAt, live } from "./host-swap-world";

/**
 * A manual swap survives a reschedule (spec 2.8, A22): every reschedule path pins the booking's
 * active hosts when one was swapped in, checks the new time against their own rules, keeps
 * their roles and copies assigned_at. Bookings without a swapped host reschedule as before.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  resetGraph();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});
afterEach(() => resetGraph());

const NY = "America/New_York";
const MORNINGS = Object.fromEntries(["mon", "tue", "wed", "thu", "fri", "sat", "sun"].map((d) => [d, [{ start: "09:00", end: "12:00" }]]));

/** A start `days` ahead at a New York wall time. */
function nyAt(days: number, time: string): string {
  const [hour, minute] = time.split(":").map(Number);
  return DateTime.now().setZone(NY).plus({ days }).set({ hour, minute, second: 0, millisecond: 0 }).toUTC().toISO()!;
}

function input(owner: BookingInput["owner"], eventSlug: string, start: string): BookingInput {
  return { owner, eventSlug, language: "en", start, durationMin: 30, ...invitee() };
}

async function idOf(token: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`select id from app.bookings where manage_token_hash = ${sha256Hex(token)}`;
  return row.id;
}

async function hostRows(bookingId: string) {
  return sql<{ user_id: string; role: string; assignment: string | null; assigned_at: Date | null }[]>`
    select user_id, role, assignment, assigned_at from app.booking_hosts where booking_id = ${bookingId} and active
    order by (role = 'primary') desc, user_id
  `;
}

async function admin() {
  const a = await makeHost(sql, { name: "Ada Admin" });
  await sql`update app.users set role = 'admin' where id = ${a.id}`;
  return a;
}

describe("individual page", () => {
  it("keeps the swapped host, whose own hours, time off and Outlook decide the new time", async () => {
    const ann = await makeHost(sql, { name: "Ann Owner" });
    const bob = await makeHost(sql, { name: "Bob Mornings", weekly: MORNINGS });
    const ada = await admin();
    const ev = await makeEvent(sql, { userId: ann.id });
    const r = await createBooking(input({ kind: "user", slug: ann.slug }, ev.slug, nyAt(2, "10:00")));
    const oldId = await idOf(r.token);
    await swapBookingHost(await actorOf(sql, ada.id), { bookingId: oldId, toUserId: bob.id }, { liveBusy: live() });
    const [swapped] = await hostRows(oldId);

    // Slots follow Bob's mornings, not Ann's open calendar.
    await addTimeOff(sql, bob.id, new Date(nyAt(4, "00:00")), new Date(nyAt(5, "00:00")));
    const slots = await rescheduleSlots(r.token, { from: new Date(nyAt(3, "00:00")), to: new Date(nyAt(6, "00:00")) });
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) {
      const local = DateTime.fromISO(s.start, { zone: NY });
      expect(local.hour >= 9 && local.hour < 12, s.start).toBe(true);
      expect(local.toISODate(), "time off day").not.toBe(DateTime.fromISO(nyAt(4, "10:00"), { zone: NY }).toISODate());
    }
    await expect(rescheduleByInvitee(r.token, { start: nyAt(3, "15:00") })).rejects.toBeInstanceOf(SlotTakenError);
    await expect(rescheduleByInvitee(r.token, { start: nyAt(4, "10:00") })).rejects.toBeInstanceOf(SlotTakenError);

    const moved = await rescheduleByInvitee(r.token, { start: nyAt(3, "11:00") });
    expect(await hostRows(moved.bookingId)).toEqual([{ user_id: bob.id, role: "primary", assignment: "swap", assigned_at: swapped.assigned_at }]);
    // The reschedule lead job writes the Lead owner from the new booking's primary: the swapped host.
    expect(await loadPrimaryHost(sql, moved.bookingId)).toMatchObject({ email: bob.email });
  });

  it("needs the host of a forced swap to be free at the new time", async () => {
    const ann = await makeHost(sql, { name: "Ann Owner" });
    const bob = await makeHost(sql, { name: "Bob" });
    const ada = await admin();
    const ev = await makeEvent(sql, { userId: ann.id });
    const start = nyAt(2, "10:00");
    const r = await createBooking(input({ kind: "user", slug: ann.slug }, ev.slug, start));
    const oldId = await idOf(r.token);
    const startAt = new Date(start);
    await swapBookingHost(
      await actorOf(sql, ada.id),
      { bookingId: oldId, toUserId: bob.id, force: true, reason: "Covering for Ann" },
      { liveBusy: live({ [bob.id]: [busyAt(startAt, new Date(startAt.getTime() + 1_800_000))] }) },
    );
    expect((await hostRows(oldId))[0].assignment).toBe("swap_forced");
    await addTimeOff(sql, bob.id, new Date(nyAt(3, "09:00")), new Date(nyAt(3, "12:00")));
    await expect(rescheduleByInvitee(r.token, { start: nyAt(3, "10:00") })).rejects.toBeInstanceOf(SlotTakenError);
    const moved = await rescheduleByInvitee(r.token, { start: nyAt(3, "14:00") });
    expect(await hostRows(moved.bookingId)).toMatchObject([{ user_id: bob.id, assignment: "swap" }]);
  });
});

describe("team pages", () => {
  it("keeps a swapped collective co-host and the primary, in their roles", async () => {
    const ann = await makeHost(sql, { name: "Ann" });
    const cal = await makeHost(sql, { name: "Cal" });
    const mia = await makeHost(sql, { name: "Mia" });
    const ada = await admin();
    const team = await makeTeam(sql, [ann.id, cal.id, mia.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "collective" });
    await sql`insert into app.event_type_hosts (event_type_id, team_member_id, is_required) values (${ev.id}, ${team.memberIds[ann.id]}, true), (${ev.id}, ${team.memberIds[cal.id]}, true)`;
    const r = await createBooking(input({ kind: "team", slug: team.slug }, ev.slug, futureSlot(2, 15)));
    const oldId = await idOf(r.token);
    const primary = (await hostRows(oldId)).find((h) => h.role === "primary")!.user_id;
    const coHost = primary === ann.id ? cal.id : ann.id;
    await swapBookingHost(await actorOf(sql, ada.id), { bookingId: oldId, toUserId: mia.id, fromUserId: coHost }, { liveBusy: live() });

    await addTimeOff(sql, mia.id, new Date(futureSlot(3, 15)), new Date(futureSlot(3, 16)));
    await expect(rescheduleByInvitee(r.token, { start: futureSlot(3, 15) })).rejects.toBeInstanceOf(SlotTakenError);
    const moved = await rescheduleByInvitee(r.token, { start: futureSlot(4, 15) });
    const rows = await hostRows(moved.bookingId);
    expect(rows.map((h) => [h.user_id, h.role, h.assignment])).toEqual([
      [primary, "primary", null],
      [mia.id, "collective", "swap"],
    ]);
  });

  it("keeps a swapped round-robin host instead of choosing from the pool again", async () => {
    const ann = await makeHost(sql, { name: "Ann" });
    const cal = await makeHost(sql, { name: "Cal" });
    const oz = await makeHost(sql, { name: "Oz Outside" });
    const ada = await admin();
    const team = await makeTeam(sql, [ann.id, cal.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    const r = await createBooking(input({ kind: "team", slug: team.slug }, ev.slug, futureSlot(2, 15)));
    const oldId = await idOf(r.token);
    await swapBookingHost(await actorOf(sql, ada.id), { bookingId: oldId, toUserId: oz.id }, { liveBusy: live() });
    const counts = await sql`select id, rr_assignment_count from app.team_members order by id`;
    const moved = await rescheduleByInvitee(r.token, { start: futureSlot(3, 15) });
    expect(await hostRows(moved.bookingId)).toMatchObject([{ user_id: oz.id, role: "primary", assignment: "swap" }]);
    // Keeping the swapped host is not a new round-robin assignment.
    expect(await sql`select id, rr_assignment_count from app.team_members order by id`).toEqual(counts);
  });

  it("reschedules a booking without a swapped host as before", async () => {
    const ann = await makeHost(sql, { name: "Ann" });
    const cal = await makeHost(sql, { name: "Cal" });
    const team = await makeTeam(sql, [ann.id, cal.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    const r = await createBooking(input({ kind: "team", slug: team.slug }, ev.slug, futureSlot(2, 15)));
    const [original] = await hostRows(await idOf(r.token));
    expect(original.assignment).toBeNull();
    const moved = await rescheduleByInvitee(r.token, { start: futureSlot(3, 15) });
    expect(await hostRows(moved.bookingId)).toMatchObject([{ user_id: original.user_id, assignment: null }]);
    const slots = await rescheduleSlots(moved.token, { from: new Date(futureSlot(4, 0)), to: new Date(futureSlot(5, 0)) });
    expect(slots).toHaveLength(48);
  });
});

describe("REST and MCP reschedule", () => {
  it("keeps the swapped host too", async () => {
    installGraphMock();
    const ann = await makeHost(sql, { name: "Ann Owner" });
    const bob = await makeHost(sql, { name: "Bob Mornings", weekly: MORNINGS });
    const ada = await admin();
    const ev = await makeEvent(sql, { userId: ann.id });
    const r = await createBooking(input({ kind: "user", slug: ann.slug }, ev.slug, nyAt(2, "10:00")));
    const oldId = await idOf(r.token);
    await swapBookingHost(await actorOf(sql, ada.id), { bookingId: oldId, toUserId: bob.id }, { liveBusy: live() });
    const caller = { user: (await loadActiveUser(sql, ada.id))!, via: "api" as const, tokenId: null, clientId: null };
    await expect(rescheduleBooking(caller, oldId, { start: nyAt(3, "15:00") })).rejects.toMatchObject({ code: "slot_unavailable" });
    const detail = await rescheduleBooking(caller, oldId, { start: nyAt(3, "09:30") });
    expect(detail.hosts).toEqual([expect.objectContaining({ userId: bob.id, role: "primary", active: true })]);
  });
});
