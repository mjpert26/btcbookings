import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { sanitizeText } from "@/server/errors/sanitize";

// The real session code runs against the test database; only the request is stood in.
const req = vi.hoisted(() => ({ token: undefined as string | undefined, headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => req.headers,
  cookies: async () => ({
    get: (name: string) => (req.token ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { setUserActive, ForbiddenError } = await import("@/server/auth/admin");
const { setUserActiveAction } = await import("@/app/(app)/admin/_actions/users");
const { createApiKeyAction } = await import("@/app/(app)/settings/_actions");
const { requireUser, requireCapability, requireAdmin } = await import("@/server/auth/session");
const { REQUEST_PATH_HEADER } = await import("@/server/auth/request-path");
const { createApiKey, resolveBearer, refreshTokens, exchangeAuthCode, API_KEY_MAX_DAYS, OAuthError } = await import("@/server/oauth/server");
const { PATCH: userPATCH } = await import("@/app/api/v1/users/[id]/route");
const { getGraphAccessToken } = await import("@/server/graph/tokens");
const { TokenError } = await import("@/server/auth/entra");
const { encryptSecret } = await import("@/server/crypto/aes");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
  req.headers = new Headers();
});

const IDLE = { status: "idle" } as never;

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

/** Signs the user in for the session code: a real session row and its cookie. */
async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

/** Gives the user one of every credential: a session, an API key, an OAuth token pair and an unused code. */
async function credentials(userId: string): Promise<{ apiKey: string }> {
  await sql`insert into app.sessions (id, user_id, expires_at) values (${`s-${userId}`}, ${userId}, now() + interval '1 day')`;
  const { key } = await createApiKey(userId, "n8n", { expiresInDays: 90 });
  // An expired key is left alone and not counted.
  await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, expires_at)
            values (${userId}, 'api_key', ${`old-${userId}`}, 'btc_pat_old', now() - interval '1 day')`;
  await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via)
            values ('claude', 'Claude', ${["https://claude.ai/api/mcp/auth_callback"]}, 'admin') on conflict (client_id) do nothing`;
  await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, family_id, expires_at) values
            (${userId}, 'oauth_access', ${`at-${userId}`}, 'btc_at_x', 'claude', gen_random_uuid(), now() + interval '1 hour'),
            (${userId}, 'oauth_refresh', ${`rt-${userId}`}, 'btc_rt_x', 'claude', gen_random_uuid(), now() + interval '30 days')`;
  await sql`insert into app.oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, expires_at)
            values (${`code-${userId}`}, 'claude', ${userId}, 'https://claude.ai/api/mcp/auth_callback', 'x', now() + interval '5 minutes')`;
  return { apiKey: key };
}

async function liveCredentials(userId: string) {
  const [r] = await sql<{ sessions: number; tokens: number; codes: number }[]>`
    select (select count(*)::int from app.sessions where user_id = ${userId}) as sessions,
           (select count(*)::int from app.api_tokens where user_id = ${userId} and revoked_at is null and (expires_at is null or expires_at > now())) as tokens,
           (select count(*)::int from app.oauth_codes where user_id = ${userId}) as codes`;
  return r;
}

/** An upcoming booking hosted by the user. */
async function hostBooking(userId: string, daysAhead: number, status = "confirmed"): Promise<void> {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name) values (${userId}, ${`e-${Math.random().toString(36).slice(2, 8)}`}, 'E') returning id`;
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
    values (${et.id}, ${status}, now() + make_interval(days => ${daysAhead}), now() + make_interval(days => ${daysAhead}, mins => 30),
            'I', 'i@example.com', 'UTC', 'teams', ${`h-${Math.random()}`})
    returning id`;
  await sql`insert into app.booking_hosts (booking_id, user_id, blocked_range)
            values (${b.id}, ${userId}, tstzrange(now() + make_interval(days => ${daysAhead}), now() + make_interval(days => ${daysAhead}, mins => 30)))`;
}

describe("deactivating a user", () => {
  it("ends sessions, API keys, OAuth tokens and codes in the same audited transaction", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const u = await makeUser(sql);
    const { apiKey } = await credentials(u.id);
    await hostBooking(u.id, 3);
    await hostBooking(u.id, 5);
    await hostBooking(u.id, -2); // past
    await hostBooking(u.id, 4, "cancelled");
    expect(await resolveBearer(apiKey)).not.toBeNull();

    const res = await setUserActive({ id: admin.id }, u.id, false);
    expect(res).toMatchObject({ changed: true, revoked: { sessions: 1, apiKeys: 1, oauthTokens: 2 }, upcomingBookings: 2 });
    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 0 });
    expect(await resolveBearer(apiKey)).toBeNull();
    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${u.id}`;
    expect(row.is_active).toBe(false);
    const audit = await sql<{ actor_user_id: string; before: unknown; after: unknown }[]>`
      select actor_user_id, before, after from app.audit_log where action = 'user.deactivate' and entity_id = ${u.id}`;
    expect(audit).toEqual([
      {
        actor_user_id: admin.id,
        before: { isActive: true },
        after: { isActive: false, sessionsEnded: 1, apiKeysRevoked: 1, oauthTokensRevoked: 2 },
      },
    ]);
    // The expired key was not touched.
    const [old] = await sql<{ revoked_at: Date | null }[]>`select revoked_at from app.api_tokens where token_hash = ${`old-${u.id}`}`;
    expect(old.revoked_at).toBeNull();

    // Repeating it changes nothing and writes no second entry.
    expect(await setUserActive({ id: admin.id }, u.id, false)).toMatchObject({ changed: false, revoked: null });
    expect(await sql`select 1 from app.audit_log where action = 'user.deactivate'`).toHaveLength(1);
  });

  it("is refused to managers and agents, who also cannot call the revoke functions", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const u = await makeUser(sql);
    await credentials(u.id);

    for (const actor of [manager, agent]) {
      await expect(setUserActive({ id: actor.id }, u.id, false)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(setUserActive({ id: actor.id }, admin.id, false)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(withUser(actor.id, (tx) => tx`select app.admin_revoke_user_access(${u.id}::uuid)`)).rejects.toMatchObject({ code: "42501" });
    }
    // The unchecked variant is for the service connection only.
    await expect(withUser(admin.id, (tx) => tx`select app.revoke_user_access(${u.id}::uuid)`)).rejects.toMatchObject({ code: "42501" });
    await expect(setUserActive({ id: admin.id }, admin.id, false)).rejects.toThrow(/cannot deactivate yourself/);

    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${u.id}`;
    expect(row.is_active).toBe(true);
    expect(await liveCredentials(u.id)).toEqual({ sessions: 1, tokens: 3, codes: 1 });
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);

    // The Admin > Users action sends a signed-in manager away before doing anything.
    await signIn(manager.id);
    await expect(setUserActiveAction(IDLE, form({ userId: u.id, active: "false" }))).rejects.toThrow("redirect:/dashboard?error=forbidden");
    const [still] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${u.id}`;
    expect(still.is_active).toBe(true);
  });

  it("can be reversed; revoked keys stay revoked", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const u = await makeUser(sql);
    const { apiKey } = await credentials(u.id);
    await setUserActive({ id: admin.id }, u.id, false);

    const res = await setUserActive({ id: admin.id }, u.id, true);
    expect(res).toMatchObject({ changed: true, revoked: null });
    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${u.id}`;
    expect(row.is_active).toBe(true);
    expect(await resolveBearer(apiKey)).toBeNull();
    const audit = await sql<{ action: string; after: unknown }[]>`
      select action, after from app.audit_log where entity_id = ${u.id} order by created_at, id`;
    expect(audit.map((a) => a.action)).toEqual(["user.deactivate", "user.reactivate"]);
    expect(audit[1].after).toEqual({ isActive: true });
  });

  it("reports revoked access and upcoming bookings through the Admin > Users action", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const u = await makeUser(sql, { name: "Departed Rep" });
    await credentials(u.id);
    await hostBooking(u.id, 2);
    await signIn(admin.id);
    req.headers = new Headers({ "x-forwarded-for": "203.0.113.9" });

    const off = await setUserActiveAction(IDLE, form({ userId: u.id, active: "false" }));
    expect(off).toMatchObject({
      status: "success",
      message: "Departed Rep is deactivated. Ended 1 session and revoked 1 API key and 2 app tokens. They still host 1 upcoming booking; reassign or cancel them.",
    });
    const [audit] = await sql<{ ip_hash: string | null }[]>`select ip_hash from app.audit_log where action = 'user.deactivate'`;
    expect(audit.ip_hash).toBeTruthy();

    const on = await setUserActiveAction(IDLE, form({ userId: u.id, active: "true" }));
    expect(on).toMatchObject({ status: "success", message: "Departed Rep is active again. They need to sign in again and create new API keys." });
    expect(await setUserActiveAction(IDLE, form({ userId: admin.id, active: "false" }))).toMatchObject({ status: "error", message: "You cannot deactivate yourself." });
    expect(await setUserActiveAction(IDLE, form({ userId: "nope", active: "false" }))).toMatchObject({ status: "error", message: "Invalid request." });
  });

  it("lets the remaining admin reactivate a deactivated admin from Admin > Users", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { default: UsersPage } = await import("@/app/(app)/admin/(admin-only)/users/page");
    const admin = await makeUser(sql, { role: "admin", name: "Admin Stays" });
    const other = await makeUser(sql, { role: "admin", name: "Admin Leaves" });
    await setUserActive({ id: admin.id }, other.id, false);
    await signIn(admin.id);

    const html = renderToStaticMarkup(await UsersPage({ searchParams: Promise.resolve({}) }));
    // Only the signed-in admin is the last active admin; the inactive admin can be reactivated.
    expect(html.match(/Last admin/g)).toHaveLength(1);
    expect(html).toContain("Reactivate<span class=\"sr-only\"> Admin Leaves</span>");
  });
});

describe("deactivating a user through PATCH /api/v1/users/{id} (updateUser, also behind the MCP update_user tool)", () => {
  /** PATCH /api/v1/users/{id} with an admin's API key. */
  async function patchUser(adminKey: string, userId: string, body: Record<string, unknown>) {
    const res = await userPATCH(
      new Request(`http://localhost:3000/api/v1/users/${userId}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: userId }) } as never,
    );
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  it("ends sessions, API keys, OAuth tokens and unused codes in the same audited transaction as Admin > Users", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key: adminKey } = await createApiKey(admin.id, "admin", { expiresInDays: 30 });
    const u = await makeUser(sql);
    const { apiKey } = await credentials(u.id);

    expect(await patchUser(adminKey, u.id, { isActive: false })).toMatchObject({ status: 200, body: { data: { id: u.id, isActive: false } } });
    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 0 });
    expect(await resolveBearer(apiKey)).toBeNull();
    const [old] = await sql<{ revoked_at: Date | null }[]>`select revoked_at from app.api_tokens where token_hash = ${`old-${u.id}`}`;
    expect(old.revoked_at).toBeNull();
    const audit = await sql<{ actor_user_id: string; via: string; before: unknown; after: unknown }[]>`
      select actor_user_id, via, before, after from app.audit_log where action = 'user.update' and entity_id = ${u.id}`;
    expect(audit).toEqual([
      {
        actor_user_id: admin.id,
        via: "api",
        before: { isActive: true },
        after: { isActive: false, sessionsEnded: 1, apiKeysRevoked: 1, oauthTokensRevoked: 2 },
      },
    ]);

    // Repeating it finds nothing left to end and writes no second entry.
    expect((await patchUser(adminKey, u.id, { isActive: false })).status).toBe(200);
    expect(await sql`select 1 from app.audit_log where action = 'user.update' and entity_id = ${u.id}`).toHaveLength(1);

    // Reactivating restores nothing.
    expect((await patchUser(adminKey, u.id, { isActive: true })).status).toBe(200);
    expect(await resolveBearer(apiKey)).toBeNull();
  });

  it("revokes nothing when the change is refused or is not a deactivation", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key: adminKey } = await createApiKey(admin.id, "admin", { expiresInDays: 30 });
    await sql`insert into app.sessions (id, user_id, expires_at) values (${`s-${admin.id}`}, ${admin.id}, now() + interval '1 day')`;

    // The last active admin cannot be demoted, or deactivate themselves; the transaction rolls back as a whole.
    expect(await patchUser(adminKey, admin.id, { role: "user" })).toMatchObject({ status: 409, body: { error: { code: "last_admin" } } });
    expect(await patchUser(adminKey, admin.id, { isActive: false })).toMatchObject({ status: 409, body: { error: { code: "self_deactivation" } } });
    expect(await liveCredentials(admin.id)).toEqual({ sessions: 1, tokens: 1, codes: 0 });
    expect(await resolveBearer(adminKey)).not.toBeNull();

    // Another admin exists, but an admin cannot deactivate themselves (as in Admin > Users).
    const other = await makeUser(sql, { role: "admin" });
    expect(await patchUser(adminKey, admin.id, { isActive: false })).toMatchObject({
      status: 409,
      body: { error: { code: "self_deactivation", message: "You cannot deactivate yourself." } },
    });
    expect(await liveCredentials(admin.id)).toEqual({ sessions: 1, tokens: 1, codes: 0 });
    expect((await patchUser(adminKey, other.id, { isActive: false })).status).toBe(200);

    const u = await makeUser(sql);
    await credentials(u.id);
    expect((await patchUser(adminKey, u.id, { name: "Renamed" })).status).toBe(200);
    expect(await liveCredentials(u.id)).toEqual({ sessions: 1, tokens: 3, codes: 1 });
    expect(await sql`select 1 from app.audit_log where action = 'user.update' and entity_id = ${u.id}`).toHaveLength(1);
  });
});

