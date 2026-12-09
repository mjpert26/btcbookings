import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { createApiKey, createAuthCode, registerClient, validateAuthorizeRequest, OAuthError } from "@/server/oauth/server";
import { POST as tokenPOST } from "@/app/api/oauth/token/route";
import { POST as registerPOST } from "@/app/api/oauth/register/route";
import { POST as revokePOST } from "@/app/api/oauth/revoke/route";
import { POST as mcpPOST } from "@/app/api/mcp/route";
import { GET as meGET } from "@/app/api/v1/me/route";
import { POST as bookingsPOST } from "@/app/api/v1/bookings/route";
import { GET as eventTypesGET, POST as eventTypesPOST } from "@/app/api/v1/event-types/route";
import { GET as eventTypeGET, PATCH as eventTypePATCH } from "@/app/api/v1/event-types/[id]/route";
import { POST as questionsPOST } from "@/app/api/v1/event-types/[id]/questions/route";
import { DELETE as questionDELETE } from "@/app/api/v1/event-types/[id]/questions/[key]/route";
import { POST as usersPOST } from "@/app/api/v1/users/route";
import { GET as openapiGET } from "@/app/api/v1/openapi.json/route";
import { GET as auditGET } from "@/app/api/v1/audit/route";
import { applySfSettingsBulk, saveSfSettings, type SfSettingsInput } from "@/server/salesforce/admin";
import { GET as protectedResourceGET } from "@/app/.well-known/oauth-protected-resource/[[...path]]/route";
import { GET as asMetadataGET } from "@/app/.well-known/oauth-authorization-server/route";
import { isAllowedRedirect, matchesPattern } from "@/lib/oauth-redirects";
import { rpcMethodsOf } from "@/server/api/request-log";
import { withUser } from "@/server/db/client";
import { loadActiveUser } from "@/server/auth/session";
import { handleBody } from "@/server/mcp/server";
import { listBookings } from "@/server/api/services/bookings";
import { createUser } from "@/server/api/services/directory";
import type { Caller } from "@/server/api/context";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  // truncateAll empties every app table, including the seeded callback allowlist.
  await sql`insert into app.oauth_redirect_allowlist (pattern) values ('https://claude.ai/api/mcp/auth_callback'), ('http://localhost:*/callback')`;
});

const BASE = "http://localhost:3000";
const ctx = <T extends Record<string, string>>(params: T) => ({ params: Promise.resolve(params) }) as never;

function req(path: string, init: RequestInit & { token?: string } = {}): Request {
  const headers = new Headers(init.headers);
  if (init.token) headers.set("authorization", `Bearer ${init.token}`);
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json");
  return new Request(`${BASE}${path}`, { ...init, headers });
}

function pkce() {
  const verifier = "v".repeat(20) + Math.random().toString(36).slice(2) + "x".repeat(20);
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function oauthTokens(userId: string) {
  const client = await registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
  const { verifier, challenge } = pkce();
  const params = new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: "https://claude.ai/api/mcp/auth_callback",
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "s1",
    resource: `${BASE}/mcp`,
  });
  const authReq = await validateAuthorizeRequest(params);
  const code = await createAuthCode(authReq, userId);
  const res = await tokenPOST(
    req("/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: verifier }).toString(),
    }),
  );
  expect(res.status).toBe(200);
  const body = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
  return { ...body, clientId: client.client_id, verifier, code };
}

async function rpc(token: string | undefined, method: string, params: Record<string, unknown> = {}, id: number | "notification" = 1) {
  const res = await mcpPOST(req("/mcp", { method: "POST", token, body: JSON.stringify({ jsonrpc: "2.0", ...(id === "notification" ? {} : { id }), method, params }) }));
  return { status: res.status, headers: res.headers, body: res.status === 202 ? null : ((await res.json()) as Record<string, unknown>) };
}

/** The caller a token of this user would give, for the layer below the HTTP routes. */
async function callerOf(userId: string, via: "api" | "mcp"): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via, tokenId: null, clientId: null };
}

/**
 * Runs a JSON-RPC message as the user through the MCP handler. Only admins get past the HTTP
 * route (integrations-admin-only.test.ts); below it, the tools still apply each caller's role
 * and row-level security, which these tests check for agents.
 */
