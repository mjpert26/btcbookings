import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { ActionState } from "@/lib/form-state";

/**
 * Integrations are for admins only: Settings > Integrations, its actions and services, OAuth
 * consent, and every REST API and MCP request made with a token. The request is stood in as in
 * impersonation.test.ts: a cookie jar behind next/headers, and redirect() throws "redirect:<url>".
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (arg: string | { name: string }) => void jar.values.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { createApiKey, createAuthCode, registerClient, validateAuthorizeRequest } = await import("@/server/oauth/server");
const { POST: tokenPOST } = await import("@/app/api/oauth/token/route");
const { POST: mcpPOST } = await import("@/app/api/mcp/route");
const { GET: meGET } = await import("@/app/api/v1/me/route");
const { GET: bookingsGET } = await import("@/app/api/v1/bookings/route");
const { POST: usersPOST } = await import("@/app/api/v1/users/route");
const { createMyApiKey, revokeToken, disconnectApp, IntegrationError } = await import("@/server/integrations/admin");
const { getSessionUser, loadActiveUser } = await import("@/server/auth/session");
const { startImpersonation } = await import("@/server/auth/impersonation");
const { createApiKeyAction, revokeMyTokenAction, disconnectAppAction } = await import("@/app/(app)/settings/_actions");
const { decideAuthorization } = await import("@/app/oauth/authorize/actions");
const { default: IntegrationsPage } = await import("@/app/(app)/settings/integrations/page");

const BASE = "http://localhost:3000";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const SESSION = "btc_session";
const IDLE: ActionState = { status: "idle" };
const FORBIDDEN = "redirect:/dashboard?error=forbidden";
const ADMINS_ONLY = "Only admins can use API keys and connected apps.";
const NON_ADMINS = ["user", "manager"] as const;

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
  await sql`insert into app.oauth_redirect_allowlist (pattern) values (${CALLBACK})`;
});

const ctx = { params: Promise.resolve({}) } as never;

function req(path: string, init: RequestInit & { token?: string } = {}): Request {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request(`${BASE}${path}`, { ...init, headers });
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

/** Signs the user in: a session row and its cookie. */
async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set(SESSION, token);
}

function pkce() {
  const verifier = "v".repeat(20) + Math.random().toString(36).slice(2) + "x".repeat(20);
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Query string of a valid authorization request from a registered MCP client. */
async function authorizeQuery(challenge: string): Promise<{ query: string; clientId: string }> {
  const client = await registerClient({ client_name: "Claude", redirect_uris: [CALLBACK] });
  const query = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
    resource: `${BASE}/mcp`,
  }).toString();
  return { query, clientId: client.client_id };
}