describe("deactivation racing a request that issues credentials", () => {
  /**
   * A Db for refreshTokens and exchangeAuthCode whose transaction pauses before it inserts the
   * new token pair until release() is called. `reached` resolves once it is paused there.
   */
  function pausedBeforeIssue() {
    let release!: () => void;
    let arrive!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (arrive = r));
    const db = {
      begin: (fn: (tx: unknown) => unknown) =>
        sql.begin((tx) => {
          const paused = (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (strings.join("").includes("insert into app.api_tokens")) {
              arrive();
              return gate.then(() => tx(strings, ...(values as never[])));
            }
            return tx(strings, ...(values as never[]));
          };
          return fn(paused);
        }),
    };
    return { db: db as never, release, reached };
  }

  async function oauthClient() {
    await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via)
              values ('claude', 'Claude', ${["https://claude.ai/api/mcp/auth_callback"]}, 'admin') on conflict (client_id) do nothing`;
  }

  /** Runs `issue` up to the insert of the new pair, deactivates the user meanwhile, then lets it finish. */
  async function race(issue: (db: never) => Promise<unknown>, admin: { id: string }, userId: string) {
    const paused = pausedBeforeIssue();
    const issued = issue(paused.db);
    await paused.reached;
    const deactivated = setUserActive(admin, userId, false);
    // Give the deactivation time to reach the lock it waits for.
    await new Promise((r) => setTimeout(r, 300));
    paused.release();
    return Promise.allSettled([issued, deactivated]);
  }

  it("an OAuth refresh in flight neither deadlocks the deactivation nor leaves a live token pair", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const u = await makeUser(sql);
    await oauthClient();
    await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, scopes, family_id, expires_at)
              values (${u.id}, 'oauth_refresh', ${sha256Hex("refresh-in-flight")}, 'btc_rt_x', 'claude', ${["scheduler"]}, gen_random_uuid(), now() + interval '30 days')`;

    const [refresh, deactivate] = await race((db) => refreshTokens({ refreshToken: "refresh-in-flight", clientId: "claude" }, db), admin, u.id);
    expect(deactivate.status, String((deactivate as PromiseRejectedResult).reason)).toBe("fulfilled");
    expect(refresh.status, String((refresh as PromiseRejectedResult).reason)).toBe("fulfilled");
    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${u.id}`;
    expect(row.is_active).toBe(false);
    // The pair issued just before the deactivation was revoked with everything else.
    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 0 });
  });

  it("an authorization code exchange in flight neither deadlocks the deactivation nor leaves a live token pair", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const u = await makeUser(sql);
    await oauthClient();
    const verifier = "v".repeat(43);
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    await sql`insert into app.oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at)
              values (${sha256Hex("code-in-flight")}, 'claude', ${u.id}, 'https://claude.ai/api/mcp/auth_callback', ${challenge}, 'scheduler',
                      null, now() + interval '5 minutes')`;

    const [exchange, deactivate] = await race(
      (db) => exchangeAuthCode({ code: "code-in-flight", clientId: "claude", redirectUri: null, codeVerifier: verifier }, db),
      admin,
      u.id,
    );
    expect(deactivate.status, String((deactivate as PromiseRejectedResult).reason)).toBe("fulfilled");
    expect(exchange.status, String((exchange as PromiseRejectedResult).reason)).toBe("fulfilled");
    // The redeemed code stays, marked used.
    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 1 });
  });

  it("a refresh that waited for the deactivation is refused", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const u = await makeUser(sql);
    await oauthClient();
    await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, scopes, family_id, expires_at)
              values (${u.id}, 'oauth_refresh', ${sha256Hex("refresh-late")}, 'btc_rt_x', 'claude', ${["scheduler"]}, gen_random_uuid(), now() + interval '30 days')`;
    await setUserActive(admin, u.id, false);
    await expect(refreshTokens({ refreshToken: "refresh-late", clientId: "claude" })).rejects.toBeInstanceOf(OAuthError);
    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 0 });
  });

  it("reactivation ends an API key or session created by a request already in flight during the deactivation", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key: adminKey } = await createApiKey(admin.id, "admin", { expiresInDays: 30 });
    for (const via of ["admin-users", "api"] as const) {
      const u = await makeUser(sql);
      await setUserActive(admin, u.id, false);
      // createApiKeyAction passed requireUser, and the Microsoft callback committed completeLogin,
      // before the deactivation; their inserts land after it.
      const { key } = await createApiKey(u.id, "late", { expiresInDays: 30 });
      await sql`insert into app.sessions (id, user_id, expires_at) values (${`late-${u.id}`}, ${u.id}, now() + interval '1 day')`;

      if (via === "admin-users") {
        expect(await setUserActive(admin, u.id, true)).toMatchObject({ changed: true });
      } else {
        const res = await userPATCH(
          new Request(`http://localhost:3000/api/v1/users/${u.id}`, {
            method: "PATCH",
            headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
            body: JSON.stringify({ isActive: true }),
          }),
          { params: Promise.resolve({ id: u.id }) } as never,
        );
        expect(res.status).toBe(200);
      }
      expect(await resolveBearer(key), via).toBeNull();
      expect(await liveCredentials(u.id), via).toEqual({ sessions: 0, tokens: 0, codes: 0 });
    }
  });
});