async function rpcAs(userId: string, method: string, params: Record<string, unknown> = {}) {
  return { body: (await handleBody(await callerOf(userId, "mcp"), { jsonrpc: "2.0", id: 1, method, params })) as unknown as Record<string, unknown> };
}

describe("callback URL rules", () => {
  it("matches exact URLs and loopback port wildcards only", () => {
    expect(matchesPattern("http://localhost:53211/callback", "http://localhost:*/callback")).toBe(true);
    expect(matchesPattern("http://localhost/callback", "http://localhost:*/callback")).toBe(false);
    expect(matchesPattern("http://localhost:1/other", "http://localhost:*/callback")).toBe(false);
    expect(isAllowedRedirect("https://claude.ai/api/mcp/auth_callback", ["https://claude.ai/api/mcp/auth_callback"])).toBe(true);
    expect(isAllowedRedirect("https://evil.example/cb", ["https://claude.ai/api/mcp/auth_callback"])).toBe(false);
    expect(isAllowedRedirect("http://evil.example/cb", ["http://evil.example/cb"])).toBe(false);
  });
});

describe("OAuth authorization server", () => {
  it("publishes metadata for the MCP resource and the authorization server", async () => {
    const pr = (await (await protectedResourceGET(req("/.well-known/oauth-protected-resource"))).json()) as Record<string, unknown>;
    expect(pr).toMatchObject({ resource: `${BASE}/mcp`, authorization_servers: [BASE] });
    const as = (await (await asMetadataGET()).json()) as Record<string, unknown>;
    expect(as).toMatchObject({ issuer: BASE, code_challenge_methods_supported: ["S256"], registration_endpoint: `${BASE}/api/oauth/register` });
  });

  it("registers clients only with allowlisted callback URLs", async () => {
    const bad = await registerPOST(req("/api/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "X", redirect_uris: ["https://evil.example/cb"] }) }));
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_redirect_uri");
    const good = await registerPOST(req("/api/oauth/register", { method: "POST", body: JSON.stringify({ client_name: "Claude Code", redirect_uris: ["http://localhost:4567/callback"] }) }));
    expect(good.status).toBe(201);
    expect(((await good.json()) as { client_id: string }).client_id).toMatch(/^btc_/);
  });

  it("issues tokens for a valid code once, enforces PKCE, rotates refresh tokens and detects reuse", async () => {
    const user = await makeUser(sql);
    const t = await oauthTokens(user.id);
    expect(t.access_token).toMatch(/^btc_at_/);
    expect(t.expires_in).toBe(3600);

    // The code is single use.
    const again = await tokenPOST(
      req("/api/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code: t.code, client_id: t.clientId, code_verifier: t.verifier }).toString(),
      }),
    );
    expect(again.status).toBe(400);

    const refresh = async (rt: string) =>
      tokenPOST(
        req("/api/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: t.clientId }).toString(),
        }),
      );
    const r1 = await refresh(t.refresh_token);
    expect(r1.status).toBe(200);
    const next = (await r1.json()) as { access_token: string; refresh_token: string };
    // Presenting the rotated token again revokes the family, including the newest tokens.
    expect((await refresh(t.refresh_token)).status).toBe(400);
    expect((await rpc(next.access_token, "ping")).status).toBe(401);
    expect((await refresh(next.refresh_token)).status).toBe(400);
  });

  it("rejects an authorization request with a wrong PKCE verifier or an unregistered callback", async () => {
    const user = await makeUser(sql);
    const client = await registerClient({ client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] });
    await expect(
      validateAuthorizeRequest(new URLSearchParams({ client_id: client.client_id, redirect_uri: "https://claude.ai/other", response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" })),
    ).rejects.toBeInstanceOf(OAuthError);
    const { challenge } = pkce();
    const authReq = await validateAuthorizeRequest(
      new URLSearchParams({ client_id: client.client_id, response_type: "code", code_challenge: challenge, code_challenge_method: "S256" }),
    );
    const code = await createAuthCode(authReq, user.id);
    const res = await tokenPOST(
      req("/api/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: client.client_id, code_verifier: "w".repeat(50) }).toString(),
      }),
    );
    expect(res.status).toBe(400);
  });

  it("revokes tokens", async () => {
    const user = await makeUser(sql, { role: "admin" });
    const t = await oauthTokens(user.id);
    expect((await rpc(t.access_token, "ping")).status).toBe(200);
    await revokePOST(req("/api/oauth/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `token=${t.refresh_token}` }));
    expect((await rpc(t.access_token, "ping")).status).toBe(401);
  });
});

describe("MCP server", () => {
  it("asks for authorization with resource metadata", async () => {
    const r = await rpc(undefined, "initialize", { protocolVersion: "2025-06-18" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  });

  it("initializes, lists every tool, and runs tools as the user within their role", async () => {
    const agent = await makeHost(sql, { name: "Agent A" });
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const adminTok = (await oauthTokens(admin.id)).access_token;

    const init = await rpc(adminTok, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(init.body).toMatchObject({ result: { protocolVersion: "2025-06-18", serverInfo: { name: "btc-scheduler" } } });
    expect((await rpc(adminTok, "notifications/initialized", {}, "notification")).status).toBe(202);

    // An agent's token is refused at the route; below it, the tools apply the agent's role.
    expect((await rpc((await oauthTokens(agent.id)).access_token, "tools/list")).status).toBe(403);
    const agentTools = ((await rpcAs(agent.id, "tools/list")).body as { result: { tools: { name: string; inputSchema: { type: string } }[] } }).result.tools;
    const adminTools = ((await rpc(adminTok, "tools/list")).body as { result: { tools: { name: string }[] } }).result.tools;
    expect(agentTools.map((t) => t.name)).toContain("schedule_meeting");
    // The list is the same for every role (a gateway syncs it with one person's token);
    // the role is enforced when a tool is called.
    expect(agentTools.map((t) => t.name)).toEqual(adminTools.map((t) => t.name));
    expect(agentTools.map((t) => t.name)).toEqual(expect.arrayContaining(["create_user", "update_user", "list_audit_log"]));
    expect(agentTools.every((t) => t.inputSchema.type === "object")).toBe(true);

    const who = (await rpcAs(agent.id, "tools/call", { name: "whoami", arguments: {} })).body as { result: { structuredContent: { role: string; roleLabel: string }; isError: boolean } };
    expect(who.result).toMatchObject({ isError: false, structuredContent: { role: "user", roleLabel: "Agent" } });

    const denied = (await rpcAs(agent.id, "tools/call", { name: "create_user", arguments: { email: "x@bigthinkcapital.com", name: "X" } })).body as { result: { isError: boolean } };
    expect(denied.result.isError).toBe(true);
    expect(await sql`select 1 from app.users where email = 'x@bigthinkcapital.com'`).toHaveLength(0);

    const created = (await rpc(adminTok, "tools/call", { name: "create_user", arguments: { email: "new.rep@bigthinkcapital.com", name: "New Rep" } })).body as { result: { isError: boolean } };
    expect(created.result.isError).toBe(false);
    const [audit] = await sql<{ via: string }[]>`select via from app.audit_log where action = 'user.create'`;
    expect(audit.via).toBe("mcp");
  });

  it("schedules a meeting with the MCP tools and scopes bookings to the agent", async () => {
    const a = await makeHost(sql, { name: "Agent A" });
    const b = await makeHost(sql, { name: "Agent B" });
    const evA = await makeEvent(sql, { userId: a.id });
    const evB = await makeEvent(sql, { userId: b.id });
    await createBooking({ owner: { kind: "user", slug: b.slug }, eventSlug: evB.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });

    const start = futureSlot(2);
    const slots = (await rpcAs(a.id, "tools/call", { name: "find_available_times", arguments: { eventTypeId: evA.id, from: futureSlot(2, 0), to: futureSlot(3, 0) } })).body as {
      result: { structuredContent: { result: { start: string }[] } };
    };
    expect(slots.result.structuredContent.result.some((s) => Date.parse(s.start) === Date.parse(start))).toBe(true);

    const booked = (await rpcAs(a.id, "tools/call", {
      name: "schedule_meeting",
      arguments: { eventTypeId: evA.id, start, invitee: { name: "Merchant", email: "merchant@example.com", timezone: "America/New_York" } },
    })).body as { result: { isError: boolean; structuredContent: { id: string; createdVia: string } } };
    expect(booked.result.isError).toBe(false);
    expect(booked.result.structuredContent.createdVia).toBe("mcp");

    // A phone call page with no number set needs the invitee phone.
    const evPhone = await makeEvent(sql, { userId: a.id }, { locationType: "phone" });
    const phoneArgs = { eventTypeId: evPhone.id, start: futureSlot(4), invitee: { name: "Merchant", email: "merchant2@example.com", timezone: "America/New_York" } };
    const refused = (await rpcAs(a.id, "tools/call", { name: "schedule_meeting", arguments: phoneArgs })).body as { result: { isError: boolean } };
    expect(refused.result.isError).toBe(true);
    const withPhone = (await rpcAs(a.id, "tools/call", {
      name: "schedule_meeting",
      arguments: { ...phoneArgs, invitee: { ...phoneArgs.invitee, phone: "(212) 555-0142" } },
    })).body as { result: { isError: boolean; structuredContent: { id: string } } };
    expect(withPhone.result.isError).toBe(false);

    const list = (await rpcAs(a.id, "tools/call", { name: "list_bookings", arguments: {} })).body as { result: { structuredContent: { result: { id: string }[] } } };
    expect(list.result.structuredContent.result.map((x) => x.id)).toEqual(expect.arrayContaining([booked.result.structuredContent.id, withPhone.result.structuredContent.id]));
  });
});

describe("REST API", () => {
  it("authenticates API keys and enforces roles", async () => {
    expect((await meGET(req("/api/v1/me"), ctx({}))).status).toBe(401);
    const admin = await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(admin.id, "test", { expiresInDays: 30 });
    const me = (await (await meGET(req("/api/v1/me", { token: key }), ctx({}))).json()) as { data: { role: string; capabilities: string[] } };
    expect(me.data.role).toBe("admin");
    expect(me.data.capabilities).toContain("users.manage");

    // An agent's key is refused at the route; below it, the services apply the agent's role.
    const agent = await makeHost(sql);
    const agentKey = (await createApiKey(agent.id, "test", { expiresInDays: 30 })).key;
    const denied = await usersPOST(req("/api/v1/users", { method: "POST", token: agentKey, body: JSON.stringify({ email: "a@bigthinkcapital.com", name: "A" }) }), ctx({}));
    expect(denied.status).toBe(403);
    await expect(createUser(await callerOf(agent.id, "api"), { email: "a@bigthinkcapital.com", name: "A" })).rejects.toMatchObject({ status: 403, code: "forbidden" });
    expect(await sql`select 1 from app.users where email = 'a@bigthinkcapital.com'`).toHaveLength(0);

    // OAuth access tokens are for the MCP server, not the REST API.
    const oauth = (await oauthTokens(admin.id)).access_token;
    expect((await meGET(req("/api/v1/me", { token: oauth }), ctx({}))).status).toBe(401);
  });

  it("lets managers see all bookings while agents see their own", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const evA = await makeEvent(sql, { userId: a.id });
    const evB = await makeEvent(sql, { userId: b.id });
    await createBooking({ owner: { kind: "user", slug: a.slug }, eventSlug: evA.slug, language: "en", start: futureSlot(2), durationMin: 30, ...invitee() });
    await createBooking({ owner: { kind: "user", slug: b.slug }, eventSlug: evB.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const manager = await makeUser(sql, { name: "Manager" });
    await sql`update app.users set role = 'manager' where id = ${manager.id}`;
    // Their keys are refused at the route (admins only); the service behind GET /bookings scopes by role.
    expect(await listBookings(await callerOf(a.id, "api"), {})).toHaveLength(1);
    expect(await listBookings(await callerOf(manager.id, "api"), {})).toHaveLength(2);
  });

  it("lets an admin create and edit booking pages and questions, schedules a meeting, and audits field changes", async () => {
    const host = await makeHost(sql);
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const { key } = await createApiKey(host.id, "rest", { expiresInDays: 30 });
    const { key: adminKey } = await createApiKey(admin.id, "rest-admin", { expiresInDays: 30 });
    const body = JSON.stringify({ name: "Intro", slug: "intro", durations: [15, 30], isActive: true, minNoticeMin: 0 });

    // Only admins create and change booking pages, for themselves or anyone else. The agent's key is
    // refused at the route (only admins use the REST API); page-permissions.test.ts covers the services.
    const refused = await eventTypesPOST(req("/api/v1/event-types", { method: "POST", token: key, body }), ctx({}));
    expect(refused.status).toBe(403);
    expect(await sql`select 1 from app.event_types`).toHaveLength(0);
    const created = await eventTypesPOST(
      req("/api/v1/event-types", { method: "POST", token: adminKey, body: JSON.stringify({ ...JSON.parse(body), ownerUserId: host.id }) }),
      ctx({}),
    );
    expect(created.status).toBe(201);
    const page = ((await created.json()) as { data: { id: string; defaultDuration: number; url: string; owner: { id: string } } }).data;
    expect(page.defaultDuration).toBe(15);
    expect(page.url).toContain("/intro");
    expect(page.owner.id).toBe(host.id);

    const ownerEdit = await eventTypePATCH(req(`/api/v1/event-types/${page.id}`, { method: "PATCH", token: key, body: JSON.stringify({ name: "Mine now" }) }), ctx({ id: page.id }));
    expect(ownerEdit.status).toBe(403);
    const patched = await eventTypePATCH(req(`/api/v1/event-types/${page.id}`, { method: "PATCH", token: adminKey, body: JSON.stringify({ name: "Intro call", bufferAfterMin: 10 }) }), ctx({ id: page.id }));
    expect(patched.status).toBe(200);
    const [audit] = await sql<{ before: Record<string, unknown>; after: Record<string, unknown> }[]>`
      select before, after from app.audit_log where action = 'event_type.update' and entity_id = ${page.id}`;
    expect(audit.after).toEqual({ name: "Intro call", bufferAfterMin: 10 });
    expect(audit.before).toEqual({ name: "Intro", bufferAfterMin: 0 });

    const q = await questionsPOST(
      req(`/api/v1/event-types/${page.id}/questions`, { method: "POST", token: adminKey, body: JSON.stringify({ question: { key: "company", type: "text", label: { en: "Company" }, required: true } }) }),
      ctx({ id: page.id }),
    );
    expect(q.status).toBe(201);

    // Only admins can use the REST API, and the role is read on every request: once the host is an
    // admin, the same key schedules on the host's page and lists it.
    await sql`update app.users set role = 'admin' where id = ${host.id}`;
    const booked = await bookingsPOST(
      req("/api/v1/bookings", {
        method: "POST",
        token: key,
        body: JSON.stringify({
          eventTypeId: page.id,
          start: futureSlot(2),
          invitee: { name: "M", email: "m@example.com", phone: "(212) 555-0142", smsConsent: true, timezone: "America/New_York" },
          answers: { company: "Acme" },
        }),
      }),
      ctx({}),
    );
    expect(booked.status).toBe(201);
    const bookedData = ((await booked.json()) as { data: { id: string; createdVia: string } }).data;
    expect(bookedData.createdVia).toBe("api");
    // The caller confirmed the invitee agreed to reminder texts.
    const [consent] = await sql<{ sms_consent_at: Date | null }[]>`select sms_consent_at from app.bookings where id = ${bookedData.id}`;
    expect(consent.sms_consent_at).toBeInstanceOf(Date);

    // The page defaults to a phone call with no number set, so the invitee phone is required.
    const noPhone = await bookingsPOST(
      req("/api/v1/bookings", {
        method: "POST",
        token: key,
        body: JSON.stringify({
          eventTypeId: page.id,
          start: futureSlot(2, 16),
          invitee: { name: "N", email: "n@example.com", timezone: "America/New_York" },
          answers: { company: "Acme" },
        }),
      }),
      ctx({}),
    );
    expect(noPhone.status).toBe(400);
    expect(JSON.stringify(await noPhone.json())).toContain("phone");

    // An idempotency key replays the same booking instead of failing validation or double-booking.
    const withKey = () =>
      bookingsPOST(
        req("/api/v1/bookings", {
          method: "POST",
          token: key,
          body: JSON.stringify({
            eventTypeId: page.id,
            start: futureSlot(3),
            invitee: { name: "N", email: "n@example.com", phone: "(212) 555-0142", timezone: "America/New_York" },
            answers: { company: "Acme" },
            idempotencyKey: "crm:order/42 retry",
          }),
        }),
        ctx({}),
      );
    const first = await withKey();
    expect(first.status).toBe(201);
    const second = await withKey();
    expect(second.status).toBe(201);
    const firstId = ((await first.json()) as { data: { id: string } }).data.id;
    expect(((await second.json()) as { data: { id: string } }).data.id).toBe(firstId);
    expect(await sql`select 1 from app.bookings where invitee_email = 'n@example.com'`).toHaveLength(1);

    const removed = await questionDELETE(req(`/api/v1/event-types/${page.id}/questions/company`, { method: "DELETE", token: adminKey }), ctx({ id: page.id, key: "company" }));
    expect(((await removed.json()) as { data: unknown[] }).data).toEqual([]);

    const pages = ((await (await eventTypesGET(req("/api/v1/event-types?mine=true", { token: key }), ctx({}))).json()) as { data: { id: string }[] }).data;
    expect(pages.map((p) => p.id)).toEqual([page.id]);
  });

  it("serves a valid OpenAPI document", async () => {
    const doc = (await (await openapiGET()).json()) as { openapi: string; paths: Record<string, unknown> };
    expect(doc.openapi).toBe("3.1.0");
    expect(Object.keys(doc.paths)).toContain("/bookings");
  });
});

describe("request log", () => {
  it("names JSON-RPC methods and tools", () => {
    expect(rpcMethodsOf({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_bookings" } })).toEqual(["tools/call list_bookings"]);
    expect(rpcMethodsOf([{ method: "initialize" }, { method: "notifications/initialized" }, "junk", null])).toEqual(["initialize", "notifications/initialized"]);
    expect(rpcMethodsOf({ method: "tools/call", params: { name: "x<script>" } })).toEqual(["tools/call xscript"]);
  });

  it("records authenticated API and MCP requests without bodies and scopes them by user", async () => {
    // Only admins can use the API; "agent" is an admin until after the requests.
    const agent = await makeUser(sql, { role: "admin", name: "Agent A" });
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const { key } = await createApiKey(agent.id, "logged", { expiresInDays: 30 });
    const tok = (await oauthTokens(admin.id)).access_token;

    expect((await meGET(req("/api/v1/me"), ctx({}))).status).toBe(401);
    expect((await meGET(req("/api/v1/me?secret=abc", { token: key }), ctx({}))).status).toBe(200);
    await rpc(tok, "tools/call", { name: "whoami", arguments: {} });

    const rows = await sql<{ via: string; user_id: string; method: string; route: string; rpc_methods: string[]; status: number; client_id: string | null }[]>`
      select via, user_id, method, route, rpc_methods, status, client_id from app.api_request_log order by id
    `;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ via: "api", user_id: agent.id, method: "GET", route: "/api/v1/me", rpc_methods: [], status: 200 });
    expect(rows[1]).toMatchObject({ via: "mcp", user_id: admin.id, method: "POST", rpc_methods: ["tools/call whoami"], status: 200 });
    expect(rows[1].client_id).not.toBeNull();

    // Demoted to agent: their key is refused and the refusal is not recorded; they read only their own entries.
    await sql`update app.users set role = 'user' where id = ${agent.id}`;
    expect((await meGET(req("/api/v1/me", { token: key }), ctx({}))).status).toBe(403);
    expect(await sql`select 1 from app.api_request_log`).toHaveLength(2);
    const seenByAgent = await withUser(agent.id, (tx) => tx`select user_id from app.api_request_log`);
    const seenByAdmin = await withUser(admin.id, (tx) => tx`select user_id from app.api_request_log`);
    expect(seenByAgent.map((r) => r.user_id)).toEqual([agent.id]);
    expect(seenByAdmin).toHaveLength(2);
    await expect(withUser(agent.id, (tx) => tx`delete from app.api_request_log`)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("partner extras", () => {
  it("are not exposed by the REST event type endpoints or the MCP booking page tools", async () => {
    const PARTNER = ["partner.inbox@example.com", "bcc.inbox@example.com", "reply.inbox@example.com"];
    const KEYS = /partner_?email|partner_?notify|partner_?duplicate|log_?skipped|logSkippedConverted|partnerDuplicateCheck|partnerNotify/i;
    const host = await makeHost(sql);
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro" });
    await sql`
      insert into app.event_type_sf_settings
        (event_type_id, create_sf_lead, static_values, log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
         partner_email_to, partner_email_bcc, partner_email_reply_to)
      values (${ev.id}, true, ${sql.json({ csbs__ISO__c: "001Hp00002abcdeIAA" })}, true, true, true,
              ${[PARTNER[0]]}::text[], ${[PARTNER[1]]}::text[], ${PARTNER[2]})`;
    const expectNothingPartner = (value: unknown) => {
      const text = JSON.stringify(value);
      for (const address of PARTNER) expect(text).not.toContain(address);
      expect(text).not.toMatch(KEYS);
    };

    // Only admins can use the REST API and MCP server. They can also read the settings rows, so
    // this is the widest view.
    const { key } = await createApiKey(admin.id, "px", { expiresInDays: 30 });
    const list = await eventTypesGET(req("/api/v1/event-types", { token: key }), ctx({}));
    expect(list.status).toBe(200);
    expectNothingPartner(await list.json());
    const one = await eventTypeGET(req(`/api/v1/event-types/${ev.id}`, { token: key }), ctx({ id: ev.id }));
    expect(one.status).toBe(200);
    expectNothingPartner(await one.json());

    const tok = (await oauthTokens(admin.id)).access_token;
    const pages = await rpc(tok, "tools/call", { name: "list_booking_pages", arguments: {} });
    expect((pages.body as { result: { isError: boolean } }).result.isError).toBe(false);
    expectNothingPartner(pages.body);
    const page = await rpc(tok, "tools/call", { name: "get_booking_page", arguments: { eventTypeId: ev.id } });
    expect((page.body as { result: { isError: boolean } }).result.isError).toBe(false);
    expectNothingPartner(page.body);
  });

  it("are masked in the audit entries read through the REST API and MCP", async () => {
    const PARTNER = ["partner.inbox@example.com", "bcc.inbox@example.com", "reply.inbox@example.com"];
    const admin = await makeUser(sql, { role: "admin", name: "Admin" });
    const manager = await makeUser(sql, { role: "manager", name: "Manager" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro" });
    const other = await makeEvent(sql, { userId: host.id }, { slug: "other" });
    const settings: SfSettingsInput = {
      createSfLead: true,
      isoAccountId: "001Hp00002abcdeIAA",
      fieldMapping: {},
      staticValues: {},
      campaignId: null,
      ownerMode: "assigned_host",
      ownerFixedId: null,
      partnerNotifyLeadCreated: true,
      partnerEmailTo: [PARTNER[0]],
      partnerEmailBcc: [PARTNER[1]],
      partnerEmailReplyTo: PARTNER[2],
    };
    await saveSfSettings(admin, ev.id, settings);
    await applySfSettingsBulk(admin, { target: { kind: "list", pages: [other.id] }, template: settings, replaceExisting: false, eventTypeIds: [other.id] });
    // The settings rows are admin-only.
    expect(await withUser(manager.id, (tx) => tx`select 1 from app.event_type_sf_settings`)).toHaveLength(0);
    const expectMasked = (value: unknown) => {
      const text = JSON.stringify(value);
      for (const address of PARTNER) expect(text).not.toContain(address);
      expect(text).toContain("p***@example.com");
      expect(text).toContain("r***@example.com");
    };

    // Only admins can use the REST API and MCP server; managers read the same entries at Admin > Audit log.
    const { key } = await createApiKey(admin.id, "audit", { expiresInDays: 30 });
    const res = await auditGET(req("/api/v1/audit?action=sf_settings", { token: key }), ctx({}));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).toContain("sf_settings.update");
    expect(JSON.stringify(body)).toContain("sf_settings.bulk_apply");
    expectMasked(body);

    const tok = (await oauthTokens(admin.id)).access_token;
    const mcp = await rpc(tok, "tools/call", { name: "list_audit_log", arguments: { action: "sf_settings" } });
    expect((mcp.body as { result: { isError: boolean } }).result.isError).toBe(false);
    expectMasked(mcp.body);

    // No entry of any kind stores the addresses.
    const [stored] = await sql<{ n: number }[]>`
      select count(*)::int as n from app.audit_log
      where coalesce(before::text, '') ~ 'inbox@example' or coalesce(after::text, '') ~ 'inbox@example'`;
    expect(stored.n).toBe(0);
  });
});

