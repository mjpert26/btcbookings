import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { loadActiveUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { apiIdempotencyKey, requestHash } from "@/server/api/idempotency";
import { createTimeOffApi, deleteTimeOffApi } from "@/server/api/services/timeOff";
import { TIME_OFF_MAX_FUTURE } from "@/lib/time-off";

/**
 * Idempotency of POST /time-off and add_time_off (spec 5): keys scoped to the caller in
 * app.api_idempotency_keys, which keeps a row after its block is deleted, so a replay never
 * recreates a deleted block.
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
const KEY = "vacation-request-0001";

function nyDay(days: number): string {
  return DateTime.now().setZone(NY).plus({ days }).toISODate()!;
}

async function callerOf(userId: string, via: "api" | "mcp" = "api"): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via, tokenId: null, clientId: null };
}

async function apiError(p: Promise<unknown>): Promise<ApiError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ApiError);
  return err as ApiError;
}

async function counts() {
  const [r] = await sql<{ blocks: number; keys: number; audits: number }[]>`
    select (select count(*)::int from app.time_off) as blocks,
           (select count(*)::int from app.api_idempotency_keys) as keys,
           (select count(*)::int from app.audit_log where entity_type = 'time_off') as audits
  `;
  return r;
}

async function setup() {
  const admin = await makeUser(sql, { role: "admin" });
  const host = await makeUser(sql);
  const body = { userId: host.id, allDay: true, startDate: nyDay(5), endDate: nyDay(6), note: "Vacation", idempotencyKey: KEY };
  return { admin, host, body };
}

describe("time off idempotency", () => {
  it("replays the same body as the same block with replayed: true, one block and one audit entry", async () => {
    const { admin, host, body } = await setup();
    const caller = await callerOf(admin.id);
    const first = await createTimeOffApi(caller, body);
    expect(first.replayed).toBe(false);
    // Same body with the keys in another order; and once through MCP by the same admin.
    const again = await createTimeOffApi(caller, { idempotencyKey: KEY, note: "Vacation", endDate: body.endDate, startDate: body.startDate, allDay: true, userId: host.id });
    const viaMcp = await createTimeOffApi(await callerOf(admin.id, "mcp"), body);
    for (const r of [again, viaMcp]) {
      expect(r.replayed).toBe(true);
      expect(r.block).toEqual(first.block);
      expect(r.overlappingBookings).toEqual(first.overlappingBookings);
    }
    expect(await counts()).toEqual({ blocks: 1, keys: 1, audits: 1 });

    const { idempotencyKey: _k, ...hashed } = body;
    void _k;
    const [row] = await sql<{ key: string; kind: string; request_hash: string; resource_id: string }[]>`
      select key, kind, request_hash, resource_id from app.api_idempotency_keys
    `;
    expect(row).toEqual({ key: apiIdempotencyKey(admin.id, KEY), kind: "time_off.create", request_hash: requestHash(hashed), resource_id: first.block.id });
  });

  it("answers 409 idempotency_conflict for the same key with a different body", async () => {
    const { admin, body } = await setup();
    const caller = await callerOf(admin.id);
    await createTimeOffApi(caller, body);
    const err = await apiError(createTimeOffApi(caller, { ...body, note: "Something else" }));
    expect(err).toMatchObject({ status: 409, code: "idempotency_conflict" });
    expect(await counts()).toEqual({ blocks: 1, keys: 1, audits: 1 });
  });

  it("answers 409 idempotency_key_used for a replay after the block was deleted, and never recreates it", async () => {
    const { admin, body } = await setup();
    const caller = await callerOf(admin.id);
    const first = await createTimeOffApi(caller, body);
    await deleteTimeOffApi(caller, first.block.id);
    const err = await apiError(createTimeOffApi(caller, body));
    expect(err).toMatchObject({ status: 409, code: "idempotency_key_used" });
    expect(await counts()).toEqual({ blocks: 0, keys: 1, audits: 2 });
    // A different body with that key is still a conflict.
    expect(await apiError(createTimeOffApi(caller, { ...body, note: "x" }))).toMatchObject({ code: "idempotency_conflict" });
  });

  it("keeps two callers' keys apart", async () => {
    const { admin, body } = await setup();
    const other = await makeUser(sql, { role: "admin" });
    const a = await createTimeOffApi(await callerOf(admin.id), body);
    const b = await createTimeOffApi(await callerOf(other.id), body);
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
    expect(b.block.id).not.toBe(a.block.id);
    expect(await counts()).toEqual({ blocks: 2, keys: 2, audits: 2 });
  });

  it("creates one block for concurrent requests with one key", async () => {
    const { admin, body } = await setup();
    const caller = await callerOf(admin.id);
    const results = await Promise.all([1, 2, 3, 4].map(() => createTimeOffApi(caller, body)));
    expect(results.filter((r) => !r.replayed)).toHaveLength(1);
    expect(new Set(results.map((r) => r.block.id)).size).toBe(1);
    expect(await counts()).toEqual({ blocks: 1, keys: 1, audits: 1 });
  });

  it("stores no key for a refused request, so the corrected request can use it", async () => {
    const { admin, host, body } = await setup();
    const caller = await callerOf(admin.id);
    expect(await apiError(createTimeOffApi(caller, { ...body, endDate: nyDay(2) }))).toMatchObject({ status: 400 });
    await sql`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, created_by)
      select ${host.id}, now() + make_interval(days => 1, hours => g), now() + make_interval(days => 1, hours => g, mins => 30), false, ${NY}, ${admin.id}
      from generate_series(1, ${TIME_OFF_MAX_FUTURE}) g
    `;
    expect(await apiError(createTimeOffApi(caller, body))).toMatchObject({ status: 409, code: "time_off_limit" });
    expect((await counts()).keys).toBe(0);
    await sql`delete from app.time_off where user_id = ${host.id}`;
    const ok = await createTimeOffApi(caller, body);
    expect(ok.replayed).toBe(false);
    expect((await counts()).keys).toBe(1);
  });

  it("writes the key under the admin's row-level security; managers cannot read it", async () => {
    const { admin, body } = await setup();
    const manager = await makeUser(sql, { role: "manager" });
    await createTimeOffApi(await callerOf(admin.id), body);
    expect(await withUser(admin.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(1);
    expect(await withUser(manager.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(0);
  });
});
