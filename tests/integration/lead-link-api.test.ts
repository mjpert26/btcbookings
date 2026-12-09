import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { getBooking, listBookings, rescheduleBooking, scheduleBooking } from "@/server/api/services/bookings";
import { handleBody } from "@/server/mcp/server";
import { bookingById, buildPublicView } from "@/server/booking/view";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { POST as bookPOST } from "@/app/api/public/book/route";

/**
 * The Lead Id an admin's API booking carries (spec 4.1, 4.2 and A11): stored in its own column,
 * never in sf_lead_id at insert, never accepted on the public booking route, and never shown to
 * invitees.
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
  // Outbound requests (Outlook live checks) fail fast; the booking falls back to the cache.
  vi.stubGlobal("fetch", async () => {
    throw new Error("outbound HTTP is disabled in this test");
  });
  resetEnvCache();
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const LEAD15 = "00Q5e00000AbCdE";
const LEAD18 = "00Q5e00000AbCdEEAV";

async function callerOf(userId: string, via: "api" | "mcp" = "api"): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via, tokenId: null, clientId: null };
}

async function page() {
  const host = await makeHost(sql, { name: "Hannah Host" });
  const ev = await makeEvent(sql, { userId: host.id });
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  return { host, ev, admin: await callerOf(admin.id) };
}

function body(eventTypeId: string, over: Record<string, unknown> = {}) {
  const who = invitee();
  return { eventTypeId, start: futureSlot(2), invitee: { name: who.name, email: who.email, timezone: who.timezone }, ...over };
}

async function row(id: string) {
  const [b] = await sql<{ sf_lead_id: string | null; sf_lead_id_requested: string | null; sf_lead_status: string | null; sf_lead_matched_by: string | null }[]>`
    select sf_lead_id, sf_lead_id_requested, sf_lead_status, sf_lead_matched_by from app.bookings where id = ${id}`;
  return b;
}

async function createAudit(id: string) {
  const [a] = await sql<{ after: Record<string, unknown> }[]>`
    select after from app.audit_log where action = 'booking.create' and entity_id = ${id}`;
  return a.after;
}

describe("POST /bookings salesforceLeadId", () => {
  it("stores a 15-character Id as 18 characters in sf_lead_id_requested, never in sf_lead_id", async () => {
    const { ev, admin } = await page();
    const detail = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: LEAD15 }));
    expect(detail.salesforce).toEqual({ leadId: null, requestedLeadId: LEAD18, leadStatus: null, matchedBy: null });
    expect(await row(detail.id)).toEqual({ sf_lead_id: null, sf_lead_id_requested: LEAD18, sf_lead_status: null, sf_lead_matched_by: null });

    const again = await scheduleBooking(admin, body(ev.id, { start: futureSlot(3), salesforceLeadId: LEAD18 }));
    expect((await row(again.id)).sf_lead_id_requested).toBe(LEAD18);
  });

  it("audits that a Lead Id was supplied, never the Id", async () => {
    const { ev, admin } = await page();
    const detail = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: LEAD15 }));
    const after = await createAudit(detail.id);
    expect(after).toMatchObject({ salesforceLeadSupplied: true, createdVia: "api" });
    expect(JSON.stringify(after)).not.toContain(LEAD15);

    const plain = await scheduleBooking(admin, body(ev.id, { start: futureSlot(3) }));
    expect(await createAudit(plain.id)).not.toHaveProperty("salesforceLeadSupplied");
    expect(await row(plain.id)).toMatchObject({ sf_lead_id_requested: null, sf_lead_id: null });
  });

  it("refuses a wrong prefix or a bad checksum with 400 and books nothing", async () => {
    const { ev, admin } = await page();
    for (const bad of ["0015e00000AbCdE", "00Q5e00000AbCdEAAA"]) {
      const err = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: bad })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 400, code: "invalid_request", details: { fields: { salesforceLeadId: expect.any(String) } } });
    }
    expect(await sql`select id from app.bookings`).toHaveLength(0);
  });

  it("is refused for a caller who is not an admin", async () => {
    const { host, ev } = await page();
    const agent = await callerOf(host.id);
    const err = await scheduleBooking(agent, body(ev.id, { salesforceLeadId: LEAD15 })).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 403, code: "admin_only" });
    expect(await sql`select id from app.bookings`).toHaveLength(0);
    // Without the field the agent still books their own page, as before.
    const ok = await scheduleBooking(agent, body(ev.id));
    expect(ok.salesforce.requestedLeadId).toBeNull();
  });

  it("reaches the column through the MCP schedule_meeting tool", async () => {
    const { ev, admin } = await page();
    const mcpAdmin = await callerOf(admin.user.id, "mcp");
    const res = (await handleBody(mcpAdmin, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "schedule_meeting", arguments: body(ev.id, { salesforceLeadId: LEAD15 }) },
    })) as unknown as { result: { isError: boolean; structuredContent: { id: string; createdVia: string } } };
    expect(res.result.isError).toBe(false);
    expect(res.result.structuredContent.createdVia).toBe("mcp");
    expect((await row(res.result.structuredContent.id)).sf_lead_id_requested).toBe(LEAD18);
  });

  it("never reaches invitees: the public view of a booking with a Lead Id holds no Id", async () => {
    const { ev, admin } = await page();
    const detail = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: LEAD15 }));
    const booking = (await bookingById(sql, detail.id))!;
    const view = JSON.stringify(await buildPublicView(sql, booking));
    expect(view).not.toContain(LEAD15);
    expect(view).not.toMatch(/00Q/);
  });
});

describe("idempotent replay of POST /bookings", () => {
  it("replays the same request, Lead Id included", async () => {
    const { ev, admin } = await page();
    const req = body(ev.id, { salesforceLeadId: LEAD15, idempotencyKey: "lead-link-replay-1" });
    const first = await scheduleBooking(admin, req);
    // The 18-character form of the same Id is the same request.
    const again = await scheduleBooking(admin, { ...req, salesforceLeadId: LEAD18 });
    expect(again.id).toBe(first.id);
    expect(await sql`select id from app.bookings`).toHaveLength(1);
  });

  it("refuses a key reused with another, an added or a dropped Lead Id", async () => {
    const { ev, admin } = await page();
    const withId = body(ev.id, { salesforceLeadId: LEAD15, idempotencyKey: "lead-link-replay-2" });
    await scheduleBooking(admin, withId);
    const other = { ...withId, salesforceLeadId: "00Q5e00000ZyXwV" };
    const dropped: Record<string, unknown> = { ...withId };
    delete dropped.salesforceLeadId;
    for (const reuse of [other, dropped]) {
      const err = await scheduleBooking(admin, reuse).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 400, code: "invalid_request", details: { fields: { idempotencyKey: "conflict" } } });
    }

    const plain = body(ev.id, { start: futureSlot(3), idempotencyKey: "lead-link-replay-3" });
    const first = await scheduleBooking(admin, plain);
    const added = await scheduleBooking(admin, { ...plain, salesforceLeadId: LEAD15 }).catch((e: unknown) => e);
    expect(added).toMatchObject({ status: 400, details: { fields: { idempotencyKey: "conflict" } } });
    expect((await scheduleBooking(admin, plain)).id).toBe(first.id);
    expect(await sql`select id from app.bookings`).toHaveLength(2);
  });
});

describe("lookup by Lead Id", () => {
  it("returns the whole reschedule chain to an admin, any status unless one is given", async () => {
    const { ev, admin } = await page();
    const first = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: LEAD15 }));
    const moved = await rescheduleBooking(admin, first.id, { start: futureSlot(4) });
    expect(moved.id).not.toBe(first.id);
    await scheduleBooking(admin, body(ev.id, { start: futureSlot(5) }));

    for (const id of [LEAD15, LEAD18]) {
      const found = await listBookings(admin, { salesforceLeadId: id });
      expect(found.map((b) => [b.id, b.status]).sort(), id).toEqual(
        [
          [first.id, "rescheduled"],
          [moved.id, "confirmed"],
        ].sort(),
      );
      expect(found.every((b) => b.salesforce.requestedLeadId === LEAD18)).toBe(true);
    }
    expect((await listBookings(admin, { salesforceLeadId: LEAD15, status: "confirmed" })).map((b) => b.id)).toEqual([moved.id]);
  });

  it("is refused for managers and agents, who never see Salesforce Ids", async () => {
    const { host, ev, admin } = await page();
    const detail = await scheduleBooking(admin, body(ev.id, { salesforceLeadId: LEAD15 }));
    await sql`update app.bookings set sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${detail.id}`;
    const m = await makeUser(sql, { role: "manager", name: "Mona Manager" });
    const manager = await callerOf(m.id);
    const agent = await callerOf(host.id);

    for (const caller of [manager, agent]) {
      const err = await listBookings(caller, { salesforceLeadId: LEAD15 }).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 403, code: "admin_only" });

      const [summary] = await listBookings(caller, {});
      expect(summary.id).toBe(detail.id);
      expect(summary.salesforce).toEqual({ leadId: null, requestedLeadId: null, leadStatus: null, matchedBy: null });
      const one = await getBooking(caller, detail.id);
      expect(one.salesforce).toEqual({ leadId: null, requestedLeadId: null, leadStatus: null, matchedBy: null });
      expect(JSON.stringify([summary, one])).not.toMatch(/00Q/);
    }

    const [mine] = await listBookings(admin, {});
    expect(mine.salesforce).toEqual({ leadId: LEAD18, requestedLeadId: LEAD18, leadStatus: "updated", matchedBy: "lead_id" });
  });
});

describe("public booking route", () => {
  it("ignores salesforceLeadId", async () => {
    const { host, ev } = await page();
    const who = invitee();
    const res = await bookPOST(
      new NextRequest("http://localhost:3000/api/public/book", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000", "x-forwarded-for": "10.9.8.7" },
        body: JSON.stringify({
          ref: `user:${host.slug}`,
          event: ev.slug,
          lang: "en",
          start: futureSlot(2, 16),
          duration: 30,
          name: who.name,
          email: who.email,
          timezone: who.timezone,
          salesforceLeadId: LEAD15,
          sfLeadIdRequested: LEAD18,
        }),
      }),
    );
    expect(res.status).toBe(201);
    const rows = await sql<{ sf_lead_id_requested: string | null; sf_lead_id: string | null }[]>`select sf_lead_id_requested, sf_lead_id from app.bookings`;
    expect(rows).toEqual([{ sf_lead_id_requested: null, sf_lead_id: null }]);
    expect(JSON.stringify(await res.json())).not.toMatch(/00Q/);
  });
});