/** An OAuth access token for the MCP server, issued to the user as the consent screen would. */
async function mcpAccessToken(userId: string): Promise<string> {
  const { verifier, challenge } = pkce();
  const { query, clientId } = await authorizeQuery(challenge);
  const code = await createAuthCode(await validateAuthorizeRequest(new URLSearchParams(query)), userId);
  const res = await tokenPOST(
    req("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: clientId, redirect_uri: CALLBACK, code_verifier: verifier }).toString(),
    }),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function rpc(token: string, method: string, params: Record<string, unknown> = {}) {
  const res = await mcpPOST(req("/mcp", { method: "POST", token, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

const createUserCall = (email: string) => ({ name: "create_user", arguments: { email, name: "New Rep" } });

async function usersNamed(email: string) {
  return sql`select 1 from app.users where email = ${email}`;
}

async function liveTokens(userId: string): Promise<number> {
  const [r] = await sql<{ n: number }[]>`select count(*)::int as n from app.api_tokens where user_id = ${userId} and revoked_at is null`;
  return r.n;
}

describe("REST API: a token works only while its user is an active admin", () => {
  it("refuses an agent's or a manager's API key with 403 admin_only and runs nothing", async () => {
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const { key } = await createApiKey(u.id, "n8n", { expiresInDays: 30 });

      const me = await meGET(req("/api/v1/me", { token: key }), ctx);
      expect(me.status, role).toBe(403);
      expect(await me.json()).toEqual({ error: { code: "admin_only", message: "The REST API and MCP server are available to admins only." } });
      expect((await bookingsGET(req("/api/v1/bookings", { token: key }), ctx)).status, role).toBe(403);

      const email = `${role}.made@bigthinkcapital.com`;
      const created = await usersPOST(req("/api/v1/users", { method: "POST", token: key, body: JSON.stringify({ email, name: "Made" }) }), ctx);
      expect(created.status, role).toBe(403);
      expect(((await created.json()) as { error: { code: string } }).error.code).toBe("admin_only");
      expect(await usersNamed(email)).toHaveLength(0);
    }
    // Refused requests are not recorded or audited, like requests without a valid token.
    expect(await sql`select 1 from app.api_request_log`).toHaveLength(0);
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("accepts an admin's API key", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(admin.id, "n8n", { expiresInDays: 30 });
    const me = await meGET(req("/api/v1/me", { token: key }), ctx);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { data: { role: string } }).data.role).toBe("admin");
    const created = await usersPOST(req("/api/v1/users", { method: "POST", token: key, body: JSON.stringify({ email: "made@bigthinkcapital.com", name: "Made" }) }), ctx);
    expect(created.status).toBe(201);
  });

  it("reads the role on every request: demoting an admin stops their key at once", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(admin.id, "n8n", { expiresInDays: 30 });
    expect((await meGET(req("/api/v1/me", { token: key }), ctx)).status).toBe(200);

    for (const role of NON_ADMINS) {
      await sql`update app.users set role = ${role} where id = ${admin.id}`;
      expect((await meGET(req("/api/v1/me", { token: key }), ctx)).status, role).toBe(403);
    }
    await sql`update app.users set role = 'admin' where id = ${admin.id}`;
    expect((await meGET(req("/api/v1/me", { token: key }), ctx)).status).toBe(200);
  });

  it("still answers 401 for a missing or unknown token", async () => {
    expect((await meGET(req("/api/v1/me"), ctx)).status).toBe(401);
    expect((await meGET(req("/api/v1/me", { token: `btc_pat_${"a".repeat(43)}` }), ctx)).status).toBe(401);
  });
});

describe("MCP server: a token works only while its user is an active admin", () => {
  it("refuses an agent's or a manager's OAuth access token and API key with 403 admin_only and runs nothing", async () => {
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const tokens = { oauth: await mcpAccessToken(u.id), apiKey: (await createApiKey(u.id, "mcp", { expiresInDays: 30 })).key };
      for (const [kind, token] of Object.entries(tokens)) {
        const ping = await rpc(token, "ping");
        expect(ping.status, `${role} ${kind}`).toBe(403);
        expect(ping.body).toEqual({ error: "admin_only", error_description: "The REST API and MCP server are available to admins only." });

        const email = `${role}.${kind}@bigthinkcapital.com`.toLowerCase();
        const call = await rpc(token, "tools/call", createUserCall(email));
        expect(call.status, `${role} ${kind}`).toBe(403);
        expect(await usersNamed(email)).toHaveLength(0);
      }
    }
    expect(await sql`select 1 from app.api_request_log`).toHaveLength(0);
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("accepts an admin's OAuth access token and API key", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    for (const token of [await mcpAccessToken(admin.id), (await createApiKey(admin.id, "mcp", { expiresInDays: 30 })).key]) {
      const who = await rpc(token, "tools/call", { name: "whoami", arguments: {} });
      expect(who.status).toBe(200);
      expect(who.body).toMatchObject({ result: { isError: false, structuredContent: { role: "admin" } } });
    }
  });

  it("reads the role on every request: demoting an admin stops their OAuth token at once", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await makeUser(sql, { role: "admin" });
    const token = await mcpAccessToken(admin.id);
    expect((await rpc(token, "ping")).status).toBe(200);
    await sql`update app.users set role = 'manager' where id = ${admin.id}`;
    expect((await rpc(token, "ping")).status).toBe(403);
    await sql`update app.users set role = 'admin' where id = ${admin.id}`;
    expect((await rpc(token, "ping")).status).toBe(200);
  });

  it("still answers 401 for a token issued for another resource, whatever the role", async () => {
    const agent = await makeUser(sql);
    const token = await mcpAccessToken(agent.id);
    await sql`update app.api_tokens set resource = 'https://elsewhere.example/mcp' where kind = 'oauth_access'`;
    expect((await rpc(token, "ping")).status).toBe(401);
  });
});

describe("Last use of a token", () => {
  async function lastUsed(tokenId: string): Promise<Date | null> {
    const [row] = await sql<{ last_used_at: Date | null }[]>`select last_used_at from app.api_tokens where id = ${tokenId}`;
    return row.last_used_at;
  }
  async function oauthTokenId(userId: string): Promise<string> {
    const [row] = await sql<{ id: string }[]>`select id from app.api_tokens where user_id = ${userId} and kind = 'oauth_access'`;
    return row.id;
  }

  it("is not recorded for a refused request, so a non-admin's key does not look recently used", async () => {
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const key = await createApiKey(u.id, "n8n", { expiresInDays: 30 });
      const oauth = await mcpAccessToken(u.id);
      expect((await meGET(req("/api/v1/me", { token: key.key }), ctx)).status, role).toBe(403);
      expect((await rpc(key.key, "ping")).status, role).toBe(403);
      expect((await rpc(oauth, "ping")).status, role).toBe(403);
      expect(await lastUsed(key.id), role).toBeNull();
      expect(await lastUsed(await oauthTokenId(u.id)), role).toBeNull();
    }
  });

  it("is not recorded when an admin's token is refused by the endpoint", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const oauth = await mcpAccessToken(admin.id);
    // The REST API takes API keys only.
    expect((await meGET(req("/api/v1/me", { token: oauth }), ctx)).status).toBe(401);
    expect(await lastUsed(await oauthTokenId(admin.id))).toBeNull();
  });

  it("is recorded for an admitted request", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const key = await createApiKey(admin.id, "n8n", { expiresInDays: 30 });
    expect((await meGET(req("/api/v1/me", { token: key.key }), ctx)).status).toBe(200);
    expect(await lastUsed(key.id)).toBeInstanceOf(Date);

    const oauth = await mcpAccessToken(admin.id);
    expect((await rpc(oauth, "ping")).status).toBe(200);
    expect(await lastUsed(await oauthTokenId(admin.id))).toBeInstanceOf(Date);
  });

  it("is recorded again once a demoted user is an admin again", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await makeUser(sql, { role: "admin" });
    const key = await createApiKey(admin.id, "n8n", { expiresInDays: 30 });
    await sql`update app.users set role = 'user' where id = ${admin.id}`;
    expect((await meGET(req("/api/v1/me", { token: key.key }), ctx)).status).toBe(403);
    expect(await lastUsed(key.id)).toBeNull();
    await sql`update app.users set role = 'admin' where id = ${admin.id}`;
    expect((await meGET(req("/api/v1/me", { token: key.key }), ctx)).status).toBe(200);
    expect(await lastUsed(key.id)).toBeInstanceOf(Date);
  });
});

