import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { createTimeOffApi, deleteTimeOffApi, listTimeOffApi } from "@/server/api/services/timeOff";
import { TIME_OFF_MAX_FUTURE } from "@/lib/time-off";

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

function nyDay(days: number): string {
  return DateTime.now().setZone(NY).plus({ days }).toISODate()!;
}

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

type AuditRow = { action: string; actor_user_id: string | null; entity_id: string | null; before: Record<string, unknown> | null; after: Record<string, unknown> | null; via: string };

async function timeOffAudit(): Promise<AuditRow[]> {
  return sql<AuditRow[]>`
    select action, actor_user_id, entity_id, before, after, via from app.audit_log
    where entity_type = 'time_off' order by created_at, action
  `;
}

/** Jobs and webhook deliveries: what would reach Salesforce, Slack, email, Outlook or webhooks. */
async function sideEffects(): Promise<{ jobs: number; deliveries: number }> {
  const [r] = await sql<{ jobs: number; deliveries: number }[]>`
    select (select count(*)::int from app.jobs) as jobs, (select count(*)::int from app.webhook_deliveries) as deliveries
  `;
  return r;
}

describe("createTimeOffApi", () => {
  it("adds a block in the person's zone, lists the bookings inside it and audits it without the note", async () => {
    const p = await people();
    const before = await sideEffects();
    const day = p.start.setZone(NY).toISODate()!;
    const res = await createTimeOffApi(await callerOf(p.admin.id), { userId: p.host.id, allDay: true, startDate: day, note: "Dentist" });

    expect(res.replayed).toBe(false);
    expect(res.block).toMatchObject({ userId: p.host.id, allDay: true, timezone: NY, note: "Dentist", createdBy: p.admin.id });
    expect(res.block.start).toBe(DateTime.fromISO(day, { zone: NY }).toUTC().toISO());
    expect(res.block.end).toBe(DateTime.fromISO(day, { zone: NY }).plus({ days: 1 }).toUTC().toISO());
    expect(res.overlappingBookings).toEqual([
      { bookingId: p.bookingId, start: p.start.toISO(), end: p.start.plus({ minutes: 30 }).toISO(), inviteeName: "Jordan Merchant" },
    ]);
    // Privacy: no invitee contact details, no Salesforce Ids.
    const text = JSON.stringify(res);
    expect(text).not.toContain("jordan@merchant.example");
    expect(text).not.toContain("+13055550100");
    expect(text).not.toMatch(/00Q|005[A-Za-z0-9]{12}/);

    const [row] = await sql<{ id: string; created_by: string; note: string }[]>`select id, created_by, note from app.time_off`;
    expect(row).toEqual({ id: res.block.id, created_by: p.admin.id, note: "Dentist" });
    const audit = await timeOffAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "time_off.create", actor_user_id: p.admin.id, entity_id: res.block.id, via: "api" });
    expect(Object.keys(audit[0].after!).sort()).toEqual(["all_day", "ends_at", "starts_at", "user_id"]);
    expect(JSON.stringify(audit[0])).not.toContain("Dentist");
    // Nothing reaches Salesforce, Slack, email, Outlook or webhooks.
    expect(await sideEffects()).toEqual(before);
  });

  it("reads a time window in the person's zone and records via mcp", async () => {
    const p = await people();
    const la = await makeHost(sql, { timezone: "America/Los_Angeles" });
    const day = nyDay(4);
    const res = await createTimeOffApi(await callerOf(p.admin.id, "mcp"), {
      userId: la.id,
      allDay: false,
      startDate: day,
      startTime: "09:00",
      endTime: "12:30",
    });
    expect(res.block.timezone).toBe("America/Los_Angeles");
    expect(res.block.start).toBe(DateTime.fromISO(`${day}T09:00`, { zone: "America/Los_Angeles" }).toUTC().toISO());
    expect(res.block.end).toBe(DateTime.fromISO(`${day}T12:30`, { zone: "America/Los_Angeles" }).toUTC().toISO());
    expect(res.overlappingBookings).toEqual([]);
    expect((await timeOffAudit()).map((a) => a.via)).toEqual(["mcp"]);
  });

  it("answers 400 with the fields for a bad body or bad dates", async () => {
    const p = await people();
    const caller = await callerOf(p.admin.id);
    const strict = await apiError(createTimeOffApi(caller, { userId: p.host.id, allDay: true, startDate: nyDay(3), startsAt: "x" }));
    expect(strict).toMatchObject({ status: 400, code: "invalid_request" });
    const order = await apiError(createTimeOffApi(caller, { userId: p.host.id, allDay: false, startDate: nyDay(3), startTime: "12:00", endTime: "09:00" }));
    expect(order).toMatchObject({ status: 400, code: "invalid_request", details: { fields: { endTime: expect.any(String) } } });
    const ended = await apiError(createTimeOffApi(caller, { userId: p.host.id, allDay: true, startDate: nyDay(-3) }));
    expect(ended).toMatchObject({ status: 400, code: "invalid_request", details: { fields: { endDate: expect.any(String) } } });
    const missingTimes = await apiError(createTimeOffApi(caller, { userId: p.host.id, allDay: false, startDate: nyDay(3) }));
    expect(Object.keys((missingTimes.details as { fields: Record<string, string> }).fields).sort()).toEqual(["endTime", "startTime"]);
    expect(await sql`select id from app.time_off`).toHaveLength(0);
  });

  it("answers 404 for a missing or inactive person and 409 time_off_limit at 100 upcoming blocks", async () => {
    const p = await people();
    const caller = await callerOf(p.admin.id);
    await sql`update app.users set is_active = false where id = ${p.agent.id}`;
    for (const userId of ["7c1f0d3e-5a55-4b8a-9a43-6f3f3f0b8d44", p.agent.id]) {
      const err = await apiError(createTimeOffApi(caller, { userId, allDay: true, startDate: nyDay(3) }));
      expect(err).toMatchObject({ status: 404, code: "not_found" });
    }
    await sql`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, created_by)
      select ${p.host.id}, now() + make_interval(days => 1, hours => g), now() + make_interval(days => 1, hours => g, mins => 30), false, ${NY}, ${p.admin.id}
      from generate_series(1, ${TIME_OFF_MAX_FUTURE}) g
    `;
    const limit = await apiError(createTimeOffApi(caller, { userId: p.host.id, allDay: true, startDate: nyDay(40) }));
    expect(limit).toMatchObject({ status: 409, code: "time_off_limit" });
    expect(await timeOffAudit()).toEqual([]);
  });

  it("refuses managers, agents, team admins, active hosts and an admin signed in as an agent", async () => {
    const p = await people();
    const callers = [await callerOf(p.manager.id), await callerOf(p.agent.id), await callerOf(p.teamAdmin.id), await callerOf(p.host.id), p.asAgent];
    for (const caller of callers) {
      // Their own time off too: the API is for admins (spec 1); people use the Availability page.
      for (const userId of [caller.user.id, p.host.id]) {
        const err = await apiError(createTimeOffApi(caller, { userId, allDay: true, startDate: nyDay(3) }));
        expect(err).toMatchObject({ status: 403, code: "forbidden" });
      }
    }
    expect(await sql`select id from app.time_off`).toHaveLength(0);
    expect(await timeOffAudit()).toEqual([]);
  });
});

