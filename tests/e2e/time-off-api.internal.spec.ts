import { createHash, randomBytes } from "node:crypto";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, USER } from "./internal-helpers";

/**
 * Time off API (spec 5) against the running app: an admin's API key creates, replays, lists and
 * deletes a block through /api/v1/time-off, and an agent's key is refused. The spec adds its
 * own API keys and removes them, the block and the idempotency key afterwards.
 */
test.skip(!USER || !ADMIN || !DB_URL, "E2E_USER_TOKEN, E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

/** Mike Perticone (admin), Ana Lopez (team admin, America/New_York) and Carla Diaz (agent) in internal-seed.sql. */
const MIKE = "11111111-1111-4111-8111-111111111111";
const ANA = "22222222-2222-4222-8222-222222222222";
const CARLA = "44444444-4444-4444-8444-444444444444";

const newKey = () => `btc_pat_${randomBytes(32).toString("base64url")}`;
const adminKey = newKey();
const agentKey = newKey();
const idempotencyKey = `e2e-time-off-${Date.now()}`;

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

test.beforeAll(async () => {
  await db(async (sql) => {
    for (const [userId, key] of [
      [MIKE, adminKey],
      [CARLA, agentKey],
    ]) {
      const hash = createHash("sha256").update(key).digest("hex");
      await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, name, expires_at)
                values (${userId}, 'api_key', ${hash}, ${key.slice(0, 14)}, 'e2e time off', now() + interval '1 day')`;
    }
  });
});

test.afterAll(async () => {
  await db(async (sql) => {
    await sql`delete from app.api_tokens where name = 'e2e time off'`;
    await sql`delete from app.time_off where user_id = ${ANA} and note = 'e2e time off'`;
    // The key as the API stores it: scoped to Mike (apiIdempotencyKey).
    const scoped = `api_${createHash("sha256").update(`${MIKE}:${idempotencyKey}`).digest("hex")}`;
    await sql`delete from app.api_idempotency_keys where key = ${scoped}`;
  });
});

test("an admin key creates, replays, lists and deletes time off; an agent key is refused", async ({ request }) => {
  const auth = (key: string) => ({ authorization: `Bearer ${key}` });
  const startDate = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  const body = { userId: ANA, allDay: true, startDate, note: "e2e time off", idempotencyKey };

  const created = await request.post("/api/v1/time-off", { headers: auth(adminKey), data: body });
  expect(created.status()).toBe(201);
  const block = ((await created.json()) as { data: { block: { id: string; timezone: string; userId: string } } }).data.block;
  expect(block).toMatchObject({ userId: ANA, timezone: "America/New_York" });

  const replay = await request.post("/api/v1/time-off", { headers: auth(adminKey), data: body });
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toMatchObject({ data: { replayed: true, block: { id: block.id } } });

  const listed = await request.get(`/api/v1/time-off?userId=${ANA}&limit=5`, { headers: auth(adminKey) });
  expect(listed.status()).toBe(200);
  expect(await listed.json()).toMatchObject({ data: [{ id: block.id }], page: { limit: 5, offset: 0, hasMore: false } });

  const refused = await request.get("/api/v1/time-off", { headers: auth(agentKey) });
  expect(refused.status()).toBe(403);
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("admin_only");

  const deleted = await request.delete(`/api/v1/time-off/${block.id}`, { headers: auth(adminKey) });
  expect(deleted.status()).toBe(204);
  const gone = await request.delete(`/api/v1/time-off/${block.id}`, { headers: auth(adminKey) });
  expect(gone.status()).toBe(404);

  const used = await request.post("/api/v1/time-off", { headers: auth(adminKey), data: body });
  expect(used.status()).toBe(409);
  expect(((await used.json()) as { error: { code: string } }).error.code).toBe("idempotency_key_used");
});
