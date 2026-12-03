import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { decryptSecret } from "@/server/crypto/aes";
import { sha256Hex } from "@/server/crypto/random";
import { resetEnvCache } from "@/server/env";
import type { TokenSet } from "@/server/auth/entra";

/**
 * Entra sign-in route handlers (/api/auth/login and /api/auth/callback) against the test
 * database. Microsoft is replaced at the module boundary: the token exchange and the ID token
 * signature check are mocked, while the real claim checks (nonce, tenant, guest), the
 * domain check in completeLogin, the state table, the browser binding cookie and session
 * creation run as in production.
 */

// Cookie jar and request headers behind next/headers.
const jar = vi.hoisted(() => ({ values: new Map<string, string>(), deleted: [] as string[], set: [] as { name: string; options: Record<string, unknown> }[] }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.7" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.values.set(name, value);
      jar.set.push({ name, options });
    },
    delete: (arg: string | { name: string }) => {
      const name = typeof arg === "string" ? arg : arg.name;
      jar.values.delete(name);
      jar.deleted.push(name);
    },
  }),
}));

// Microsoft: the token endpoint and the JWKS signature check. Fake ID tokens carry their
// payload as base64url JSON; the real claimsFromPayload checks it.
const entra = vi.hoisted(() => ({
  exchanges: [] as { code: string; verifier: string }[],
  idToken: null as string | null,
  overrides: {} as Partial<TokenSet>,
  exchangeError: null as Error | null,
}));
vi.mock("@/server/auth/entra", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/auth/entra")>();
  return {
    ...real,
    exchangeCode: async (code: string, verifier: string): Promise<TokenSet> => {
      entra.exchanges.push({ code, verifier });
      if (entra.exchangeError) throw entra.exchangeError;
      return {
        accessToken: "graph-access-token",
        refreshToken: "graph-refresh-token",
        idToken: entra.idToken,
        expiresAt: new Date(Date.now() + 3600_000),
        scopes: ["Calendars.ReadWrite", "offline_access"],
        ...entra.overrides,
      };
    },
    verifyIdToken: async (idToken: string, expectedNonce: string) => {
      const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
      return real.claimsFromPayload(payload, expectedNonce);
    },
  };
});
vi.mock("@/server/graph/profile", () => ({ fetchGraphProfile: async () => ({ timezone: "America/Chicago" }) }));

const { GET: loginGET } = await import("@/app/api/auth/login/route");
const { GET: callbackGET } = await import("@/app/api/auth/callback/route");

const APP = "http://localhost:3000";
const TENANT = process.env.ENTRA_TENANT_ID!;
const CLIENT = process.env.ENTRA_CLIENT_ID!;
const BINDING_COOKIE = "btc_oauth";
const SESSION_COOKIE = "btc_session";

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
  jar.deleted.length = 0;
  jar.set.length = 0;
  entra.exchanges.length = 0;
  entra.idToken = null;
  entra.overrides = {};
  entra.exchangeError = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
});

type Started = { state: string; nonce: string; challenge: string; binding: string; authorize: URL; response: Response };

/** Runs /api/auth/login and returns what the browser would carry to Microsoft and back. */
async function startLogin(query = ""): Promise<Started> {
  const response = await loginGET(new Request(`${APP}/api/auth/login${query}`));
  expect(response.status).toBe(307);
  const authorize = new URL(response.headers.get("location")!);
  const cookie = (response as unknown as { cookies: { get(n: string): { value: string } | undefined } }).cookies.get(BINDING_COOKIE);
  expect(cookie).toBeTruthy();
  return {
    state: authorize.searchParams.get("state")!,
    nonce: authorize.searchParams.get("nonce")!,
    challenge: authorize.searchParams.get("code_challenge")!,
    binding: cookie!.value,
    authorize,
    response,
  };
}

