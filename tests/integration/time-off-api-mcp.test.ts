import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { loadActiveUser } from "@/server/auth/session";
import { handleBody } from "@/server/mcp/server";
import { POST as mcpPOST } from "@/app/api/mcp/route";

/**
 * The time off MCP tools (spec 5): end to end through POST /mcp with an admin's key, and below
 * the route (handleBody) for the roles the route refuses, as api-mcp.test.ts does.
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

const BASE = "http://localhost:3000";
const NY = "America/New_York";

type ToolResult = { isError: boolean; structuredContent: Record<string, unknown> };

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const headers = new Headers({ authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" });
  const res = await mcpPOST(new Request(`${BASE}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

async function call(token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const res = await rpc(token, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  return (res.body as { result: ToolResult }).result;
}

/** A tools/call as the user below the HTTP route (the route admits admins only). */
async function callAs(userId: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const caller = { user: (await loadActiveUser(sql, userId))!, via: "mcp" as const, tokenId: null, clientId: null };
  const res = (await handleBody(caller, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as unknown as { result: ToolResult };
  return res.result;
}

async function setup() {
  const admin = await makeUser(sql, { role: "admin" });
  const key = (await createApiKey(admin.id, "mcp", { expiresInDays: 30 })).key;
  const host = await makeHost(sql);
  const ev = await makeEvent(sql, { userId: host.id });
  const start = DateTime.utc().plus({ days: 3 }).set({ hour: 15, minute: 0, second: 0, millisecond: 0 });
  const bookingId = await makeBooking(sql, {
    eventTypeId: ev.id,
    hosts: [{ userId: host.id }],
    start: start.toJSDate(),
    end: start.plus({ minutes: 30 }).toJSDate(),
    inviteeName: "Jordan Merchant",
    inviteeEmail: "jordan@merchant.example",
  });
  return { admin, key, host, start, bookingId };
}

describe("time off MCP tools with an admin token", () => {
  it("lists the three tools with their annotations", async () => {
    const s = await setup();
    const tools = ((await rpc(s.key, "tools/list")).body as { result: { tools: { name: string; annotations: Record<string, unknown> }[] } }).result.tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    expect(byName.list_time_off).toMatchObject({ readOnlyHint: true });
    expect(byName.add_time_off).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(byName.remove_time_off).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("adds, replays, lists and removes time off, audited via mcp without the note", async () => {
    const s = await setup();
    const day = s.start.setZone(NY).toISODate()!;
    const args = { userId: s.host.id, allDay: true, startDate: day, note: "Conference", idempotencyKey: "conference-2026" };

    const added = await call(s.key, "add_time_off", args);
    expect(added.isError).toBe(false);
    expect(added.structuredContent).toMatchObject({ replayed: false, block: { userId: s.host.id, timezone: NY, note: "Conference" } });
    expect(added.structuredContent.overlappingBookings).toEqual([
      { bookingId: s.bookingId, start: s.start.toISO(), end: s.start.plus({ minutes: 30 }).toISO(), inviteeName: "Jordan Merchant" },
    ]);
    expect(JSON.stringify(added)).not.toContain("jordan@merchant.example");
    const blockId = (added.structuredContent.block as { id: string }).id;

    const replay = await call(s.key, "add_time_off", args);
    expect(replay.structuredContent).toMatchObject({ replayed: true, block: { id: blockId } });

    const listed = await call(s.key, "list_time_off", { userId: s.host.id });
    expect(listed.structuredContent).toMatchObject({ data: [{ id: blockId }], page: { limit: 50, offset: 0, hasMore: false } });

    const removed = await call(s.key, "remove_time_off", { timeOffId: blockId });
    expect(removed).toMatchObject({ isError: false, structuredContent: { removed: true } });
    const again = await call(s.key, "remove_time_off", { timeOffId: blockId });
    expect(again).toMatchObject({ isError: true, structuredContent: { code: "not_found" } });
    const used = await call(s.key, "add_time_off", args);
    expect(used).toMatchObject({ isError: true, structuredContent: { code: "idempotency_key_used" } });

    const audit = await sql<{ action: string; via: string; after: unknown; before: unknown }[]>`
      select action, via, after, before from app.audit_log where entity_type = 'time_off' order by created_at
    `;
    expect(audit.map((a) => `${a.action}:${a.via}`)).toEqual(["time_off.create:mcp", "time_off.delete:mcp"]);
    expect(JSON.stringify(audit)).not.toContain("Conference");
  });

  it("gives errors as tool results with their codes", async () => {
    const s = await setup();
    const day = DateTime.now().setZone(NY).plus({ days: 4 }).toISODate()!;
    const bad = await call(s.key, "add_time_off", { userId: s.host.id, allDay: true, startDate: "next week" });
    expect(bad).toMatchObject({ isError: true, structuredContent: { error: "Invalid arguments." } });
    const order = await call(s.key, "add_time_off", { userId: s.host.id, allDay: false, startDate: day, startTime: "12:00", endTime: "09:00" });
    expect(order).toMatchObject({ isError: true, structuredContent: { code: "invalid_request", details: { fields: { endTime: expect.any(String) } } } });
    await sql`update app.users set is_active = false where id = ${s.host.id}`;
    const gone = await call(s.key, "add_time_off", { userId: s.host.id, allDay: true, startDate: day });
    expect(gone).toMatchObject({ isError: true, structuredContent: { code: "not_found" } });
    expect(await sql`select id from app.time_off`).toHaveLength(0);
  });
});

describe("time off MCP tools for other roles", () => {
  it("refuses the tokens of agents and managers at the route", async () => {
    await setup();
    for (const role of ["user", "manager"] as const) {
      const u = await makeUser(sql, { role });
      const key = (await createApiKey(u.id, "mcp", { expiresInDays: 30 })).key;
      expect((await rpc(key, "tools/call", { name: "list_time_off", arguments: {} })).status, role).toBe(403);
    }
  });

  it("below the route, lets managers list without notes and refuses every other role's calls", async () => {
    const s = await setup();
    const blockId = (await sql<{ id: string }[]>`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, note, created_by)
      values (${s.host.id}, now() + interval '2 days', now() + interval '3 days', true, ${NY}, 'Private', ${s.host.id}) returning id
    `)[0].id;
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const teamAdmin = await makeUser(sql);
    const team = await makeTeam(sql, [teamAdmin.id]);
    await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${teamAdmin.id})`;
    const day = DateTime.now().setZone(NY).plus({ days: 4 }).toISODate()!;

    const managerList = await callAs(manager.id, "list_time_off", {});
    expect(managerList).toMatchObject({ isError: false, structuredContent: { data: [{ id: blockId, note: null }] } });
    for (const [who, id] of [["manager", manager.id], ["agent", agent.id], ["team admin", teamAdmin.id], ["active host", s.host.id]] as const) {
      const results = [
        await callAs(id, "add_time_off", { userId: id, allDay: true, startDate: day }),
        await callAs(id, "remove_time_off", { timeOffId: blockId }),
      ];
      if (who !== "manager") results.push(await callAs(id, "list_time_off", {}));
      for (const r of results) expect(r, who).toMatchObject({ isError: true, structuredContent: { error: "Your role does not allow this tool." } });
    }
    expect((await sql<{ id: string }[]>`select id from app.time_off`).map((r) => r.id)).toEqual([blockId]);
  });
});
