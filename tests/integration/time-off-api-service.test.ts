import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { listTimeOffApi } from "@/server/api/services/timeOff";

/**
 * The time off API service (spec 5) below the HTTP routes. The routes and MCP refuse every key
 * that is not an admin's (time-off-api-rest.test.ts, time-off-api-mcp.test.ts); here the service
 * itself applies each caller's role and row-level security, as Admin > Time off does.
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

const NY = "America/New_York";

async function sessionUser(userId: string): Promise<SessionUser> {
  const u = await loadActiveUser(sql, userId);
  if (!u) throw new Error(`no active user ${userId}`);
  return u;
}

async function callerOf(userId: string, via: "api" | "mcp" = "api"): Promise<Caller> {
  return { user: await sessionUser(userId), via, tokenId: null, clientId: null };
}

/**
 * One person per role of spec 1: an admin, a manager, an agent, a team admin, an active host of
 * a booking, and an admin signed in as the agent (the session user is the agent).
 */
async function people() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const agent = await makeUser(sql);
  const teamAdmin = await makeUser(sql);
  const team = await makeTeam(sql, [teamAdmin.id]);
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${teamAdmin.id})`;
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
    inviteePhone: "+13055550100",
  });
  const asAgent: Caller = {
    user: { ...(await sessionUser(agent.id)), impersonator: { id: admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + 3_600_000) } },
    via: "api",
    tokenId: null,
    clientId: null,
  };
  return { admin, manager, agent, teamAdmin, host, ev, bookingId, start, asAgent };
}

/** Inserts a block directly (time off rows are plain data for the list). */
async function block(userId: string, createdBy: string, startDays: number, endDays: number, note: string | null = "Family trip") {
  const [row] = await sql<{ id: string }[]>`
    insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, note, created_by)
    values (${userId}, now() + make_interval(days => ${startDays}), now() + make_interval(days => ${endDays}), true, ${NY}, ${note}, ${createdBy})
    returning id
  `;
  return row.id;
}

async function apiError(p: Promise<unknown>): Promise<ApiError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

describe("listTimeOffApi", () => {
  it("lists blocks that have not ended, soonest first, with notes, for an admin", async () => {
    const p = await people();
    const later = await block(p.host.id, p.admin.id, 5, 6);
    const sooner = await block(p.agent.id, p.agent.id, 2, 3, null);
    await block(p.host.id, p.admin.id, -3, -2);
    const res = await listTimeOffApi(await callerOf(p.admin.id), {});
    expect(res.page).toEqual({ limit: 50, offset: 0, hasMore: false });
    expect(res.data.map((b) => b.id)).toEqual([sooner, later]);
    expect(res.data[1]).toMatchObject({ userId: p.host.id, note: "Family trip", createdBy: p.admin.id, allDay: true, timezone: NY });
    expect(Object.keys(res.data[1]).sort()).toEqual(["allDay", "createdAt", "createdBy", "end", "id", "note", "start", "timezone", "userId", "userName"]);
  });

  it("pages with limit and offset and filters by person", async () => {
    const p = await people();
    const ids = [await block(p.host.id, p.admin.id, 2, 3), await block(p.host.id, p.admin.id, 4, 5), await block(p.host.id, p.admin.id, 6, 7)];
    await block(p.agent.id, p.admin.id, 1, 2);
    const caller = await callerOf(p.admin.id);
    const first = await listTimeOffApi(caller, { userId: p.host.id, limit: 2 });
    expect(first.data.map((b) => b.id)).toEqual(ids.slice(0, 2));
    expect(first.page).toEqual({ limit: 2, offset: 0, hasMore: true });
    const second = await listTimeOffApi(caller, { userId: p.host.id, limit: 2, offset: 2 });
    expect(second.data.map((b) => b.id)).toEqual(ids.slice(2));
    expect(second.page).toEqual({ limit: 2, offset: 2, hasMore: false });
  });

  it("gives managers every block without notes", async () => {
    const p = await people();
    await block(p.host.id, p.admin.id, 2, 3);
    await block(p.agent.id, p.agent.id, 4, 5);
    const res = await listTimeOffApi(await callerOf(p.manager.id, "mcp"), {});
    expect(res.data).toHaveLength(2);
    expect(res.data.map((b) => b.note)).toEqual([null, null]);
  });

  it("refuses agents, team admins, active hosts and an admin signed in as an agent", async () => {
    const p = await people();
    await block(p.agent.id, p.agent.id, 2, 3);
    for (const caller of [await callerOf(p.agent.id), await callerOf(p.teamAdmin.id), await callerOf(p.host.id), p.asAgent]) {
      const err = await apiError(listTimeOffApi(caller, {}));
      expect(err).toMatchObject({ status: 403, code: "forbidden" });
    }
  });

  it("answers 400 with the fields for a bad query", async () => {
    const p = await people();
    const err = await apiError(listTimeOffApi(await callerOf(p.admin.id), { limit: 500, userId: "nobody" }));
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_request");
    expect(Object.keys((err.details as { fields: Record<string, string> }).fields).sort()).toEqual(["limit", "userId"]);
  });
});
