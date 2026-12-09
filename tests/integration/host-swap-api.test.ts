import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { installGraphMock, json, resetGraph, type GraphMock } from "../helpers/graph-mock";
import type { Sql } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { POST as reassignPOST } from "@/app/api/v1/bookings/[id]/reassign/route";
import { GET as availabilityGET } from "@/app/api/v1/bookings/[id]/host-availability/route";
import { handleBody } from "@/server/mcp/server";
import { loadActiveUser } from "@/server/auth/session";
import { MCP_CANNOT_FORCE_MESSAGE } from "@/lib/host-swap";
import { HOUR, swapWorld, type SwapWorld } from "./host-swap-world";

/**
 * REST endpoints of the host swap (spec 2.6; C8): POST /bookings/{id}/reassign and
 * GET /bookings/{id}/host-availability, admin keys only, with the error shapes of
 * SWAP_ERROR_STATUS. Outlook is answered by the Graph mock.
 */

let sql: Sql;
let graph: GraphMock;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  resetGraph();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  graph = installGraphMock();
  freeSchedule();
});
afterEach(() => resetGraph());

const BASE = "http://localhost:3000";

/** The JSON answer of the API: { data } or { error }. */
type ApiBody = {
  data: Record<string, unknown> & { booking: Record<string, unknown> & { hosts: unknown[] }; reassignment: Record<string, unknown> };
  error: { code: string; message: string; details?: Record<string, unknown> };
};
const ctx = (id: string) => ({ params: Promise.resolve({ id }) }) as never;

function freeSchedule() {
  graph.on("POST", /\/me\/calendar\/getSchedule$/, json(200, { value: [{ scheduleId: "x", scheduleItems: [] }] }));
}

function busySchedule(start: Date, end: Date) {
  const utc = (d: Date) => d.toISOString().slice(0, 19);
  graph.on(
    "POST",
    /\/me\/calendar\/getSchedule$/,
    json(200, { value: [{ scheduleId: "x", scheduleItems: [{ status: "busy", start: { dateTime: utc(start), timeZone: "UTC" }, end: { dateTime: utc(end), timeZone: "UTC" } }] }] }),
  );
}

async function keyOf(userId: string): Promise<string> {
  return (await createApiKey(userId, "swap tests", { expiresInDays: 30 })).key;
}

async function reassign(token: string, bookingId: string, body: unknown) {
  const res = await reassignPOST(
    new Request(`${BASE}/api/v1/bookings/${bookingId}/reassign`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    ctx(bookingId),
  );
  return { status: res.status, body: (await res.json()) as ApiBody };
}

async function availability(token: string, bookingId: string, query: string) {
  const res = await availabilityGET(
    new Request(`${BASE}/api/v1/bookings/${bookingId}/host-availability?${query}`, { headers: { authorization: `Bearer ${token}` } }),
    ctx(bookingId),
  );
  return { status: res.status, body: (await res.json()) as ApiBody };
}

describe("POST /api/v1/bookings/{id}/reassign", () => {
  let w: SwapWorld;
  let token: string;
  beforeEach(async () => {
    w = await swapWorld(sql);
    token = await keyOf(w.admin.id);
  });

  it("swaps the host and answers with the booking and the reassignment", async () => {
    const res = await reassign(token, w.bookingId, { toUserId: w.mia.id });
    expect(res.status).toBe(200);
    expect(res.body.data.reassignment).toMatchObject({
      changed: true,
      replayed: false,
      appliedSwap: null,
      fromUserId: w.ann.id,
      toUserId: w.mia.id,
      role: "primary",
      forced: false,
      checkedLive: true,
      overriddenConflicts: [],
      repNoShowCheckExempt: false,
      salesforceOwner: { status: "not_applicable", reason: "disabled" },
    });
    expect(res.body.data.booking).toMatchObject({ id: w.bookingId, status: "confirmed" });
    expect(res.body.data.booking.hosts).toEqual([expect.objectContaining({ userId: w.mia.id, role: "primary", active: true })]);
    const [entry] = await sql`select actor_user_id, via from app.audit_log where action = 'booking.reassign'`;
    expect(entry).toEqual({ actor_user_id: w.admin.id, via: "api" });
  });

  it("answers 409 host_unavailable with the conflicts, then swaps with force and a reason", async () => {
    busySchedule(w.start, w.end);
    const res = await reassign(token, w.bookingId, { toUserId: w.mia.id });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: "host_unavailable",
      details: { checkedLive: true, canForce: true, conflicts: [{ code: "outlook_busy", start: w.start.toISOString(), end: w.end.toISOString(), showAs: "busy" }] },
    });
    const forced = await reassign(token, w.bookingId, { toUserId: w.mia.id, force: true, reason: "Customer asked for Mia" });
    expect(forced.status).toBe(200);
    expect(forced.body.data.reassignment).toMatchObject({ forced: true, overriddenConflicts: ["outlook_busy"], repNoShowCheckExempt: true });
  });

  it("answers 400 for a force without a reason and for bad ids, and from_required for collective bookings", async () => {
    expect((await reassign(token, w.bookingId, { toUserId: w.mia.id, force: true })).body.error).toMatchObject({
      code: "invalid_request",
      details: { fields: { reason: expect.any(String) } },
    });
    expect((await reassign(token, w.bookingId, { toUserId: "nope" })).status).toBe(400);
    expect((await reassign(token, w.bookingId, { toUserId: w.mia.id, idempotencyKey: "short" })).status).toBe(400);
    const c = await swapWorld(sql, { mode: "collective" });
    const res = await reassign(await keyOf(c.admin.id), c.bookingId, { toUserId: c.mia.id });
    expect(res).toMatchObject({ status: 400, body: { error: { code: "from_required" } } });
  });

  it("answers 409 for hard blocks, 404 for unknown bookings and users", async () => {
    expect(await reassign(token, w.bookingId, { toUserId: w.ann.id })).toMatchObject({ status: 409, body: { error: { code: "target_already_host" } } });
    expect(await reassign(token, "00000000-0000-4000-8000-000000000009", { toUserId: w.mia.id })).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    expect(await reassign(token, w.bookingId, { toUserId: "00000000-0000-4000-8000-000000000008" })).toMatchObject({ status: 404 });
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await reassign(token, w.bookingId, { toUserId: w.mia.id })).toMatchObject({ status: 409, body: { error: { code: "imported" } } });
  });

  it("replays by idempotency key and answers idempotency_conflict for another body", async () => {
    const first = await reassign(token, w.bookingId, { toUserId: w.mia.id, idempotencyKey: "rest-key-0001" });
    const again = await reassign(token, w.bookingId, { toUserId: w.mia.id, idempotencyKey: "rest-key-0001" });
    expect(again.status).toBe(200);
    expect(again.body.data.reassignment).toEqual({ ...first.body.data.reassignment, replayed: true });
    expect(await reassign(token, w.bookingId, { toUserId: w.oz.id, idempotencyKey: "rest-key-0001" })).toMatchObject({
      status: 409,
      body: { error: { code: "idempotency_conflict" } },
    });
  });

  it("refuses keys of users who are not admins", async () => {
    for (const who of [w.teamAdmin.id, w.manager.id, w.ann.id]) {
      expect((await reassign(await keyOf(who), w.bookingId, { toUserId: w.mia.id })).body.error.code, who).toBe("admin_only");
    }
    const res = await reassign(await keyOf(w.manager.id), w.bookingId, { toUserId: w.mia.id });
    expect(res.status).toBe(403);
    expect(await sql`select 1 from app.audit_log where action = 'booking.reassign'`).toHaveLength(0);
  });
});

