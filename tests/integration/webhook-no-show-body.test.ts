import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { buildNoShowEventBody } from "@/server/webhooks/no-show-body";
import type { NoShowWebhookEvent } from "@/server/webhooks/payload";

/**
 * The slim body of the no-show webhook events (spec 10, A25): built from the booking_no_shows
 * row's fixed fields, with the booking's times, page, team and host names only. Never the
 * invitee's name, email or phone, answers, location, notes, undo or clear reasons, the mode or
 * Salesforce Ids.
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
const SECRETS = [
  "Jane Merchant",
  "jane.merchant@example.com",
  "+13125550147",
  "Revenue is 40k a month",
  "Suite 400, 1 Main St",
  "Called twice, no answer",
  "Marked the wrong meeting",
  "Rep was on the call after all",
  "00Q5e00000AbCdEEAV",
  "00THp00000xYzAbMAK",
  "@",
];

async function world() {
  const host = await makeUser(sql, { name: "Hal Host" });
  const former = await makeUser(sql, { name: "Fay Former" });
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { name: "Funding Call", mode: "round_robin" });
  await sql`update app.teams set name = 'Acme', page_settings = '{"displayName":"Acme Partners"}' where id = ${teamId}`;
  const start = new Date(Date.now() - HOUR);
  const end = new Date(Date.now() - HOUR / 2);
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    start,
    end,
    hosts: [{ userId: host.id }],
    inviteeName: "Jane Merchant",
    inviteeEmail: "jane.merchant@example.com",
    inviteePhone: "+13125550147",
    locationType: "in_person",
  });
  await sql`update app.bookings set location_detail = 'Suite 400, 1 Main St', sf_lead_id = '00Q5e00000AbCdEEAV' where id = ${bookingId}`;
  await sql`insert into app.booking_answers (booking_id, question_key, value) values (${bookingId}, 'revenue', 'Revenue is 40k a month')`;
  // A former host, reassigned away before the meeting.
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, reassigned_at)
    values (${bookingId}, ${former.id}, 'primary', tstzrange(${start}, ${end}), false, now() - interval '2 days')
  `;
  const [et] = await sql<{ slug: string }[]>`select slug from app.event_types where id = ${eventTypeId}`;
  return { host, former, admin, eventTypeId, eventTypeSlug: et.slug, teamId, bookingId, start, end };
}

async function merchantRow(bookingId: string, markedBy: string) {
  const [r] = await sql<{ id: string; created_at: Date }[]>`
    insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note)
    values (${bookingId}, 'merchant', ${markedBy}, 'host', 'web', 'Called twice, no answer') returning id, created_at
  `;
  return r;
}

async function repRow(bookingId: string, userId: string, mode: "record" | "notify") {
  const [r] = await sql<{ id: string; created_at: Date }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, sf_task_id)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}, ${mode === "notify" ? "00THp00000xYzAbMAK" : null}) returning id, created_at
  `;
  return r;
}

async function undo(id: string, by: string, role: "host" | "admin", reason: string) {
  const [r] = await sql<{ undone_at: Date }[]>`
    update app.booking_no_shows set undone_at = now(), undone_by = ${by}, undone_by_role = ${role}, undo_reason = ${reason} where id = ${id} returning undone_at
  `;
  return r.undone_at;
}

const build = (bookingId: string, event: NoShowWebhookEvent, noShowId: string) =>
  buildNoShowEventBody(sql, { bookingId, event, eventId: "11111111-1111-4111-8111-111111111111", occurredAt: "2026-12-08T20:00:00.000Z", noShowId });

function expectSlim(body: unknown) {
  const text = JSON.stringify(body);
  for (const s of SECRETS) expect(text, s).not.toContain(s);
  for (const key of ["invitee", "answers", "location", "note", "reason", "mode", "salesforce", "email", "phone", "cancellation"]) {
    expect(text, key).not.toContain(`"${key}"`);
  }
}

describe("buildNoShowEventBody", () => {
  it("builds booking.no_show and booking.no_show_removed from the merchant row", async () => {
    const w = await world();
    const m = await merchantRow(w.bookingId, w.host.id);
    const booking = {
      id: w.bookingId,
      status: "confirmed",
      start: w.start.toISOString(),
      end: w.end.toISOString(),
      eventType: { id: w.eventTypeId, name: "Funding Call", slug: w.eventTypeSlug },
      team: { id: w.teamId, name: "Acme", slug: expect.any(String), partnerName: "Acme Partners" },
      hosts: [
        { name: "Hal Host", role: "primary", active: true },
        { name: "Fay Former", role: "primary", active: false },
      ],
    };
    const marked = await build(w.bookingId, "booking.no_show", m.id);
    expect(marked).toEqual({
      id: "11111111-1111-4111-8111-111111111111",
      type: "booking.no_show",
      createdAt: "2026-12-08T20:00:00.000Z",
      data: {
        booking,
        noShow: { id: m.id, kind: "merchant", markedAt: m.created_at.toISOString(), markedBy: "host", removedAt: null, removedBy: null, userId: null },
      },
    });
    expectSlim(marked);

    const undoneAt = await undo(m.id, w.admin.id, "admin", "Marked the wrong meeting");
    const removed = await build(w.bookingId, "booking.no_show_removed", m.id);
    expect(removed?.data.noShow).toEqual({ id: m.id, kind: "merchant", markedAt: m.created_at.toISOString(), markedBy: "host", removedAt: undoneAt.toISOString(), removedBy: "admin", userId: null });
    expectSlim(removed);
    // The mark event keeps describing the mark when it is sent after the undo.
    expect((await build(w.bookingId, "booking.no_show", m.id))?.data.noShow).toMatchObject({ removedAt: null, removedBy: null });
  });

  it("builds the rep events from a notify-mode row, with the rep's user id", async () => {
    const w = await world();
    const r = await repRow(w.bookingId, w.host.id, "notify");
    const recorded = await build(w.bookingId, "booking.rep_no_show", r.id);
    expect(recorded?.type).toBe("booking.rep_no_show");
    expect(recorded?.data.noShow).toEqual({ id: r.id, kind: "rep", markedAt: r.created_at.toISOString(), markedBy: "system", removedAt: null, removedBy: null, userId: w.host.id });
    expectSlim(recorded);
    const clearedAt = await undo(r.id, w.admin.id, "admin", "Rep was on the call after all");
    const cleared = await build(w.bookingId, "booking.rep_no_show_cleared", r.id);
    expect(cleared?.data.noShow).toMatchObject({ removedAt: clearedAt.toISOString(), removedBy: "admin", userId: w.host.id });
    expectSlim(cleared);
  });

  it("builds nothing when the row does not fit the event", async () => {
    const w = await world();
    const m = await merchantRow(w.bookingId, w.host.id);
    const record = await repRow(w.bookingId, w.host.id, "record");
    expect(await build(w.bookingId, "booking.rep_no_show", record.id)).toBeNull();
    expect(await build(w.bookingId, "booking.rep_no_show", m.id)).toBeNull();
    expect(await build(w.bookingId, "booking.no_show", record.id)).toBeNull();
    expect(await build(w.bookingId, "booking.no_show_removed", m.id)).toBeNull();
    expect(await build(randomUUID(), "booking.no_show", m.id)).toBeNull();
    expect(await build(w.bookingId, "booking.no_show", randomUUID())).toBeNull();
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await build(w.bookingId, "booking.no_show", m.id)).toBeNull();
  });

  it("gives team null for an individual page", async () => {
    const host = await makeUser(sql);
    const [et] = await sql<{ id: string }[]>`insert into app.event_types (owner_user_id, slug, name) values (${host.id}, 'solo', 'Solo') returning id`;
    const bookingId = await makeBooking(sql, { eventTypeId: et.id, hosts: [{ userId: host.id }], start: new Date(Date.now() - HOUR), end: new Date(Date.now() - HOUR / 2) });
    const m = await merchantRow(bookingId, host.id);
    expect((await build(bookingId, "booking.no_show", m.id))?.data.booking.team).toBeNull();
  });
});
