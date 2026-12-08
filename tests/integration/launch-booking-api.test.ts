import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { rescheduleByInvitee } from "@/server/booking/manage";
import { loadActiveUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { getBooking, listBookings } from "@/server/api/services/bookings";
import { cancelBooking } from "@/server/api/services/booking-cancel";
import { apiIdempotencyKey, canonicalJson, requestHash } from "@/server/api/idempotency";

/**
 * The REST and MCP booking summary gains flaggedReason, salesforce, noShows and repNoShowCheck,
 * and the list gains the salesforceLeadId and noShow filters (spec 4.4 and 6.6).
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

const LEAD15 = "00Q5e00000AbCdE";
const LEAD18 = "00Q5e00000AbCdEEAV";
const HOUR = 3_600_000;

async function callerOf(userId: string): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via: "api", tokenId: null, clientId: null };
}

async function world() {
  const admin = await makeUser(sql, { role: "admin" });
  const host = await makeUser(sql, { name: "Hannah Host" });
  const et = await makeIndividualEventType(sql, host.id);
  const b = (h: number, status: "confirmed" | "cancelled" = "confirmed") =>
    makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + h * HOUR), end: new Date(Date.now() + (h + 0.5) * HOUR), status });
  return { admin: await callerOf(admin.id), adminId: admin.id, host, b };
}

describe("salesforceLeadId filter and the salesforce summary", () => {
  it("matches the confirmed or the requested Lead Id, 15 or 18 characters, any status", async () => {
    const { admin, b } = await world();
    const confirmed = await b(24);
    const requested = await b(48, "cancelled");
    await b(72);
    await sql`update app.bookings set sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${confirmed}`;
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18} where id = ${requested}`;

    // The checksum (last 3 characters) is compared without regard to case.
    for (const id of [LEAD15, LEAD18, `${LEAD15}eav`]) {
      const found = await listBookings(admin, { salesforceLeadId: id });
      expect(found.map((x) => x.id).sort(), id).toEqual([confirmed, requested].sort());
    }
    const [one] = await listBookings(admin, { salesforceLeadId: LEAD15, status: "confirmed" });
    expect(one.salesforce).toEqual({ leadId: LEAD18, requestedLeadId: null, leadStatus: "updated", matchedBy: "lead_id" });
    expect(one.flaggedReason).toBeNull();
  });

  it("refuses a bad checksum or prefix with 400", async () => {
    const { admin } = await world();
    for (const bad of ["00Q5e00000AbCdEAAA", "00Qbad", "0015e00000AbCdEEAV"]) {
      const err = await listBookings(admin, { salesforceLeadId: bad }).catch((e: unknown) => e);
      expect(err, bad).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
    }
  });
});

describe("noShow filter and the no-show summary", () => {
  it("filters by active no-show rows and summarizes them", async () => {
    const { admin, adminId, host, b } = await world();
    const merchant = await b(-2);
    const rep = await b(-3);
    const disputed = await b(-4);
    const cleared = await b(-5);
    const none = await b(-6);
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note) values (${merchant}, 'merchant', ${host.id}, 'host', 'web', 'No answer')`;
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode) values (${rep}, 'rep', ${host.id}, 'system', 'system', 'record')`;
    const taskId = "00THp00000xYzAbMAK";
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by, sf_task_id) values (${disputed}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), ${host.id}, ${taskId})`;
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by, undone_by_role, undo_reason)
              values (${cleared}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), ${adminId}, 'admin', 'Rep was on the call')`;
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, outcome, reason) values (${rep}, 1, now(), now(), 'rep_no_show', null), (${none}, 1, now(), now(), 'held', 'status_changed')`;

    const ids = async (noShow: "merchant" | "rep" | "rep_disputed" | "any" | "none") => (await listBookings(admin, { noShow })).map((x) => x.id).sort();
    expect(await ids("merchant")).toEqual([merchant]);
    expect(await ids("rep")).toEqual([rep, disputed].sort());
    expect(await ids("rep_disputed")).toEqual([disputed]);
    expect(await ids("any")).toEqual([merchant, rep, disputed].sort());
    expect(await ids("none")).toEqual([cleared, none].sort());

    const m = await getBooking(admin, merchant);
    expect(m.noShows.merchant).toMatchObject({ markedBy: { id: host.id, name: "Hannah Host" }, source: "web", note: "No answer" });
    expect(m.noShows.rep).toBeNull();
    const r = await getBooking(admin, rep);
    expect(r.noShows.rep).toMatchObject({ user: { id: host.id, name: "Hannah Host" }, mode: "record", disputedAt: null, cleared: null });
    expect(r.repNoShowCheck).toMatchObject({ outcome: "rep_no_show", reason: null });
    const c = await getBooking(admin, cleared);
    expect(c.noShows.rep?.cleared).toMatchObject({ by: { id: adminId }, reason: "Rep was on the call" });
    const [n] = await listBookings(admin, { noShow: "none", status: "confirmed", from: new Date(Date.now() - 6.5 * HOUR).toISOString(), to: new Date(Date.now() - 5.5 * HOUR).toISOString() });
    expect(n.repNoShowCheck).toMatchObject({ outcome: "held", reason: "status_changed" });

    // The summary never carries the Salesforce Task Id (spec 6.6): exact key sets, and the Id
    // of the disputed notify row appears in neither the detail nor the listing.
    const d = await getBooking(admin, disputed);
    expect(Object.keys(d.noShows).sort()).toEqual(["merchant", "rep"]);
    expect(Object.keys(d.noShows.rep!).sort()).toEqual(["cleared", "disputeClosedAt", "disputedAt", "id", "mode", "recordedAt", "user"]);
    expect(Object.keys(m.noShows.merchant!).sort()).toEqual(["id", "markedAt", "markedBy", "note", "source"]);
    expect(Object.keys(r.repNoShowCheck!).sort()).toEqual(["checkedAt", "outcome", "reason"]);
    expect(JSON.stringify({ noShows: d.noShows, repNoShowCheck: d.repNoShowCheck })).not.toMatch(/task/i);
    expect(JSON.stringify(d)).not.toContain(taskId);
    const [listed] = await listBookings(admin, { noShow: "rep_disputed" });
    expect(listed.id).toBe(disputed);
    expect(JSON.stringify(listed)).not.toContain(taskId);
  });
});

describe("cancel moved to booking-cancel.ts", () => {
  it("still cancels through the API service", async () => {
    const { admin, b } = await world();
    const id = await b(24);
    const detail = await cancelBooking(admin, id, "Merchant asked");
    expect(detail.status).toBe("cancelled");
  });
});

describe("reschedule keeps the requested Lead Id", () => {
  it("copies sf_lead_id_requested to the new booking", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const r1 = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(2, 15), durationMin: 30, ...invitee() });
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18} where id = ${r1.bookingId}`;
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 17) });
    const [row] = await sql`select sf_lead_id_requested, sf_lead_id from app.bookings where id = ${r2.bookingId}`;
    expect(row).toEqual({ sf_lead_id_requested: LEAD18, sf_lead_id: null });
  });
});

describe("API idempotency keys", () => {
  it("scopes keys to the caller and hashes bodies canonically", () => {
    const a = apiIdempotencyKey("11111111-1111-4111-8111-111111111111", "retry-me-please");
    const b = apiIdempotencyKey("22222222-2222-4222-8222-222222222222", "retry-me-please");
    expect(a).toMatch(/^api_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(apiIdempotencyKey("11111111-1111-4111-8111-111111111111", undefined)).toBeNull();
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"x":2,"y":1}]},"b":1}');
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
    expect(requestHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