describe("GET /api/v1/bookings/{id}/host-availability", () => {
  it("returns the HostCheck of a target", async () => {
    const w = await swapWorld(sql);
    const token = await keyOf(w.admin.id);
    const free = await availability(token, w.bookingId, `userId=${w.mia.id}`);
    expect(free).toEqual({ status: 200, body: { data: { free: true, checkedLive: true, canForce: false, hardBlocks: [], conflicts: [] } } });
    busySchedule(new Date(w.start.getTime() - HOUR), w.end);
    const busy = await availability(token, w.bookingId, `userId=${w.mia.id}&fromUserId=${w.ann.id}`);
    expect(busy.body.data).toMatchObject({ free: false, canForce: true, conflicts: [{ code: "outlook_busy" }] });
  });

  it("answers 400 without a user id and admin_only for other keys", async () => {
    const w = await swapWorld(sql);
    expect((await availability(await keyOf(w.admin.id), w.bookingId, "")).status).toBe(400);
    expect((await availability(await keyOf(w.teamAdmin.id), w.bookingId, `userId=${w.mia.id}`)).body.error.code).toBe("admin_only");
  });
});

describe("MCP tools", () => {
  async function call(userId: string, name: string, args: Record<string, unknown>) {
    const caller = { user: (await loadActiveUser(sql, userId))!, via: "mcp" as const, tokenId: null, clientId: null };
    const res = (await handleBody(caller, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as unknown as {
      result: { isError: boolean; structuredContent: Record<string, unknown> & { reassignment?: Record<string, unknown>; details?: Record<string, unknown> } };
    };
    return res.result;
  }

  it("swaps through reassign_booking_host and records via mcp", async () => {
    const w = await swapWorld(sql);
    const out = await call(w.admin.id, "reassign_booking_host", { bookingId: w.bookingId, toUserId: w.mia.id });
    expect(out.isError).toBe(false);
    expect(out.structuredContent.reassignment).toMatchObject({ changed: true, toUserId: w.mia.id });
    const [entry] = await sql`select via from app.audit_log where action = 'booking.reassign'`;
    expect(entry.via).toBe("mcp");
  });

  it("cannot force: conflicts answer host_unavailable with canForce false, even when force is sent", async () => {
    const w = await swapWorld(sql);
    busySchedule(w.start, w.end);
    const out = await call(w.admin.id, "reassign_booking_host", { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Please force it" });
    expect(out.isError).toBe(true);
    expect(out.structuredContent).toMatchObject({ code: "host_unavailable", error: MCP_CANNOT_FORCE_MESSAGE, details: { canForce: false } });
    expect(await sql`select 1 from app.audit_log where action = 'booking.reassign'`).toHaveLength(0);
    const check = await call(w.admin.id, "check_host_availability", { bookingId: w.bookingId, userId: w.mia.id });
    expect(check).toMatchObject({ isError: false, structuredContent: { free: false, canForce: false } });
  });
});