function idToken(claims: Record<string, unknown>): string {
  return `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
}

function claims(started: Pick<Started, "nonce">, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tid: TENANT,
    oid: "11111111-2222-4333-8444-555555555555",
    nonce: started.nonce,
    email: "Rep.One@BigThinkCapital.com",
    preferred_username: "rep.one@bigthinkcapital.com",
    name: "Rep One",
    ...over,
  };
}

/** Runs /api/auth/callback as the browser returning from Microsoft. */
async function callback(query: Record<string, string>, binding: string | null): Promise<string> {
  if (binding !== null) jar.values.set(BINDING_COOKIE, binding);
  const res = await callbackGET(new Request(`${APP}/api/auth/callback?${new URLSearchParams(query)}`));
  expect(res.status).toBe(307);
  return res.headers.get("location")!;
}

/** Completes a sign-in started by startLogin, with an ID token for these claims. */
async function finish(started: Started, over: Record<string, unknown> = {}, binding: string | null = started.binding): Promise<string> {
  entra.idToken = idToken(claims(started, over));
  return callback({ code: "auth-code-1", state: started.state }, binding);
}

const loginError = (code: string) => `${APP}/login?error=${code}`;

async function counts() {
  const [row] = await sql<{ users: number; sessions: number; states: number }[]>`
    select (select count(*)::int from app.users) as users,
           (select count(*)::int from app.sessions) as sessions,
           (select count(*)::int from app.oauth_states) as states
  `;
  return row;
}

describe("GET /api/auth/login", () => {
  it("redirects to the tenant's authorize endpoint with state, nonce and an S256 PKCE challenge", async () => {
    const s = await startLogin("?returnTo=%2Fevent-types%3Ftab%3Dteam");
    expect(`${s.authorize.origin}${s.authorize.pathname}`).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/authorize`);
    const p = Object.fromEntries(s.authorize.searchParams);
    expect(p).toMatchObject({
      client_id: CLIENT,
      response_type: "code",
      redirect_uri: `${APP}/api/auth/callback`,
      response_mode: "query",
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    expect(p.scope.split(" ")).toEqual(expect.arrayContaining(["openid", "email", "offline_access", "Calendars.ReadWrite"]));
    for (const v of [s.state, s.nonce, s.challenge, s.binding]) expect(v).toMatch(/^[A-Za-z0-9_-]{32,}$/);
    expect(new Set([s.state, s.nonce, s.binding]).size).toBe(3);

    // Only hashes of the state and the binding are stored; the verifier is encrypted.
    const rows = await sql<{ state: string; code_verifier_enc: string; nonce: string; return_to: string; purpose: string; browser_binding: string; ttl: number }[]>`
      select state, code_verifier_enc, nonce, return_to, purpose, browser_binding,
             extract(epoch from expires_at - now())::int as ttl
      from app.oauth_states
    `;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row).toMatchObject({ state: sha256Hex(s.state), nonce: s.nonce, return_to: "/event-types?tab=team", purpose: "login", browser_binding: sha256Hex(s.binding) });
    expect(row.ttl).toBeGreaterThan(590);
    expect(row.ttl).toBeLessThanOrEqual(600);
    expect(row.code_verifier_enc).not.toContain(s.challenge);
    const verifier = decryptSecret(row.code_verifier_enc, "oauth_state");
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(s.challenge);

    // The binding cookie is HttpOnly, SameSite=Lax and lives as long as the state.
    const setCookie = s.response.headers.get("set-cookie")!;
    expect(setCookie).toContain(`${BINDING_COOKIE}=${s.binding}`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(setCookie).toMatch(/Max-Age=600/i);
    expect(setCookie).toMatch(/Path=\//i);
  });

  it("asks for consent on ?reconnect=1", async () => {
    const s = await startLogin("?reconnect=1");
    expect(s.authorize.searchParams.get("prompt")).toBe("consent");
    const [row] = await sql`select purpose, return_to from app.oauth_states`;
    expect(row).toEqual({ purpose: "reconnect", return_to: "/dashboard" });
  });

  it("stores only same-origin relative return paths", async () => {
    for (const unsafe of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "/\t/evil.example", "javascript:alert(1)", "dashboard"]) {
      await truncateAll(sql);
      await startLogin(`?returnTo=${encodeURIComponent(unsafe)}`);
      const [row] = await sql<{ return_to: string }[]>`select return_to from app.oauth_states`;
      expect(row.return_to, JSON.stringify(unsafe)).toBe("/dashboard");
    }
  });

  it("removes sign-in states abandoned for more than an hour", async () => {
    await startLogin();
    await sql`update app.oauth_states set expires_at = now() - interval '2 hours'`;
    await startLogin();
    expect((await counts()).states).toBe(1);
  });

  it("shows a configuration error instead of failing when the environment is incomplete", async () => {
    vi.stubEnv("ENTRA_CLIENT_ID", "not-a-uuid");
    resetEnvCache();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await loginGET(new Request(`${APP}/api/auth/login`));
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(`${APP}/login?error=server_config`);
    expect(JSON.stringify(spy.mock.calls)).not.toContain("not-a-uuid");
    spy.mockRestore();
  });
});

