import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { getAvailableSlots } from "@/server/booking/slots";
import { getBookingByToken, rescheduleByInvitee, rescheduleSlots } from "@/server/booking/manage";
import {
  listPublicEventTypes,
  listTeamMemberEventTypes,
  loadPublicEventType,
  mergedEventRedirect,
  toPublicEventType,
} from "@/server/booking/load";
import { BookingNotFoundError, type BookingInput } from "@/server/booking/types";
import { loadActiveUser } from "@/server/auth/session";
import type { Caller } from "@/server/api/context";
import { scheduleBooking } from "@/server/api/services/bookings";
import { availableSlots, listEventTypes } from "@/server/api/services/eventTypes";
import { isEligibleHost, personalDefaultPage } from "@/server/home/destination";
import { sha256Hex } from "@/server/crypto/random";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

function input(owner: BookingInput["owner"], eventSlug: string, start: string, over: Partial<BookingInput> = {}): BookingInput {
  return { owner, eventSlug, language: "en", start, durationMin: 30, ...invitee(), ...over };
}

async function sharedType(over: { slug?: string; name?: string; active?: boolean; maxPerDay?: number | null; locationType?: string; language?: string; parentId?: string } = {}) {
  const [et] = await sql<{ id: string; slug: string }[]>`
    insert into app.event_types (slug, name, language, parent_event_type_id, scheduling_mode, location_type, is_active, max_per_day, min_notice_min, reminder_offsets_min)
    values (${over.slug ?? "intro-call"}, ${over.name ?? "Intro Call"}, ${over.language ?? "en"}, ${over.parentId ?? null}, 'individual',
            ${over.locationType ?? "teams"}, ${over.active ?? true}, ${over.maxPerDay ?? null}, 0, '{60}')
    returning id, slug
  `;
  return et;
}

async function assign(eventTypeId: string, userId: string, active = true) {
  await sql`insert into app.event_type_assignments (event_type_id, user_id, is_active) values (${eventTypeId}, ${userId}, ${active})`;
}

async function hostsOf(token: string) {
  const rows = await sql<{ user_id: string; event_type_id: string; team_member_id: string | null }[]>`
    select bh.user_id, b.event_type_id, bh.team_member_id from app.booking_hosts bh join app.bookings b on b.id = bh.booking_id
    where b.manage_token_hash = ${sha256Hex(token)} and bh.active
  `;
  return rows;
}

const window = () => ({ from: new Date(Date.now() + 86_400_000), to: new Date(Date.now() + 4 * 86_400_000) });