describe("Entra reports the account gone", () => {
  async function connected(userId: string) {
    await sql`delete from app.calendar_connections where user_id = ${userId}`;
    await sql`insert into app.calendar_connections (user_id, access_token_enc, refresh_token_enc, token_expires_at)
              values (${userId}, ${encryptSecret("a", userId)}, ${encryptSecret("r", userId)}, now() - interval '1 minute')`;
  }

  it("revokes sessions, API keys and OAuth tokens and records an error, but keeps the user active", async () => {
    const u = await makeUser(sql);
    await connected(u.id);
    const { apiKey } = await credentials(u.id);
    const [{ slug }] = await sql<{ slug: string }[]>`select slug from app.users where id = ${u.id}`;

    await expect(
      getGraphAccessToken(u.id, async () => {
        throw new TokenError("Token endpoint error invalid_grant: AADSTS50057: User account is disabled.", true, "invalid_grant");
      }),
    ).rejects.toThrow();

    expect(await liveCredentials(u.id)).toEqual({ sessions: 0, tokens: 0, codes: 0 });
    expect(await resolveBearer(apiKey)).toBeNull();
    const [row] = await sql<{ is_active: boolean; status: string }[]>`
      select u.is_active, cc.status from app.users u join app.calendar_connections cc on cc.user_id = u.id where u.id = ${u.id}`;
    expect(row).toEqual({ is_active: true, status: "broken" });
    const errors = await sql<{ error_name: string; source: string; message: string; context: Record<string, unknown> }[]>`
      select error_name, source, message, context from app.error_log`;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      error_name: "EntraAccountGone",
      source: "job",
      // The error log redacts long digit runs, which a uuid can contain.
      context: { userId: sanitizeText(u.id), entraError: "AADSTS50057", signedOut: 1, keysRevoked: 1, appGrantsRevoked: 2 },
    });
    expect(errors[0].message).toContain(`/${slug}`);
    expect(errors[0].message).toContain("Deactivate them in Admin > Users");
  });

  it("revokes nothing for other permanent refresh errors", async () => {
    const u = await makeUser(sql);
    await connected(u.id);
    await credentials(u.id);
    await expect(
      getGraphAccessToken(u.id, async () => {
        throw new TokenError("Token endpoint error invalid_grant: AADSTS70008: The refresh token has expired.", true, "invalid_grant");
      }),
    ).rejects.toThrow();
    expect(await liveCredentials(u.id)).toEqual({ sessions: 1, tokens: 3, codes: 1 });
    expect(await sql`select 1 from app.error_log`).toHaveLength(0);
  });
});

