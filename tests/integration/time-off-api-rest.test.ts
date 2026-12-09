import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { getAvailableSlots } from "@/server/booking/slots";
import { GET as timeOffGET, POST as timeOffPOST } from "@/app/api/v1/time-off/route";
import { DELETE as timeOffDELETE } from "@/app/api/v1/time-off/[id]/route";

/** REST /api/v1/time-off (spec 5) through the route handlers, with real API keys. */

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
const noParams = { params: Promise.resolve({}) } as never;
const idParams = (id: string) => ({ params: Promise.resolve({ id }) }) as never;

function req(path: string, init: RequestInit & { token?: string } = {}): Request {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request(`${BASE}${path}`, { ...init, headers });
}

const post = (token: string | undefined, body: unknown) =>
  timeOffPOST(req("/api/v1/time-off", { method: "POST", token, body: typeof body === "string" ? body : JSON.stringify(body) }), noParams);
const list = (token: string | undefined, query = "") => timeOffGET(req(`/api/v1/time-off${query}`, { token }), noParams);
const remove = (token: string | undefined, id: string) => timeOffDELETE(req(`/api/v1/time-off/${id}`, { method: "DELETE", token }), idParams(id));

async function keyFor(userId: string): Promise<string> {
  return (await createApiKey(userId, "automation", { expiresInDays: 30 })).key;
}

type Json = Record<string, unknown>;

async function setup() {
  const admin = await makeUser(sql, { role: "admin" });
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
  return { admin, adminKey: await keyFor(admin.id), host, ev, start, bookingId };
}

describe("REST /api/v1/time-off with an admin key", () => {
  it("creates (201), replays (200), lists with a page, deletes (204) and refuses a replay after the delete (409)", async () => {
    const s = await setup();
    const day = s.start.setZone(NY).toISODate()!;
    const body = { userId: s.host.id, allDay: true, startDate: day, note: "Training", idempotencyKey: "training-day-01" };

    const created = await post(s.adminKey, body);
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const createdBody = (await created.json()) as { data: { block: Json; overlappingBookings: Json[]; replayed: boolean } };
    expect(Object.keys(createdBody.data).sort()).toEqual(["block", "overlappingBookings", "replayed"]);
    expect(createdBody.data.replayed).toBe(false);
    expect(Object.keys(createdBody.data.block).sort()).toEqual(["allDay", "createdAt", "createdBy", "end", "id", "note", "start", "timezone", "userId", "userName"]);
    expect(createdBody.data.block).toMatchObject({ userId: s.host.id, timezone: NY, note: "Training", createdBy: s.admin.id });
    expect(createdBody.data.overlappingBookings).toEqual([
      { bookingId: s.bookingId, start: s.start.toISO(), end: s.start.plus({ minutes: 30 }).toISO(), inviteeName: "Jordan Merchant" },
    ]);
    const text = JSON.stringify(createdBody);
    expect(text).not.toContain("jordan@merchant.example");
    expect(text).not.toContain("+13055550100");

    const replay = await post(s.adminKey, body);
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { data: { block: Json; replayed: boolean } };
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.block).toEqual(createdBody.data.block);

    const listed = await list(s.adminKey, `?userId=${s.host.id}&limit=10`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ data: [createdBody.data.block], page: { limit: 10, offset: 0, hasMore: false } });

    const id = createdBody.data.block.id as string;
    const deleted = await remove(s.adminKey, id);
    expect(deleted.status).toBe(204);
    expect(await deleted.text()).toBe("");
    const again = await remove(s.adminKey, id);
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: Json }).error).toMatchObject({ code: "not_found" });

    const used = await post(s.adminKey, body);
    expect(used.status).toBe(409);
    expect(await used.json()).toEqual({
      error: { code: "idempotency_key_used", message: "This idempotency key was used for time off that has since been deleted." },
    });
    expect(await sql`select id from app.time_off`).toHaveLength(0);
    expect((await sql<{ action: string; via: string }[]>`select action, via from app.audit_log where entity_type = 'time_off' order by created_at`).map((r) => `${r.action}:${r.via}`)).toEqual([
      "time_off.create:api",
      "time_off.delete:api",
    ]);
  });

  it("answers with the error shapes of spec 5", async () => {
    const s = await setup();
    const day = DateTime.now().setZone(NY).plus({ days: 4 }).toISODate()!;
    const expectError = async (res: Response, status: number, code: string) => {
      expect(res.status, code).toBe(status);
      const b = (await res.json()) as { error: { code: string; message: string; details?: Json } };
      expect(b.error.code).toBe(code);
      expect(typeof b.error.message).toBe("string");
      return b.error;
    };

    const fields = await expectError(await post(s.adminKey, { userId: s.host.id, allDay: "yes", startDate: "tomorrow", extra: 1 }), 400, "invalid_request");
    expect(Object.keys((fields.details as { fields: Json }).fields).sort()).toEqual(["_", "allDay", "startDate"]);
    const order = await expectError(await post(s.adminKey, { userId: s.host.id, allDay: false, startDate: day, startTime: "12:00", endTime: "09:00" }), 400, "invalid_request");
    expect((order.details as { fields: Json }).fields).toHaveProperty("endTime");
    await expectError(await post(s.adminKey, "{not json"), 400, "invalid_json");
    await expectError(await post(s.adminKey, { userId: "7c1f0d3e-5a55-4b8a-9a43-6f3f3f0b8d44", allDay: true, startDate: day }), 404, "not_found");
    await expectError(await list(s.adminKey, "?limit=500"), 400, "invalid_request");
    await expectError(await list(s.adminKey, "?offset=-1"), 400, "invalid_request");
    await expectError(await remove(s.adminKey, "not-a-uuid"), 404, "not_found");

    const keyed = { userId: s.host.id, allDay: true, startDate: day, idempotencyKey: "same-key-0001" };
    expect((await post(s.adminKey, keyed)).status).toBe(201);
    await expectError(await post(s.adminKey, { ...keyed, endDate: day, note: "changed" }), 409, "idempotency_conflict");

    await sql`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, created_by)
      select ${s.host.id}, now() + make_interval(days => 10, hours => g), now() + make_interval(days => 10, hours => g, mins => 30), false, ${NY}, ${s.admin.id}
      from generate_series(1, 99) g
    `;
    await expectError(await post(s.adminKey, { userId: s.host.id, allDay: true, startDate: day }), 409, "time_off_limit");
  });

  it("removes the person's open times while the block exists and restores them when it is deleted", async () => {
    const s = await setup();
    const slot = DateTime.utc().plus({ days: 5 }).set({ hour: 15, minute: 0, second: 0, millisecond: 0 });
    const owner = { kind: "user" as const, slug: (await sql<{ slug: string }[]>`select slug from app.users where id = ${s.host.id}`)[0].slug };
    const starts = async () =>
      (await getAvailableSlots(owner, s.ev.slug, "en", { from: slot.startOf("day").toJSDate(), to: slot.startOf("day").plus({ days: 1 }).toJSDate() })).map((x) => x.start);
    expect(await starts()).toContain(slot.toISO());

    const res = await post(s.adminKey, { userId: s.host.id, allDay: true, startDate: slot.setZone(NY).toISODate() });
    expect(res.status).toBe(201);
    const id = ((await res.json()) as { data: { block: { id: string } } }).data.block.id;
    expect(await starts()).not.toContain(slot.toISO());

    expect((await remove(s.adminKey, id)).status).toBe(204);
    expect(await starts()).toContain(slot.toISO());
  });
});

