import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/**
 * GET /api/auth/state: who the app shows this browser, for SignedInAsWatcher. The real
 * session and impersonation code runs against the test database; only the request's cookies
 * and headers are stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>(), set: [] as string[], deleted: [] as string[] }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => {
      jar.values.set(name, value);
      jar.set.push(name);
    },
    delete: (arg: string | { name: string }) => {
      const name = typeof arg === "string" ? arg : arg.name;
      jar.values.delete(name);
      jar.deleted.push(name);
    },
  }),
}));

const { GET, dynamic } = await import("@/app/api/auth/state/route");
const { startImpersonation } = await import("@/server/auth/impersonation");
const { getSessionUser } = await import("@/server/auth/session");

/** Development cookie name (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
  jar.set.length = 0;
  jar.deleted.length = 0;
});

async function signIn(userId: string, expiresIn = "1 day"): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + ${expiresIn}::interval)`;
  jar.values.set(SESSION, token);
  return token;
}

/** Calls the route and returns the status, the Cache-Control header and the parsed body. */
async function state() {
  const res = await GET();
  return { status: res.status, cacheControl: res.headers.get("cache-control"), body: (await res.json()) as unknown };
}

describe("GET /api/auth/state", () => {
  it("is rendered per request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("returns only the signed-in user's state, uncached", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    expect(await state()).toEqual({ status: 200, cacheControl: "no-store", body: { state: `${admin.id}|admin|` } });
  });

  it("returns the person and the end of the Sign in as while an admin is signed in as them", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    const started = await startImpersonation((await getSessionUser())!, agent.id);
    if (!started.ok) throw new Error(started.reason);
    const res = await state();
    expect(res).toEqual({ status: 200, cacheControl: "no-store", body: { state: `${agent.id}|user|${started.expiresAt.toISOString()}` } });
    // Nothing else about either user: no names, emails or the admin's id. The role is the
    // person's own, which the page already shows.
    const text = JSON.stringify(res.body);
    expect(Object.keys(res.body as object)).toEqual(["state"]);
    expect(text).not.toContain(admin.id);
    expect(text).not.toContain(admin.email);
    expect(text).not.toContain(agent.email);
  });

  it("returns null without a session, with an unknown or expired one, and for a deactivated user", async () => {
    expect(await state()).toEqual({ status: 200, cacheControl: "no-store", body: { state: null } });

    jar.values.set(SESSION, "no-such-session");
    expect((await state()).body).toEqual({ state: null });

    const agent = await makeUser(sql);
    await signIn(agent.id, "-1 minute");
    expect((await state()).body).toEqual({ state: null });

    const inactive = await makeUser(sql);
    await sql`update app.users set is_active = false where id = ${inactive.id}`;
    await signIn(inactive.id);
    expect((await state()).body).toEqual({ state: null });
  });

  it("never sets or deletes cookies", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    await state();
    jar.values.clear();
    await state();
    expect(jar.set).toEqual([]);
    expect(jar.deleted).toEqual([]);
  });
});