describe("sign-in keeps the requested page", () => {
  it("sends signed-out visitors to sign-in with the page as returnTo", async () => {
    req.headers = new Headers({ [REQUEST_PATH_HEADER]: "/bookings/5f0c3b8e-1d2a-4c6e-9b1f-0a2b3c4d5e6f?tab=past" });
    await expect(requireUser()).rejects.toThrow("redirect:/login?returnTo=%2Fbookings%2F5f0c3b8e-1d2a-4c6e-9b1f-0a2b3c4d5e6f%3Ftab%3Dpast");
    req.headers = new Headers({ [REQUEST_PATH_HEADER]: "/admin/users" });
    await expect(requireCapability("users.manage")).rejects.toThrow("redirect:/login?returnTo=%2Fadmin%2Fusers");
    await expect(requireAdmin()).rejects.toThrow("redirect:/login?returnTo=%2Fadmin%2Fusers");
  });

  it("drops unsafe or missing paths", async () => {
    for (const path of ["//evil.example/x", "https://evil.example/", "/\\evil.example", "/login?returnTo=%2Fdashboard"]) {
      req.headers = new Headers({ [REQUEST_PATH_HEADER]: path });
      await expect(requireUser()).rejects.toThrow(/^redirect:\/login$/);
    }
    req.headers = new Headers();
    await expect(requireUser()).rejects.toThrow(/^redirect:\/login$/);
  });

  it("returns the user when signed in, and inactive users count as signed out", async () => {
    const u = await makeUser(sql);
    await signIn(u.id);
    req.headers = new Headers({ [REQUEST_PATH_HEADER]: "/dashboard" });
    expect((await requireUser()).id).toBe(u.id);
    await sql`update app.users set is_active = false where id = ${u.id}`;
    await expect(requireUser()).rejects.toThrow("redirect:/login?returnTo=%2Fdashboard");
  });
});

