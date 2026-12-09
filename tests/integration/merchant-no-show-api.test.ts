import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { openApiDocument } from "@/server/api/openapi";
import { loadActiveUser } from "@/server/auth/session";
import { handleBody } from "@/server/mcp/server";
import { DELETE as undoDELETE, POST as markPOST } from "@/app/api/v1/bookings/[id]/merchant-no-show/route";

/**
 * REST merchant no-shows (spec 6.2, C8): POST and DELETE /api/v1/bookings/{id}/merchant-no-show
 * with admin keys. Answers carry the booking's no-shows; refusals use the launch API codes.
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

type Body = { data?: Record<string, unknown>; error?: { code: string; message: string; details?: Record<string, unknown> } };

async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const host = await makeUser(sql);
  const et = await makeIndividualEventType(sql, host.id);
  const booking = (startH: number) => makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: at(startH), end: at(startH + 0.5) });
  const { key } = await createApiKey(admin.id, "test", { expiresInDays: 30 });
  return { admin, host, booking, key };
}

async function call(method: "POST" | "DELETE", key: string, bookingId: string, opts: { body?: unknown; query?: string } = {}) {
  const req = new Request(`http://localhost:3000/api/v1/bookings/${bookingId}/merchant-no-show${opts.query ?? ""}`, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const ctx = { params: Promise.resolve({ id: bookingId }) } as never;
  const res = await (method === "POST" ? markPOST(req, ctx) : undoDELETE(req, ctx));
  return { status: res.status, body: (await res.json()) as Body };
}

describe("POST /api/v1/bookings/{id}/merchant-no-show", () => {
  it("marks, answers with the booking's no-shows, and replays with created: false", async () => {
    const w = await world();
    const id = await w.booking(-1);
    const first = await call("POST", w.key, id, { body: { note: "Merchant never joined" } });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({
      created: true,
      noShows: { merchant: { markedBy: { id: w.admin.id, name: "Ada Admin" }, source: "api", note: "Merchant never joined" }, rep: null },
    });
    const again = await call("POST", w.key, id, { body: {} });
    expect(again).toMatchObject({ status: 200, body: { data: { created: false } } });
    const entries = await sql<{ action: string; via: string }[]>`select action, via from app.audit_log where entity_id = ${id}`;
    expect(entries).toEqual([{ action: "booking.merchant_no_show", via: "api" }]);
  });

  it("answers 409 for bookings that have not started, are not live or were imported, and 404 for unknown ones", async () => {
    const w = await world();
    expect(await call("POST", w.key, await w.booking(2), { body: {} })).toMatchObject({ status: 409, body: { error: { code: "not_started" } } });
    const cancelled = await w.booking(-3);
    await sql`update app.bookings set status = 'cancelled' where id = ${cancelled}`;
    expect(await call("POST", w.key, cancelled, { body: {} })).toMatchObject({ status: 409, body: { error: { code: "not_live" } } });
    const imported = await w.booking(-5);
    await sql`update app.bookings set import_source = 'calendly' where id = ${imported}`;
    expect(await call("POST", w.key, imported, { body: {} })).toMatchObject({ status: 409, body: { error: { code: "imported" } } });
    expect(await call("POST", w.key, "00000000-0000-4000-8000-000000000000", { body: {} })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await call("POST", w.key, "not-a-uuid", { body: {} })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
  });

  it("refuses a note over 500 characters", async () => {
    const w = await world();
    const res = await call("POST", w.key, await w.booking(-1), { body: { note: "x".repeat(501) } });
    expect(res).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { fields: { note: expect.any(String) } } } } });
  });

  it("refuses keys of people who are not admins", async () => {
    const w = await world();
    const { key } = await createApiKey(w.host.id, "test", { expiresInDays: 30 });
    expect(await call("POST", key, await w.booking(-1), { body: {} })).toMatchObject({ status: 403, body: { error: { code: "admin_only" } } });
  });
});

describe("DELETE /api/v1/bookings/{id}/merchant-no-show", () => {
  it("undoes the mark with an optional reason, then answers 409 not_marked", async () => {
    const w = await world();
    const id = await w.booking(-1);
    await call("POST", w.key, id, { body: {} });
    const undone = await call("DELETE", w.key, id, { query: "?reason=Merchant%20joined%20late" });
    expect(undone).toEqual({ status: 200, body: { data: { noShows: { merchant: null, rep: null } } } });
    const [row] = await sql<{ undo_reason: string; undone_by_role: string }[]>`select undo_reason, undone_by_role from app.booking_no_shows where booking_id = ${id}`;
    expect(row).toEqual({ undo_reason: "Merchant joined late", undone_by_role: "admin" });
    expect(await call("DELETE", w.key, id)).toMatchObject({ status: 409, body: { error: { code: "not_marked" } } });
  });

  it("refuses a reason over 200 characters", async () => {
    const w = await world();
    const id = await w.booking(-1);
    await call("POST", w.key, id, { body: {} });
    const res = await call("DELETE", w.key, id, { query: `?reason=${"x".repeat(201)}` });
    expect(res).toMatchObject({ status: 400, body: { error: { code: "invalid_request", details: { fields: { reason: expect.any(String) } } } } });
  });
});

describe("MCP mark_merchant_no_show and undo_merchant_no_show", () => {
  async function tool(userId: string, name: string, args: Record<string, unknown>) {
    const caller = { user: (await loadActiveUser(sql, userId))!, via: "mcp" as const, tokenId: null, clientId: null };
    const out = (await handleBody(caller, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as unknown as {
      result: { isError: boolean; content: { text: string }[] };
    };
    return { isError: out.result.isError, value: JSON.parse(out.result.content[0].text) as Record<string, unknown> };
  }

  it("mark and undo as the caller, with the MCP channel on the audit entries", async () => {
    const w = await world();
    const id = await w.booking(-1);
    const marked = await tool(w.admin.id, "mark_merchant_no_show", { bookingId: id, note: "No answer" });
    expect(marked).toMatchObject({ isError: false, value: { created: true, noShows: { merchant: { source: "mcp", note: "No answer" } } } });
    const undone = await tool(w.admin.id, "undo_merchant_no_show", { bookingId: id, reason: "Joined late" });
    expect(undone).toEqual({ isError: false, value: { noShows: { merchant: null, rep: null } } });
    const entries = await sql<{ action: string; via: string }[]>`select action, via from app.audit_log where entity_id = ${id} order by created_at`;
    expect(entries).toEqual([
      { action: "booking.merchant_no_show", via: "mcp" },
      { action: "booking.merchant_no_show_undo", via: "mcp" },
    ]);
  });

  it("report refusals with their codes", async () => {
    const w = await world();
    expect(await tool(w.admin.id, "mark_merchant_no_show", { bookingId: await w.booking(2) })).toMatchObject({ isError: true, value: { code: "not_started" } });
    expect(await tool(w.admin.id, "undo_merchant_no_show", { bookingId: await w.booking(-1) })).toMatchObject({ isError: true, value: { code: "not_marked" } });
    // Below the admin-only gate, the host of a long-past meeting is refused by the database.
    const old = await w.booking(-24 * 10);
    expect(await tool(w.host.id, "mark_merchant_no_show", { bookingId: old })).toMatchObject({ isError: true, value: { code: "forbidden" } });
  });
});

describe("OpenAPI", () => {
  it("lists both operations", () => {
    const paths = openApiDocument().paths as Record<string, Record<string, { summary: string; responses: Record<string, unknown> }>>;
    const path = paths["/bookings/{id}/merchant-no-show"];
    expect(Object.keys(path).sort()).toEqual(["delete", "post"]);
    expect(Object.keys(path.post.responses)).toEqual(expect.arrayContaining(["200", "404", "409"]));
    expect(Object.keys(path.delete.responses)).toEqual(expect.arrayContaining(["200", "404", "409"]));
  });
});
