import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { repWorld, type RepWorld } from "./rep-no-show-fixtures";

/**
 * POST /api/v1/bookings/{id}/rep-no-show/clear, the MCP tool clear_rep_no_show and the OpenAPI
 * path (spec 6.5 and contract C8, C9): admin keys only, 200 { noShows } without the Task Id,
 * 400, 404, 409 not_recorded, audit via api and mcp.
 */

// Request logging runs in after(); outside a request it is not needed here.
vi.mock("next/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("next/server")>();
  return { ...actual, after: () => {} };
});

const { POST } = await import("@/app/api/v1/bookings/[id]/rep-no-show/clear/route");
const { createApiKey } = await import("@/server/oauth/server");
const { handleBody } = await import("@/server/mcp/server");
const { loadActiveUser } = await import("@/server/auth/session");
const { TOOLS } = await import("@/server/mcp/tools");
const { REP_NO_SHOW_TOOLS } = await import("@/server/mcp/tools-rep-no-show");
const { openApiDocument } = await import("@/server/api/openapi");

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

async function repRow(w: RepWorld, mode: "record" | "notify" = "notify"): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, sf_task_id)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode}, ${mode === "notify" ? "00THp00000xYzAbMAK" : null})
    returning id
  `;
  return r.id;
}

async function post(bookingId: string, token: string, body: unknown) {
  const req = new Request(`http://localhost:3000/api/v1/bookings/${bookingId}/rep-no-show/clear`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await POST(req, { params: Promise.resolve({ id: bookingId }) } as never);
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function mcp(userId: string, name: string, args: Record<string, unknown>) {
  const caller = { user: (await loadActiveUser(sql, userId))!, via: "mcp" as const, tokenId: null, clientId: null };
  const out = (await handleBody(caller, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as unknown as {
    result: { structuredContent: Record<string, unknown>; isError: boolean };
  };
  return out.result;
}

describe("POST /api/v1/bookings/{id}/rep-no-show/clear", () => {
  it("clears with an admin key and answers with the booking's no-shows, without the Task Id", async () => {
    const w = await repWorld(sql);
    const id = await repRow(w);
    const { key } = await createApiKey(w.admin.id, "ops", { expiresInDays: 30 });
    const res = await post(w.bookingId, key, { reason: "Meeting took place" });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      data: {
        noShows: {
          merchant: null,
          rep: { id, user: { id: w.rep.id, name: "Rob Rep" }, mode: "notify", cleared: { by: { id: w.admin.id }, reason: "Meeting took place" } },
        },
      },
    });
    expect(JSON.stringify(res.json)).not.toMatch(/00T|sfTask|sf_task/);
    const [entry] = await sql`select action, via from app.audit_log`;
    expect(entry).toEqual({ action: "booking.rep_no_show_clear", via: "api" });
    expect(await sql`select payload->>'action' as action from app.jobs where kind = 'sf_rep_no_show_task'`).toEqual([{ action: "clear" }]);
  });

  it("answers 400, 404 and 409 not_recorded", async () => {
    const w = await repWorld(sql);
    const { key } = await createApiKey(w.admin.id, "ops", { expiresInDays: 30 });
    expect(await post(w.bookingId, key, { reason: "Meeting took place" })).toMatchObject({ status: 409, json: { error: { code: "not_recorded" } } });
    await repRow(w);
    expect(await post(w.bookingId, key, { reason: "ab" })).toMatchObject({ status: 400, json: { error: { code: "invalid_request", details: { fields: { reason: expect.any(String) } } } } });
    expect(await post(w.bookingId, key, {})).toMatchObject({ status: 400 });
    expect(await post(w.bookingId, key, { reason: "Meeting took place", force: true })).toMatchObject({ status: 400 });
    expect(await post("00000000-0000-4000-8000-000000000000", key, { reason: "Meeting took place" })).toMatchObject({ status: 404, json: { error: { code: "not_found" } } });
    expect(await post("nope", key, { reason: "Meeting took place" })).toMatchObject({ status: 404 });
    expect(await sql`select undone_at from app.booking_no_shows`).toEqual([{ undone_at: null }]);
  });

  it("refuses keys of non-admins", async () => {
    const w = await repWorld(sql);
    await repRow(w);
    for (const role of ["manager", "user"] as const) {
      const u = await makeUser(sql, { role });
      const { key } = await createApiKey(u.id, "ops", { expiresInDays: 30 });
      expect(await post(w.bookingId, key, { reason: "Meeting took place" }), role).toMatchObject({ status: 403, json: { error: { code: "admin_only" } } });
    }
    expect(await sql`select undone_at from app.booking_no_shows`).toEqual([{ undone_at: null }]);
  });
});

describe("MCP clear_rep_no_show", () => {
  it("is a destructive, open-world tool listed for MCP", () => {
    expect(REP_NO_SHOW_TOOLS.map((t) => t.name)).toEqual(["clear_rep_no_show"]);
    const [t] = REP_NO_SHOW_TOOLS;
    expect(TOOLS).toContain(t);
    expect(t.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, openWorldHint: true });
  });

  it("clears as the admin with via mcp, and reports not_recorded", async () => {
    const w = await repWorld(sql);
    const miss = await mcp(w.admin.id, "clear_rep_no_show", { bookingId: w.bookingId, reason: "Meeting took place" });
    expect(miss).toMatchObject({ isError: true, structuredContent: { code: "not_recorded" } });
    await repRow(w, "record");
    const out = await mcp(w.admin.id, "clear_rep_no_show", { bookingId: w.bookingId, reason: "Meeting took place" });
    expect(out.isError).toBe(false);
    expect(out.structuredContent).toMatchObject({ noShows: { rep: { mode: "record", cleared: { reason: "Meeting took place" } } } });
    const [entry] = await sql`select action, via from app.audit_log`;
    expect(entry).toEqual({ action: "rep_no_show.clear", via: "mcp" });
    expect(await mcp(w.admin.id, "clear_rep_no_show", { bookingId: w.bookingId, reason: "x" })).toMatchObject({ isError: true });
  });
});

describe("OpenAPI", () => {
  it("lists the clear path with its body", () => {
    const doc = openApiDocument() as unknown as { paths: Record<string, { post?: { requestBody?: unknown; parameters?: unknown[]; responses?: Record<string, unknown> } }> };
    const op = doc.paths["/bookings/{id}/rep-no-show/clear"]?.post;
    expect(op).toBeDefined();
    expect(JSON.stringify(op!.requestBody)).toContain("reason");
    expect(Object.keys(op!.responses ?? {})).toEqual(expect.arrayContaining(["200", "400", "403", "404", "409"]));
  });
});
