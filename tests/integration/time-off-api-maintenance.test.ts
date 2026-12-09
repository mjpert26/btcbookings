import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { loadActiveUser } from "@/server/auth/session";
import type { Caller } from "@/server/api/context";
import { apiIdempotencyKey } from "@/server/api/idempotency";
import { createTimeOffApi, deleteTimeOffApi } from "@/server/api/services/timeOff";
import { GET as maintenanceGET } from "@/app/api/cron/maintenance/route";

/** The maintenance cron purges idempotency keys older than 30 days (spec 5); the key can then be reused. */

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

const runMaintenance = () =>
  maintenanceGET(new Request("http://localhost:3000/api/cron/maintenance", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));

async function callerOf(userId: string): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via: "api", tokenId: null, clientId: null };
}

describe("maintenance: app.api_idempotency_keys", () => {
  it("deletes keys older than 30 days and keeps newer ones", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const hash = "c".repeat(64);
    const old = apiIdempotencyKey(admin.id, "old-key-0001");
    const recent = apiIdempotencyKey(admin.id, "recent-key-0001");
    await sql`
      insert into app.api_idempotency_keys (key, kind, request_hash, created_at) values
        (${old}, 'time_off.create', ${hash}, now() - interval '30 days 1 minute'),
        (${recent}, 'time_off.create', ${hash}, now() - interval '29 days 23 hours')
    `;
    expect((await runMaintenance()).status).toBe(200);
    expect((await sql<{ key: string }[]>`select key from app.api_idempotency_keys`).map((r) => r.key)).toEqual([recent]);
  });

  it("lets a key be reused once its row is purged", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const caller = await callerOf(admin.id);
    const body = {
      userId: host.id,
      allDay: true,
      startDate: DateTime.now().setZone("America/New_York").plus({ days: 3 }).toISODate()!,
      idempotencyKey: "weekly-sync-0001",
    };
    const first = await createTimeOffApi(caller, body);
    await deleteTimeOffApi(caller, first.block.id);
    await expect(createTimeOffApi(caller, body)).rejects.toMatchObject({ code: "idempotency_key_used" });

    await sql`update app.api_idempotency_keys set created_at = now() - interval '31 days'`;
    expect((await runMaintenance()).status).toBe(200);
    const again = await createTimeOffApi(caller, body);
    expect(again.replayed).toBe(false);
    expect(again.block.id).not.toBe(first.block.id);
  });
});