describe("REST /api/v1/time-off with other keys", () => {
  it("refuses keys of agents, team admins, active hosts and managers with 403 admin_only and changes nothing", async () => {
    const s = await setup();
    const blockId = (await sql<{ id: string }[]>`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, created_by)
      values (${s.host.id}, now() + interval '2 days', now() + interval '3 days', true, ${NY}, ${s.host.id}) returning id
    `)[0].id;
    const agent = await makeUser(sql);
    const teamAdmin = await makeUser(sql);
    const team = await makeTeam(sql, [teamAdmin.id]);
    await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${teamAdmin.id})`;
    const manager = await makeUser(sql, { role: "manager" });
    const day = DateTime.now().setZone(NY).plus({ days: 4 }).toISODate()!;

    for (const [who, id] of [["agent", agent.id], ["team admin", teamAdmin.id], ["active host", s.host.id], ["manager", manager.id]] as const) {
      const key = await keyFor(id);
      for (const res of [await list(key), await post(key, { userId: id, allDay: true, startDate: day }), await remove(key, blockId)]) {
        expect(res.status, who).toBe(403);
        expect(((await res.json()) as { error: { code: string } }).error.code, who).toBe("admin_only");
      }
    }
    expect((await sql<{ id: string }[]>`select id from app.time_off`).map((r) => r.id)).toEqual([blockId]);
    expect(await sql`select 1 from app.audit_log where entity_type = 'time_off'`).toHaveLength(0);
  });

  it("answers 401 without a key", async () => {
    await setup();
    expect((await list(undefined)).status).toBe(401);
    expect((await post(undefined, {})).status).toBe(401);
    expect((await remove(undefined, "7c1f0d3e-5a55-4b8a-9a43-6f3f3f0b8d44")).status).toBe(401);
  });
});