describe("deleteTimeOffApi", () => {
  it("deletes any block, audits it without the note, and answers 404 once it is gone", async () => {
    const p = await people();
    const id = await block(p.host.id, p.host.id, 2, 3, "Private reason");
    const before = await sideEffects();
    const caller = await callerOf(p.admin.id, "mcp");
    await expect(deleteTimeOffApi(caller, id)).resolves.toBeUndefined();
    expect(await sql`select id from app.time_off`).toHaveLength(0);
    const audit = await timeOffAudit();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "time_off.delete", actor_user_id: p.admin.id, entity_id: id, via: "mcp" });
    expect(JSON.stringify(audit[0])).not.toContain("Private reason");
    expect(await sideEffects()).toEqual(before);

    for (const missing of [id, "not-a-uuid"]) {
      const err = await apiError(deleteTimeOffApi(caller, missing));
      expect(err).toMatchObject({ status: 404, code: "not_found" });
    }
  });

  it("refuses managers, agents, team admins, active hosts and an admin signed in as an agent", async () => {
    const p = await people();
    const ids = [await block(p.agent.id, p.agent.id, 2, 3), await block(p.host.id, p.admin.id, 2, 3)];
    const callers = [await callerOf(p.manager.id), await callerOf(p.agent.id), await callerOf(p.teamAdmin.id), await callerOf(p.host.id), p.asAgent];
    for (const caller of callers) {
      for (const id of ids) {
        const err = await apiError(deleteTimeOffApi(caller, id));
        expect(err).toMatchObject({ status: 403, code: "forbidden" });
      }
    }
    expect(await sql`select id from app.time_off`).toHaveLength(2);
  });
});
