import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { graphError, installGraphMock, json, resetGraph, type GraphMock, type MockCall } from "../helpers/graph-mock";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { rescheduleByInvitee } from "@/server/booking/manage";
import { bookingOptions } from "@/server/booking/providers";
import { SlotTakenError, type BookingInput } from "@/server/booking/types";
import { sha256Hex } from "@/server/crypto/random";

/**
 * The live Outlook pre-check used by the public booking routes (bookingOptions().liveBusy):
 * getSchedule per candidate host through the Graph module, merged with the cached
 * busy_blocks for the in-transaction availability check, with a fallback to the cache when
 * Graph fails or is slow. Graph is the in-memory mock; the database is real.
 */

let sql: Sql;
let mock: GraphMock;
beforeAll(() => {
  sql = connectTestDb(20);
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

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const GET_SCHEDULE = /\/me\/calendar\/getSchedule$/;

function input(owner: BookingInput["owner"], eventSlug: string, start: string): BookingInput {
  return { owner, eventSlug, language: "en", start, durationMin: 30, ...invitee() };
}

/** Graph dateTimeTimeZone in UTC, as getSchedule returns it with outlook.timezone="UTC". */
function utc(ms: number) {
  return { dateTime: new Date(ms).toISOString().replace("Z", "0000"), timeZone: "UTC" };
}

type Item = { start: number; end: number; status?: string };

/** Answers getSchedule per mailbox from `busy` (email -> items); unknown mailboxes are free. */
function liveCalendars(busy: Record<string, Item[]>, opts: { delayMs?: number } = {}) {
  mock.on("POST", GET_SCHEDULE, async (call: MockCall) => {
    const email = (call.body as { schedules: string[] }).schedules[0];
    const body = {
      value: [
        {
          scheduleId: email,
          scheduleItems: (busy[email] ?? []).map((i) => ({ status: i.status ?? "busy", start: utc(i.start), end: utc(i.end) })),
        },
      ],
    };
    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    return json(200, body);
  });
}

function scheduleCalls(): { email: string; start: string; end: string; auth: string }[] {
  return mock.callsTo("POST", GET_SCHEDULE).map((c) => {
    const b = c.body as { schedules: string[]; startTime: { dateTime: string }; endTime: { dateTime: string } };
    return { email: b.schedules[0], start: b.startTime.dateTime, end: b.endTime.dateTime, auth: c.headers.authorization };
  });
}

/** Graph's request format for a UTC instant (no zone suffix). */
function graphTime(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19);
}

async function hostsOf(token: string): Promise<string[]> {
  const rows = await sql<{ user_id: string }[]>`
    select bh.user_id from app.booking_hosts bh join app.bookings b on b.id = bh.booking_id
    where b.manage_token_hash = ${sha256Hex(token)} and bh.active order by bh.role
  `;
  return rows.map((r) => r.user_id);
}

describe("bookingOptions().liveBusy on create", () => {
  it("rejects a time that only the live Outlook calendar shows as busy", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { bufferBefore: 15, bufferAfter: 10 });
    const start = futureSlot(2, 15);
    const startMs = Date.parse(start);
    // Busy only in Outlook (not yet in the busy_blocks cache), overlapping the buffer before the meeting.
    liveCalendars({ [host.email]: [{ start: startMs - 40 * MIN, end: startMs - 5 * MIN }] });

    const ref = { kind: "user" as const, slug: host.slug };
    await expect(createBooking(input(ref, ev.slug, start), bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);
    expect(await sql`select id from app.bookings`).toHaveLength(0);
    expect(await sql`select id from app.jobs`).toHaveLength(0);

    // The host's own mailbox was asked, with the host's token, for the slot including its
    // buffers, plus a day on each side so that all-day events are seen.
    expect(scheduleCalls()).toEqual([
      { email: host.email, start: graphTime(startMs - 15 * MIN - DAY), end: graphTime(startMs + 40 * MIN + DAY), auth: "Bearer token-1" },
    ]);

    // The cache alone allows the time, so the live answer was what refused it.
    await expect(createBooking(input(ref, ev.slug, start))).resolves.toMatchObject({ replayed: false });
  });

  it("books normally when the live calendar is free or only shows free time", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const start = futureSlot(2, 15);
    const startMs = Date.parse(start);
    liveCalendars({
      [host.email]: [
        { start: startMs, end: startMs + 30 * MIN, status: "free" },
        { start: startMs + 30 * MIN, end: startMs + 90 * MIN },
      ],
    });
    const res = await createBooking(input({ kind: "user", slug: host.slug }, ev.slug, start), bookingOptions());
    expect(await hostsOf(res.token)).toEqual([host.id]);
  });

  it("round-robin skips a member who is busy only in Outlook", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    const ref = { kind: "team" as const, slug: team.slug };
    // Fairness picks the member with the lowest user id first when neither was assigned.
    const first = [a, b].sort((x, y) => x.id.localeCompare(y.id))[0];
    const other = first.id === a.id ? b : a;
    const t1 = futureSlot(2, 15);
    const t2 = futureSlot(2, 17);
    liveCalendars({ [first.email]: [{ start: Date.parse(t1), end: Date.parse(t1) + 30 * MIN }] });

    const r1 = await createBooking(input(ref, ev.slug, t1), bookingOptions());
    expect(await hostsOf(r1.token)).toEqual([other.id]);
    // Both eligible members were checked.
    expect(scheduleCalls().map((c) => c.email).sort()).toEqual([a.email, b.email].sort());

    // At a time when the first member is free, the rotation gives them the next booking.
    const r2 = await createBooking(input(ref, ev.slug, t2), bookingOptions());
    expect(await hostsOf(r2.token)).toEqual([first.id]);
    const counts = await sql<{ user_id: string; rr_assignment_count: number }[]>`select user_id, rr_assignment_count from app.team_members`;
    expect(counts.every((c) => c.rr_assignment_count === 1)).toBe(true);

    // When every member is busy in Outlook the time is refused.
    const t3 = futureSlot(3, 15);
    const busy = [{ start: Date.parse(t3), end: Date.parse(t3) + 30 * MIN }];
    liveCalendars({ [a.email]: busy, [b.email]: busy });
    await expect(createBooking(input(ref, ev.slug, t3), bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);
  });

  it("falls back to the cached calendar when Outlook is slow", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const start = futureSlot(2, 15);
    const startMs = Date.parse(start);
    // Outlook would say busy, but only after the 2-second limit.
    liveCalendars({ [host.email]: [{ start: startMs, end: startMs + 30 * MIN }] }, { delayMs: 3500 });

    const t0 = Date.now();
    const res = await createBooking(input({ kind: "user", slug: host.slug }, ev.slug, start), bookingOptions());
    const elapsed = Date.now() - t0;
    expect(await hostsOf(res.token)).toEqual([host.id]);
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    expect(elapsed).toBeLessThan(3500);
  });

  it("falls back to the cached calendar when Outlook fails, and the cache still applies", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const ref = { kind: "user" as const, slug: host.slug };
    mock.on("POST", GET_SCHEDULE, graphError(503, "ServiceUnavailable"));
    const cachedBusy = futureSlot(2, 13);
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as)
      values (${host.id}, 'cached-1', ${cachedBusy}, ${new Date(Date.parse(cachedBusy) + 30 * MIN)}, 'busy')
    `;

    const res = await createBooking(input(ref, ev.slug, futureSlot(2, 15)), bookingOptions());
    expect(await hostsOf(res.token)).toEqual([host.id]);
    await expect(createBooking(input(ref, ev.slug, cachedBusy), bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);
    // One attempt per booking: the pre-check does not retry.
    expect(scheduleCalls()).toHaveLength(2);
  });
});

describe("bookingOptions().liveBusy and all-day Outlook events (FB-04)", () => {
  /** Wednesday 2026-12-02, 12:00 in Los Angeles. */
  const NOW = Date.parse("2026-12-02T20:00:00Z");
  const LA = "America/Los_Angeles";
  const weekdays = Object.fromEntries(["mon", "tue", "wed", "thu", "fri"].map((d) => [d, [{ start: "09:00", end: "17:00" }]]));

  it("refuses 16:00 on a Los Angeles host's day off that only Outlook knows about, and accepts 16:00 the day before", async () => {
    const host = await makeHost(sql, { timezone: LA, weekly: weekdays });
    const ev = await makeEvent(sql, { userId: host.id });
    const ref = { kind: "user" as const, slug: host.slug };
    // Rippling PTO for Thursday Dec 24 (not yet in the busy_blocks cache), at UTC midnight.
    liveCalendars({ [host.email]: [{ start: Date.parse("2026-12-24T00:00:00Z"), end: Date.parse("2026-12-25T00:00:00Z"), status: "oof" }] });
    const options = { ...bookingOptions(), now: NOW };

    // 16:00 PST on Dec 24 is 00:00 UTC on Dec 25.
    await expect(createBooking(input(ref, ev.slug, "2026-12-25T00:00:00.000Z"), options)).rejects.toBeInstanceOf(SlotTakenError);
    expect(scheduleCalls()[0]).toMatchObject({ start: "2026-12-24T00:00:00", end: "2026-12-26T00:30:00" });
    // 16:00 PST on Dec 23 is 00:00 UTC on Dec 24, inside the UTC form of the event but not the local day.
    const res = await createBooking(input(ref, ev.slug, "2026-12-24T00:00:00.000Z"), options);
    expect(await hostsOf(res.token)).toEqual([host.id]);
  });
});

describe("bookingOptions().liveBusy on reschedule", () => {
  it("refuses a new time that is busy in Outlook and leaves the booking unchanged", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const r1 = await createBooking(input({ kind: "user", slug: host.slug }, ev.slug, futureSlot(2, 13)));
    const busyStart = Date.parse(futureSlot(2, 16));
    liveCalendars({ [host.email]: [{ start: busyStart, end: busyStart + 30 * MIN }] });

    await expect(rescheduleByInvitee(r1.token, { start: futureSlot(2, 16) }, bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);
    const rows = await sql<{ status: string }[]>`select status from app.bookings`;
    expect(rows).toEqual([{ status: "confirmed" }]);
    expect(await hostsOf(r1.token)).toEqual([host.id]);
    expect(await sql`select id from app.jobs where kind = 'graph_event_delete'`).toHaveLength(0);
    expect(scheduleCalls()).toEqual([
      { email: host.email, start: graphTime(busyStart - DAY), end: graphTime(busyStart + 30 * MIN + DAY), auth: "Bearer token-1" },
    ]);

    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 17) }, bookingOptions());
    expect(r2.view.start).toBe(new Date(futureSlot(2, 17)).toISOString());
    expect((await sql<{ status: string }[]>`select status from app.bookings order by created_at`).map((r) => r.status)).toEqual([
      "rescheduled",
      "confirmed",
    ]);
  });

  it("moves a round-robin booking to another member when the original host is busy in Outlook", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    const r1 = await createBooking(input({ kind: "team", slug: team.slug }, ev.slug, futureSlot(2, 13)));
    const [original] = await hostsOf(r1.token);
    const originalHost = original === a.id ? a : b;
    const other = original === a.id ? b : a;
    const newStart = futureSlot(2, 16);
    liveCalendars({ [originalHost.email]: [{ start: Date.parse(newStart), end: Date.parse(newStart) + 30 * MIN }] });

    const r2 = await rescheduleByInvitee(r1.token, { start: newStart }, bookingOptions());
    expect(await hostsOf(r2.token)).toEqual([other.id]);
    // The Outlook event of the original host is removed.
    const deletes = await sql<{ payload: { userId: string } }[]>`select payload from app.jobs where kind = 'graph_event_delete'`;
    expect(deletes.map((d) => d.payload.userId)).toEqual([original]);
  });

  it("falls back to the cache on reschedule when Outlook fails", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const r1 = await createBooking(input({ kind: "user", slug: host.slug }, ev.slug, futureSlot(2, 13)));
    mock.on("POST", GET_SCHEDULE, graphError(500, "InternalServerError"));
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 16) }, bookingOptions());
    expect(await hostsOf(r2.token)).toEqual([host.id]);
  });
});

describe("bookingOptions().liveBusy on a reschedule that overlaps the current time", () => {
  /** A 60-minute page on a 30-minute grid, so a booking can move by half an hour. */
  async function hourEvent(owner: { userId?: string; teamId?: string }, mode?: "round_robin") {
    const ev = await makeEvent(sql, owner, { durations: [60], ...(mode ? { mode } : {}) });
    await sql`update app.event_types set slot_interval_min = 30 where id = ${ev.id}`;
    return ev;
  }
  const hourInput = (owner: BookingInput["owner"], slug: string, start: string): BookingInput => ({ ...input(owner, slug, start), durationMin: 60 });

  it("does not count the booking's own Outlook event against its new time", async () => {
    const host = await makeHost(sql);
    const ev = await hourEvent({ userId: host.id });
    const start = futureSlot(2, 15);
    const startMs = Date.parse(start);
    const r1 = await createBooking(hourInput({ kind: "user", slug: host.slug }, ev.slug, start));
    const own = { start: startMs, end: startMs + 60 * MIN };
    const other = { start: startMs + 120 * MIN, end: startMs + 150 * MIN };

    // A second event at exactly the same time is a real conflict: only the booking's own event is ignored.
    liveCalendars({ [host.email]: [own, { ...own }] });
    await expect(rescheduleByInvitee(r1.token, { start: futureSlot(2, 15, 30) }, bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);

    // The host's other meetings still count.
    liveCalendars({ [host.email]: [own, other] });
    await expect(rescheduleByInvitee(r1.token, { start: futureSlot(2, 16, 30) }, bookingOptions())).rejects.toBeInstanceOf(SlotTakenError);
    expect(await hostsOf(r1.token)).toEqual([host.id]);

    // Moving by half an hour overlaps only the booking's own event, which the move replaces.
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 15, 30) }, bookingOptions());
    expect(r2.view.start).toBe(new Date(futureSlot(2, 15, 30)).toISOString());
    expect(await hostsOf(r2.token)).toEqual([host.id]);
  });

  it("ignores the booking's own event in the cache fallback when Outlook fails", async () => {
    const host = await makeHost(sql);
    const ev = await hourEvent({ userId: host.id });
    const start = futureSlot(2, 15);
    const r1 = await createBooking(hourInput({ kind: "user", slug: host.slug }, ev.slug, start));
    const [booking] = await sql<{ id: string }[]>`select id from app.bookings`;
    // The booking's own Outlook event, as the delta sync caches it (tagged with the booking id).
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, booking_id, start_at, end_at, show_as)
      values (${host.id}, 'own-event', ${booking.id}, ${start}, ${new Date(Date.parse(start) + 60 * MIN)}, 'busy')
    `;
    mock.on("POST", GET_SCHEDULE, graphError(503, "ServiceUnavailable"));

    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 15, 30) }, bookingOptions());
    expect(r2.view.start).toBe(new Date(futureSlot(2, 15, 30)).toISOString());
    expect(scheduleCalls()).toHaveLength(1);
  });

  it("keeps the original round-robin host when only the booking's own event overlaps", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await hourEvent({ teamId: team.id }, "round_robin");
    const start = futureSlot(2, 15);
    const startMs = Date.parse(start);
    const r1 = await createBooking(hourInput({ kind: "team", slug: team.slug }, ev.slug, start));
    const [original] = await hostsOf(r1.token);
    const originalHost = original === a.id ? a : b;
    liveCalendars({ [originalHost.email]: [{ start: startMs, end: startMs + 60 * MIN }] });

    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 15, 30) }, bookingOptions());
    expect(await hostsOf(r2.token)).toEqual([original]);
    expect(await sql`select id from app.jobs where kind = 'graph_event_delete'`).toHaveLength(1);
  });
});