describe("Settings > Integrations services refuse non-admins", () => {
  it("createMyApiKey: no key and no audit entry", async () => {
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const user = (await loadActiveUser(sql, u.id))!;
      await expect(createMyApiKey(user, "Mine", 30), role).rejects.toThrow(ADMINS_ONLY);
      await expect(createMyApiKey(user, "Mine", 30), role).rejects.toBeInstanceOf(IntegrationError);
      expect(await liveTokens(u.id)).toBe(0);
    }
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("checks the role in the database, not only on the user passed in", async () => {
    const u = await makeUser(sql);
    const user = { ...(await loadActiveUser(sql, u.id))!, role: "admin" as const };
    await expect(createMyApiKey(user, "Mine", 30)).rejects.toThrow(ADMINS_ONLY);
    expect(await liveTokens(u.id)).toBe(0);
  });

  it("revokeToken: not even the user's own key", async () => {
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const own = await createApiKey(u.id, "old", { expiresInDays: 30 });
      await expect(revokeToken((await loadActiveUser(sql, u.id))!, own.id), role).rejects.toThrow(ADMINS_ONLY);
      expect(await liveTokens(u.id)).toBe(1);
    }
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("disconnectApp: the app's tokens stay", async () => {
    await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via) values ('claude', 'Claude', ${[CALLBACK]}, 'admin')`;
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, family_id, expires_at)
                values (${u.id}, 'oauth_refresh', ${`rt-${u.id}`}, 'btc_rt_x', 'claude', gen_random_uuid(), now() + interval '30 days')`;
      await expect(disconnectApp((await loadActiveUser(sql, u.id))!, "claude"), role).rejects.toThrow(ADMINS_ONLY);
      expect(await liveTokens(u.id)).toBe(1);
    }
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("admins still create and revoke keys and disconnect apps", async () => {
    const a = await makeUser(sql, { role: "admin" });
    const admin = (await loadActiveUser(sql, a.id))!;
    const { key } = await createMyApiKey(admin, "n8n", 30);
    expect(key).toMatch(/^btc_pat_/);
    const [row] = await sql<{ id: string }[]>`select id from app.api_tokens where user_id = ${a.id}`;
    expect(await revokeToken(admin, row.id)).toBe(true);

    await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via) values ('claude', 'Claude', ${[CALLBACK]}, 'admin')`;
    await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, family_id, expires_at)
              values (${a.id}, 'oauth_refresh', ${`rt-${a.id}`}, 'btc_rt_x', 'claude', gen_random_uuid(), now() + interval '30 days')`;
    expect(await disconnectApp(admin, "claude")).toBe(1);
    expect(await liveTokens(a.id)).toBe(0);
    expect((await sql<{ action: string }[]>`select action from app.audit_log order by created_at, id`).map((r) => r.action)).toEqual([
      "api_key.create",
      "api_token.revoke",
      "oauth.disconnect",
    ]);
  });
});

describe("Settings > Integrations page and actions", () => {
  it("send agents and managers to /dashboard?error=forbidden", async () => {
    const { default: Layout } = await import("@/app/(app)/settings/integrations/layout");
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      const own = await createApiKey(u.id, "old", { expiresInDays: 30 });
      await signIn(u.id);
      await expect(IntegrationsPage(), role).rejects.toThrow(FORBIDDEN);
      await expect(Layout({ children: null }), role).rejects.toThrow(FORBIDDEN);
      await expect(createApiKeyAction({ status: "idle" }, form({ name: "Mine", expires: "30" })), role).rejects.toThrow(FORBIDDEN);
      await expect(revokeMyTokenAction(IDLE, form({ tokenId: own.id })), role).rejects.toThrow(FORBIDDEN);
      await expect(disconnectAppAction(IDLE, form({ clientId: "claude" })), role).rejects.toThrow(FORBIDDEN);
      expect(await liveTokens(u.id)).toBe(1);
    }
  });

  it("follow the effective user while an admin is signed in as an agent", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    expect((await startImpersonation((await getSessionUser())!, agent.id)).ok).toBe(true);
    await expect(IntegrationsPage()).rejects.toThrow(FORBIDDEN);
    const { default: Layout } = await import("@/app/(app)/settings/integrations/layout");
    await expect(Layout({ children: null })).rejects.toThrow(FORBIDDEN);
  });

  it("render for an admin, who creates a key through the action", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    const { default: Layout } = await import("@/app/(app)/settings/integrations/layout");
    expect(await Layout({ children: null })).toBeTruthy();
    expect(await IntegrationsPage()).toBeTruthy();
    const res = await createApiKeyAction({ status: "idle" }, form({ name: "n8n", expires: "90" }));
    expect(res).toMatchObject({ status: "success" });
    expect(await liveTokens(admin.id)).toBe(1);
  });
});

describe("OAuth consent", () => {
  it("refuses a non-admin: no authorization code and no audit entry", async () => {
    const { challenge } = pkce();
    const { query } = await authorizeQuery(challenge);
    for (const role of NON_ADMINS) {
      const u = await makeUser(sql, { role });
      await signIn(u.id);
      for (const decision of ["allow", "deny"] as const) {
        expect(await decideAuthorization(query, decision), `${role} ${decision}`).toEqual({ error: "Only admins can connect apps to BTC Scheduler." });
      }
    }
    expect(await sql`select 1 from app.oauth_codes`).toHaveLength(0);
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("lets an admin approve", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    const { challenge } = pkce();
    const { query } = await authorizeQuery(challenge);
    const res = await decideAuthorization(query, "allow");
    expect("redirectTo" in res && new URL(res.redirectTo).searchParams.get("code")).toBeTruthy();
    expect(await sql`select 1 from app.oauth_codes where user_id = ${admin.id}`).toHaveLength(1);
  });
});