describe("new API keys", () => {
  it("are refused by createApiKey() itself without an expiry within 365 days", async () => {
    const u = await makeUser(sql);
    for (const expiresInDays of [0, -1, 366, 1.5, Number.NaN, null, undefined]) {
      await expect(createApiKey(u.id, "bad", { expiresInDays } as never), String(expiresInDays)).rejects.toBeInstanceOf(OAuthError);
    }
    await expect(createApiKey(u.id, "bad", {} as never)).rejects.toThrow(`API keys must expire within ${API_KEY_MAX_DAYS} days.`);
    expect(await sql`select 1 from app.api_tokens where user_id = ${u.id}`).toHaveLength(0);

    await createApiKey(u.id, "max", { expiresInDays: API_KEY_MAX_DAYS });
    await createApiKey(u.id, "min", { expiresInDays: 1 });
    const keys = await sql<{ name: string; days: number }[]>`
      select name, round(extract(epoch from expires_at - now()) / 86400)::int as days from app.api_tokens where user_id = ${u.id} order by name`;
    expect(keys).toEqual([
      { name: "max", days: 365 },
      { name: "min", days: 1 },
    ]);
  });

  it("expire within a year; never-expiring keys can no longer be created", async () => {
    const u = await makeUser(sql, { role: "admin" });
    await signIn(u.id);
    const never = await createApiKeyAction({ status: "idle" }, form({ name: "forever", expires: "never" }));
    expect(never.status).toBe("error");
    expect(await sql`select 1 from app.api_tokens where user_id = ${u.id}`).toHaveLength(0);

    const year = await createApiKeyAction({ status: "idle" }, form({ name: "yearly", expires: "365" }));
    expect(year.status).toBe("success");
    const [k] = await sql<{ days: number }[]>`
      select round(extract(epoch from expires_at - now()) / 86400)::int as days from app.api_tokens where user_id = ${u.id}`;
    expect(k.days).toBe(365);
  });
});
