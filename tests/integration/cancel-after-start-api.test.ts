import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { loadActiveUser } from "@/server/auth/session";
import { handleBody } from "@/server/mcp/server";
import { POST as cancelPOST } from "@/app/api/v1/bookings/[id]/cancel/route";

/**
 * Cancellation after the start through the REST API and MCP (spec 6.8): admin keys cancel a
 * started booking only with a reason (409 reason_required otherwise), and the audit entry records
 * the channel and afterStart.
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
const at = (h: number) => new Date(Date.now() + h * HOUR);

async function world(startH: number) {
  const admin = await makeUser(sql, { role: "admin" });
  const host = await makeUser(sql);
  const et = await makeIndividualEventType(sql, host.id);
  const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: at(startH), end: at(startH + 0.5) });
  return { admin, host, bookingId };
}

async function restCancel(key: string, bookingId: string, body: Record<string, unknown>) {
  const req = new Request(`http://localhost:3000/api/v1/bookings/${bookingId}/cancel`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await cancelPOST(req, { params: Promise.resolve({ id: bookingId }) } as never);
  return { status: res.status, body: (await res.json()) as { data?: { status: string }; error?: { code: string; message: string } } };
}

async function mcpCancel(userId: string, args: Record<string, unknown>) {
  const caller = { user: (await loadActiveUser(sql, userId))!, via: "mcp" as const, tokenId: null, clientId: null };
  const out = (await handleBody(caller, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "cancel_booking", arguments: args } })) as unknown as {
    result: { isError: boolean; content: { text: string }[] };
  };
  return { isError: out.result.isError, value: JSON.parse(out.result.content[0].text) as Record<string, unknown> };
}

const cancelEntries = () =>
  sql<{ via: string; actor_user_id: string; after: Record<string, unknown> }[]>`select via, actor_user_id, after from app.audit_log where action = 'booking.cancel'`;

describe("REST cancel after the start", () => {
  it("answers 409 reason_required without a reason, then cancels with one", async () => {
    const w = await world(-1);
    const { key } = await createApiKey(w.admin.id, "test", { expiresInDays: 30 });
    for (const body of [{}, { reason: "  " }, { reason: "no" }]) {
      const res = await restCancel(key, w.bookingId, body);
      expect(res, JSON.stringify(body)).toMatchObject({
        status: 409,
        body: { error: { code: "reason_required", message: "This meeting has started. Cancelling it needs a reason of at least 3 characters." } },
      });
    }
    expect(await cancelEntries()).toEqual([]);
    const ok = await restCancel(key, w.bookingId, { reason: "Merchant called to cancel" });
    expect(ok).toMatchObject({ status: 200, body: { data: { status: "cancelled" } } });
    expect(await cancelEntries()).toEqual([
      { via: "api", actor_user_id: w.admin.id, after: { status: "cancelled", cancelledBy: "host", reason: "Merchant called to cancel", afterStart: true } },
    ]);
  });

  it("refuses a key of someone who is not an admin", async () => {
    const w = await world(-1);
    const { key } = await createApiKey(w.host.id, "test", { expiresInDays: 30 });
    const res = await restCancel(key, w.bookingId, { reason: "Merchant called to cancel" });
    expect(res).toMatchObject({ status: 403, body: { error: { code: "admin_only" } } });
  });

  it("cancels before the start without a reason, as before", async () => {
    const w = await world(24);
    const { key } = await createApiKey(w.admin.id, "test", { expiresInDays: 30 });
    expect(await restCancel(key, w.bookingId, {})).toMatchObject({ status: 200, body: { data: { status: "cancelled" } } });
    expect((await cancelEntries())[0].after).not.toHaveProperty("afterStart");
  });
});

describe("MCP cancel_booking after the start", () => {
  it("answers reason_required without a reason, then cancels with one", async () => {
    const w = await world(-1);
    expect(await mcpCancel(w.admin.id, { bookingId: w.bookingId })).toMatchObject({ isError: true, value: { code: "reason_required" } });
    expect(await mcpCancel(w.admin.id, { bookingId: w.bookingId, reason: "Merchant called to cancel" })).toMatchObject({
      isError: false,
      value: { status: "cancelled" },
    });
    expect(await cancelEntries()).toMatchObject([{ via: "mcp", after: { afterStart: true } }]);
  });

  it("tells a host below the admin-only gate to ask an admin", async () => {
    const w = await world(-1);
    expect(await mcpCancel(w.host.id, { bookingId: w.bookingId, reason: "Merchant called to cancel" })).toMatchObject({
      isError: true,
      value: { code: "forbidden", error: "This meeting has started. Ask an admin to cancel it." },
    });
    const [b] = await sql<{ status: string }[]>`select status::text as status from app.bookings where id = ${w.bookingId}`;
    expect(b.status).toBe("confirmed");
  });
});
