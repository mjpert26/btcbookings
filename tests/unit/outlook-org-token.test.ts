import { describe, expect, it } from "vitest";
import { APP_TOKEN_SCOPE, AppTokenError, createAppTokenProvider, REFRESH_MARGIN_MS, tokenRoles } from "@/server/graph/app-token";

const SECRET = "client-secret-value-do-not-leak";

function jwt(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc(payload)}.sig`;
}

function setup(responses: (() => Response)[]) {
  let clock = 1_000_000;
  const requests: { url: string; body: URLSearchParams }[] = [];
  let i = 0;
  const provider = createAppTokenProvider({
    fetch: async (url, init) => {
      requests.push({ url, body: new URLSearchParams(String(init.body)) });
      return responses[Math.min(i++, responses.length - 1)]();
    },
    now: () => clock,
    credentials: () => ({ tenantId: "tenant-1", clientId: "client-1", clientSecret: SECRET }),
  });
  return { provider, requests, advance: (ms: number) => (clock += ms) };
}

const ok = (token: string, expiresIn = 3600) => () =>
  new Response(JSON.stringify({ access_token: token, expires_in: expiresIn, token_type: "Bearer" }), { status: 200 });

describe("app-only token provider", () => {
  it("requests a client credentials token for Graph's .default scope", async () => {
    const { provider, requests } = setup([ok("t1")]);
    expect(await provider.getToken()).toBe("t1");
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token");
    expect(requests[0].body.get("grant_type")).toBe("client_credentials");
    expect(requests[0].body.get("scope")).toBe(APP_TOKEN_SCOPE);
    expect(requests[0].body.get("client_id")).toBe("client-1");
    expect(provider.lastStatus()).toMatchObject({ ok: true, code: null });
  });

  it("caches the token until shortly before it expires", async () => {
    const { provider, requests, advance } = setup([ok("t1", 3600), ok("t2", 3600)]);
    await provider.getToken();
    advance(3600_000 - REFRESH_MARGIN_MS - 1000);
    expect(await provider.getToken()).toBe("t1");
    expect(requests).toHaveLength(1);
    advance(2000);
    expect(await provider.getToken()).toBe("t2");
    expect(requests).toHaveLength(2);
  });

  it("shares one request between concurrent callers and refreshes on demand", async () => {
    const { provider, requests } = setup([ok("t1"), ok("t2")]);
    const [a, b] = await Promise.all([provider.getToken(), provider.getToken()]);
    expect([a, b]).toEqual(["t1", "t1"]);
    expect(requests).toHaveLength(1);
    expect(await provider.getToken({ forceRefresh: true })).toBe("t2");
    expect(requests).toHaveLength(2);
  });

  it("reports a refused request by its OAuth error, without the secret", async () => {
    const { provider } = setup([
      () => new Response(JSON.stringify({ error: "invalid_client", error_codes: [7000215], error_description: `bad ${SECRET}` }), { status: 401 }),
    ]);
    const err = await provider.getToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppTokenError);
    expect((err as AppTokenError).code).toBe("invalid_client");
    expect((err as Error).message).toContain("AADSTS7000215");
    expect((err as Error).message).not.toContain(SECRET);
    expect(provider.lastStatus()).toMatchObject({ ok: false, code: "invalid_client" });
  });

  it("does not cache a failure", async () => {
    const { provider } = setup([() => new Response("{}", { status: 500 }), ok("t1")]);
    await expect(provider.getToken()).rejects.toBeInstanceOf(AppTokenError);
    expect(await provider.getToken()).toBe("t1");
  });

  it("reads the application permissions of the cached token", async () => {
    const { provider } = setup([ok(jwt({ roles: ["Calendars.ReadWrite"] }))]);
    expect(provider.cachedRoles()).toBeNull();
    await provider.getToken();
    expect(provider.cachedRoles()).toEqual(["Calendars.ReadWrite"]);
    expect(tokenRoles("not-a-jwt")).toEqual([]);
  });
});