describe("GET /api/auth/callback", () => {
  it("signs in: PKCE verifier sent, state consumed, binding cleared, session created, returnTo honoured", async () => {
    const s = await startLogin("?returnTo=%2Fadmin%2Fusers");
    const location = await finish(s);
    expect(location).toBe(`${APP}/admin/users`);

    expect(entra.exchanges).toHaveLength(1);
    expect(entra.exchanges[0].code).toBe("auth-code-1");
    expect(createHash("sha256").update(entra.exchanges[0].verifier).digest("base64url")).toBe(s.challenge);

    const [user] = await sql<{ id: string; email: string; entra_oid: string; timezone: string; name: string }[]>`
      select id, email::text as email, entra_oid, timezone, name from app.users
    `;
    expect(user).toMatchObject({ email: "rep.one@bigthinkcapital.com", entra_oid: "11111111-2222-4333-8444-555555555555", timezone: "America/Chicago", name: "Rep One" });
    const [conn] = await sql<{ status: string; refresh_token_enc: string }[]>`select status, refresh_token_enc from app.calendar_connections where user_id = ${user.id}`;
    expect(conn.status).toBe("healthy");
    expect(decryptSecret(conn.refresh_token_enc, user.id)).toBe("graph-refresh-token");

    // The session cookie holds the token; the database stores only its hash.
    const token = jar.values.get(SESSION_COOKIE)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(jar.set.find((c) => c.name === SESSION_COOKIE)!.options).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/" });
    const sessions = await sql<{ id: string; user_id: string; user_agent: string }[]>`select id, user_id, user_agent from app.sessions`;
    expect(sessions).toEqual([{ id: sha256Hex(token), user_id: user.id, user_agent: "vitest-browser" }]);

    expect(jar.deleted).toContain(BINDING_COOKIE);
    expect(jar.values.has(BINDING_COOKIE)).toBe(false);
    expect((await counts()).states).toBe(0);
  });

  it("defaults to the dashboard and refuses a replayed callback", async () => {
    const s = await startLogin();
    expect(await finish(s)).toBe(`${APP}/dashboard`);
    expect(await callback({ code: "auth-code-1", state: s.state }, s.binding)).toBe(loginError("state_expired"));
    expect(entra.exchanges).toHaveLength(1);
    expect((await counts()).sessions).toBe(1);
  });

  it("rejects a callback without this browser's binding cookie and leaves the state usable", async () => {
    const s = await startLogin();
    const other = await startLogin();
    // No cookie (a captured callback URL opened in another browser), or another sign-in's cookie.
    expect(await finish(s, {}, null)).toBe(loginError("state_expired"));
    expect(await finish(s, {}, other.binding)).toBe(loginError("state_expired"));
    expect(await finish(s, {}, "x".repeat(32))).toBe(loginError("state_expired"));
    expect(entra.exchanges).toHaveLength(0);
    expect((await counts()).sessions).toBe(0);
    // The real browser can still finish.
    expect(await finish(s)).toBe(`${APP}/dashboard`);
  });

  it("rejects unknown and expired states", async () => {
    const s = await startLogin();
    expect(await callback({ code: "c", state: "unknown-state-value" }, s.binding)).toBe(loginError("state_expired"));
    await sql`update app.oauth_states set expires_at = now() - interval '1 second'`;
    expect(await finish(s)).toBe(loginError("state_expired"));
    expect(entra.exchanges).toHaveLength(0);
  });

  it("maps Microsoft errors and incomplete callbacks", async () => {
    expect(await callback({ error: "access_denied", error_description: "user cancelled" }, null)).toBe(loginError("access_denied"));
    expect(await callback({ error: "server_error" }, null)).toBe(loginError("entra_error"));
    expect(await callback({ state: "s" }, null)).toBe(loginError("invalid_request"));
    expect(await callback({ code: "c" }, null)).toBe(loginError("invalid_request"));
  });

  it("rejects an ID token with another nonce, another tenant or a guest account", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const cases: Record<string, unknown>[] = [
      { nonce: "a-different-nonce" },
      { tid: "99999999-0000-4000-8000-000000000009" },
      { idp: "https://sts.windows.net/99999999-0000-4000-8000-000000000009/" },
      { acct: 1 },
      { oid: "" },
    ];
    for (const over of cases) {
      const s = await startLogin();
      expect(await finish(s, over), JSON.stringify(over)).toBe(loginError("signin_failed"));
    }
    spy.mockRestore();
    expect(await counts()).toMatchObject({ users: 0, sessions: 0 });
    expect(jar.values.has(SESSION_COOKIE)).toBe(false);
  });

  it("rejects accounts outside the allowed email domains", async () => {
    for (const email of ["rep@gmail.com", "rep@bigthinkcapital.com.evil.example", "rep@sub.bigthinkcapital.com"]) {
      const s = await startLogin();
      expect(await finish(s, { email, preferred_username: email }), email).toBe(loginError("not_allowed"));
    }
    expect(await counts()).toMatchObject({ users: 0, sessions: 0 });

    // A second allowed domain is accepted when configured.
    vi.stubEnv("ALLOWED_EMAIL_DOMAINS", "bigthinkcapital.com, btc-partners.example");
    resetEnvCache();
    const s = await startLogin();
    expect(await finish(s, { email: "rep@btc-partners.example" })).toBe(`${APP}/dashboard`);
  });

  it("requires an ID token and a refresh token", async () => {
    const s1 = await startLogin();
    expect(await callback({ code: "c", state: s1.state }, s1.binding)).toBe(loginError("no_id_token"));

    const s2 = await startLogin();
    entra.overrides = { refreshToken: null };
    expect(await finish(s2)).toBe(loginError("not_allowed"));
    expect(await counts()).toMatchObject({ users: 0, sessions: 0 });
  });

  it("reports a failed token exchange without creating a session", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await startLogin();
    entra.exchangeError = new Error("Token endpoint error invalid_grant: AADSTS70008");
    expect(await finish(s)).toBe(loginError("signin_failed"));
    // Logged without tokens or the authorization code.
    expect(JSON.stringify(spy.mock.calls)).not.toContain("auth-code-1");
    spy.mockRestore();
    expect(await counts()).toMatchObject({ users: 0, sessions: 0, states: 0 });
  });

  it("refuses deactivated accounts and accounts linked to another Microsoft account", async () => {
    const inactive = await makeUser(sql, { email: "gone@bigthinkcapital.com" });
    await sql`update app.users set is_active = false where id = ${inactive.id}`;
    const s1 = await startLogin();
    expect(await finish(s1, { email: "gone@bigthinkcapital.com" })).toBe(loginError("not_allowed"));

    const linked = await makeUser(sql, { email: "taken@bigthinkcapital.com" });
    await sql`update app.users set entra_oid = 'aaaaaaaa-0000-4000-8000-000000000001' where id = ${linked.id}`;
    const s2 = await startLogin();
    expect(await finish(s2, { email: "taken@bigthinkcapital.com" })).toBe(loginError("not_allowed"));
    expect((await counts()).sessions).toBe(0);
  });

  it("holds a sign-in that matches an imported account by name only", async () => {
    const [imported] = await sql<{ id: string }[]>`
      insert into app.users (email, name, slug, import_source)
      values ('rep.one.import@bigthinkcapital.com', 'Rep One', 'rep-one-import', 'calendly') returning id
    `;
    const s = await startLogin();
    expect(await finish(s)).toBe(loginError("link_pending"));
    const requests = await sql`select user_id, email from app.account_link_requests`;
    expect(requests).toEqual([{ user_id: imported.id, email: "rep.one@bigthinkcapital.com" }]);
    expect((await counts()).sessions).toBe(0);
  });
});