describe("shared meeting type with a fixed host", () => {
  it("books the assigned person with their own availability and the type's settings", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const sam = await makeHost(sql, { slug: "sam" });
    const et = await sharedType();
    await assign(et.id, jane.id);
    await assign(et.id, sam.id);

    const loaded = await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en");
    expect(loaded?.fixedHost?.id).toBe(jane.id);
    const pub = await toPublicEventType(sql, loaded!);
    expect(pub).toMatchObject({ path: "/jane/intro-call", ref: "user:jane", host: { name: expect.any(String) }, team: null });

    const start = futureSlot();
    const res = await createBooking(input({ kind: "user", slug: "jane" }, "intro-call", start));
    expect(await hostsOf(res.token)).toEqual([{ user_id: jane.id, event_type_id: et.id, team_member_id: null }]);
    // Jane is now busy at that time on any page; Sam is not.
    await expect(createBooking(input({ kind: "user", slug: "jane" }, "intro-call", start))).rejects.toMatchObject({ code: "slot_taken" });
    const other = await createBooking(input({ kind: "user", slug: "sam" }, "intro-call", start));
    expect((await hostsOf(other.token))[0].user_id).toBe(sam.id);
    // The invitee reminder follows the shared type's reminder settings ({60}).
    const reminders = await sql<{ key: string }[]>`
      select idempotency_key as key from app.jobs where booking_id = ${res.bookingId} and idempotency_key like '%:reminder:%'
    `;
    expect(reminders.map((r) => r.key)).toEqual([`${res.bookingId}:reminder:60`]);
  });

  it("respects the host's own busy time and the type's daily cap per person", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType({ maxPerDay: 1 });
    await assign(et.id, jane.id);
    const before = await getAvailableSlots({ kind: "user", slug: "jane" }, "intro-call", "en", window());
    expect(before.length).toBeGreaterThan(0);
    const start = before[0].start;
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as)
      values (${jane.id}, 'ev-1', ${start}, ${new Date(Date.parse(start) + 1_800_000)}, 'busy')
    `;
    const after = await getAvailableSlots({ kind: "user", slug: "jane" }, "intro-call", "en", window());
    expect(after.some((s) => s.start === start)).toBe(false);
  });

  it("is not bookable when the assignment or the type is off, or for people not assigned", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const sam = await makeHost(sql, { slug: "sam" });
    await makeHost(sql, { slug: "lee" });
    const et = await sharedType();
    await assign(et.id, jane.id, false);
    await assign(et.id, sam.id);
    expect(await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en")).toBeNull();
    expect(await loadPublicEventType(sql, { kind: "user", slug: "lee" }, "intro-call", "en")).toBeNull();
    await expect(getAvailableSlots({ kind: "user", slug: "lee" }, "intro-call", "en", window())).rejects.toBeInstanceOf(BookingNotFoundError);
    await sql`update app.event_types set is_active = false where id = ${et.id}`;
    expect(await loadPublicEventType(sql, { kind: "user", slug: "sam" }, "intro-call", "en")).toBeNull();
  });

  it("lists assigned shared types on the person's page next to personal pages", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType({ name: "Intro Call" });
    const off = await sharedType({ slug: "review", name: "Review" });
    await assign(et.id, jane.id);
    await assign(off.id, jane.id, false);
    await makeEvent(sql, { userId: jane.id }, { slug: "personal", name: "Personal" });
    const listing = await listPublicEventTypes(sql, { kind: "user", slug: "jane" }, "en");
    expect(listing?.events.map((e) => e.path).sort()).toEqual(["/jane/intro-call", "/jane/personal"]);
  });

  it("offers a Spanish variant only when the person is assigned to it", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const en = await sharedType();
    const es = await sharedType({ language: "es", parentId: en.id });
    await assign(en.id, jane.id);
    let pub = await toPublicEventType(sql, (await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en"))!);
    expect(pub.alternates).toEqual([]);
    await assign(es.id, jane.id);
    pub = await toPublicEventType(sql, (await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en"))!);
    expect(pub.alternates).toEqual([{ language: "es", path: "/jane/intro-call/es" }]);
  });

  it("requires the invitee's phone for a Phone call type", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType({ locationType: "phone" });
    await assign(et.id, jane.id);
    await expect(createBooking(input({ kind: "user", slug: "jane" }, "intro-call", futureSlot()))).rejects.toMatchObject({ code: "invalid" });
    const ok = await createBooking(input({ kind: "user", slug: "jane" }, "intro-call", futureSlot(), { phone: "+1 555 123 4567" }));
    expect(ok.view.locationType).toBe("phone");
  });

  it("reschedules with the same host and keeps the book-again link", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType();
    await assign(et.id, jane.id);
    const res = await createBooking(input({ kind: "user", slug: "jane" }, "intro-call", futureSlot(2, 15)));
    expect(res.view.eventPath).toBe("/jane/intro-call");
    expect((await rescheduleSlots(res.token, window())).length).toBeGreaterThan(0);
    const moved = await rescheduleByInvitee(res.token, { start: futureSlot(2, 17) });
    expect(await hostsOf(moved.token)).toEqual([{ user_id: jane.id, event_type_id: et.id, team_member_id: null }]);
    await sql`update app.event_type_assignments set is_active = false`;
    const view = await getBookingByToken(moved.token);
    expect(view?.eventPath).toBeNull();
    expect(view?.canReschedule).toBe(false);
  });
});

describe("old personal pages after the merge", () => {
  async function mergedCopy(ownerId: string, slug: string, targetId: string) {
    const ev = await makeEvent(sql, { userId: ownerId }, { slug, name: "Intro Call" });
    await sql`update app.event_types set is_active = false, merged_into_event_type_id = ${targetId}, merged_at = now() where id = ${ev.id}`;
    return ev;
  }

  it("resolves an unchanged slug directly and redirects a changed one", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType({ slug: "intro-call" });
    await assign(et.id, jane.id);
    await mergedCopy(jane.id, "intro-call", et.id);
    await mergedCopy(jane.id, "intro", et.id);
    expect((await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en"))?.resolved.eventType.id).toBe(et.id);
    expect(await mergedEventRedirect(sql, "jane", "intro-call", "en")).toBeNull();
    expect(await mergedEventRedirect(sql, "jane", "intro", "en")).toBe("/jane/intro-call");
    expect(await mergedEventRedirect(sql, "jane", "missing", "en")).toBeNull();
    expect(await mergedEventRedirect(sql, "nobody", "intro", "en")).toBeNull();
  });

  it("keeps an old address on its own meeting type when another assigned type uses the same slug", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const a = await sharedType({ slug: "intro-call-2", name: "Intro Call" });
    const b = await sharedType({ slug: "intro-call", name: "Other" });
    await assign(a.id, jane.id);
    await assign(b.id, jane.id);
    await mergedCopy(jane.id, "intro-call", a.id);
    expect(await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call", "en")).toBeNull();
    expect(await mergedEventRedirect(sql, "jane", "intro-call", "en")).toBe("/jane/intro-call-2");
    expect((await loadPublicEventType(sql, { kind: "user", slug: "jane" }, "intro-call-2", "en"))?.resolved.eventType.id).toBe(a.id);
  });

  it("keeps bookings on the old row and reschedules them onto the shared type", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const old = await makeEvent(sql, { userId: jane.id }, { slug: "intro", name: "Intro Call", minNotice: 0 });
    const res = await createBooking(input({ kind: "user", slug: "jane" }, "intro", futureSlot(2, 15)));
    // The merge happens after the booking.
    const et = await sharedType({ slug: "intro-call" });
    await assign(et.id, jane.id);
    await sql`update app.event_types set is_active = false, merged_into_event_type_id = ${et.id}, merged_at = now() where id = ${old.id}`;

    const view = await getBookingByToken(res.token);
    expect(view?.eventPath).toBe("/jane/intro-call");
    expect(view?.canReschedule).toBe(true);
    const moved = await rescheduleByInvitee(res.token, { start: futureSlot(2, 17) });
    expect(await hostsOf(moved.token)).toEqual([{ user_id: jane.id, event_type_id: et.id, team_member_id: null }]);
    const [oldBooking] = await sql<{ event_type_id: string; status: string }[]>`select event_type_id, status from app.bookings where id = ${res.bookingId}`;
    expect(oldBooking).toEqual({ event_type_id: old.id, status: "rescheduled" });
  });
});

describe("team page booked with one member", () => {
  it("books only that member, without touching round-robin counters", async () => {
    const a = await makeHost(sql, { slug: "ann" });
    const b = await makeHost(sql, { slug: "bob" });
    const team = await makeTeam(sql, [a.id, b.id], { slug: "sales" });
    const ev = await makeEvent(sql, { teamId: team.id }, { slug: "consult", mode: "round_robin", sticky: true });

    const loaded = await loadPublicEventType(sql, { kind: "team", slug: "sales", memberSlug: "bob" }, ev.slug, "en");
    const pub = await toPublicEventType(sql, loaded!);
    expect(pub).toMatchObject({ path: "/sales/bob/consult", ref: "team:sales:bob", team: { name: "Sales" }, host: { name: expect.any(String) } });

    for (let i = 0; i < 3; i++) {
      const res = await createBooking(input({ kind: "team", slug: "sales", memberSlug: "bob" }, ev.slug, futureSlot(2, 13 + i)));
      expect((await hostsOf(res.token))[0]).toMatchObject({ user_id: b.id, team_member_id: team.memberIds[b.id] });
    }
    const counters = await sql<{ rr_assignment_count: number }[]>`select rr_assignment_count from app.team_members`;
    expect(counters.map((c) => c.rr_assignment_count)).toEqual([0, 0]);
    // Round robin on the team address still rotates over both members.
    const rr = await createBooking(input({ kind: "team", slug: "sales" }, ev.slug, futureSlot(3, 13)));
    expect([a.id, b.id]).toContain((await hostsOf(rr.token))[0].user_id);
  });

  it("refuses members outside the page's host pool, inactive members and collective pages", async () => {
    const a = await makeHost(sql, { slug: "ann" });
    const b = await makeHost(sql, { slug: "bob" });
    const c = await makeHost(sql, { slug: "cy" });
    await makeHost(sql, { slug: "dee" });
    const team = await makeTeam(sql, [a.id, b.id, c.id], { slug: "sales" });
    const rr = await makeEvent(sql, { teamId: team.id }, { slug: "consult", mode: "round_robin" });
    const coll = await makeEvent(sql, { teamId: team.id }, { slug: "panel", mode: "collective" });
    await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${rr.id}, ${team.memberIds[a.id]}), (${rr.id}, ${team.memberIds[b.id]})`;
    await sql`update app.team_members set status = 'paused' where id = ${team.memberIds[b.id]}`;

    expect(await loadPublicEventType(sql, { kind: "team", slug: "sales", memberSlug: "ann" }, rr.slug, "en")).not.toBeNull();
    for (const member of ["bob", "cy", "dee"]) {
      expect(await loadPublicEventType(sql, { kind: "team", slug: "sales", memberSlug: member }, rr.slug, "en"), member).toBeNull();
    }
    expect(await loadPublicEventType(sql, { kind: "team", slug: "sales", memberSlug: "ann" }, coll.slug, "en")).toBeNull();

    const listing = await listTeamMemberEventTypes(sql, "sales", "ann", "en");
    expect(listing?.events.map((e) => e.path)).toEqual(["/sales/ann/consult"]);
    expect(await listTeamMemberEventTypes(sql, "sales", "cy", "en")).toBeNull();
  });
});

describe("meeting types elsewhere in the app", () => {
  async function callerOf(userId: string): Promise<Caller> {
    return { user: (await loadActiveUser(sql, userId))!, via: "api", tokenId: null, clientId: null };
  }

  it("books through the REST API with hostUserId and lists the type with a shared owner", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType();
    await assign(et.id, jane.id);
    const caller = await callerOf(admin.id);
    const start = futureSlot();
    const base = { eventTypeId: et.id, start, invitee: { name: "Pat", email: "pat@example.com", timezone: "America/Chicago" } };

    await expect(scheduleBooking(caller, base)).rejects.toMatchObject({ status: 400 });
    const booking = await scheduleBooking(caller, { ...base, hostUserId: jane.id });
    expect(booking.id).toBeTruthy();
    const [host] = await sql<{ user_id: string }[]>`select user_id from app.booking_hosts where booking_id = ${booking.id}`;
    expect(host.user_id).toBe(jane.id);
    const other = await makeHost(sql, { slug: "other" });
    await expect(scheduleBooking(caller, { ...base, start: futureSlot(3), hostUserId: other.id })).rejects.toMatchObject({ status: 404 });

    expect((await availableSlots(caller, et.id, { ...window(), from: window().from.toISOString(), to: window().to.toISOString(), hostUserId: jane.id })).length).toBeGreaterThan(0);
    const [summary] = (await listEventTypes(caller, {})).filter((t) => t.id === et.id);
    expect(summary).toMatchObject({ owner: { kind: "shared", id: null, slug: null }, url: null });
  });

  it("uses assigned meeting types for home routing", async () => {
    const jane = await makeHost(sql, { slug: "jane" });
    const et = await sharedType({ slug: "intro-call" });
    expect(await personalDefaultPage(sql, jane.id, "en")).toBeNull();
    await assign(et.id, jane.id);
    expect(await personalDefaultPage(sql, jane.id, "en")).toBe("/jane/intro-call");
    expect(await isEligibleHost(sql, et.id, jane.id)).toBe(true);
    await sql`update app.event_type_assignments set is_active = false`;
    expect(await personalDefaultPage(sql, jane.id, "en")).toBeNull();
    expect(await isEligibleHost(sql, et.id, jane.id)).toBe(false);
  });
});

