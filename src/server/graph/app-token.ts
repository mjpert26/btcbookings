import "server-only";
import { env } from "@/server/env";

/**
 * App-only (client credentials) Microsoft Graph token for the Outlook organization connection.
 *
 * Uses the app registration that signs users in (ENTRA_TENANT_ID, ENTRA_CLIENT_ID,
 * ENTRA_CLIENT_SECRET) with scope https://graph.microsoft.com/.default. The token is cached in
 * memory per server instance until REFRESH_MARGIN_MS before it expires, and concurrent callers
 * share one request. Tokens and the client secret are never logged or put in error messages.
 */
export const APP_TOKEN_SCOPE = "https://graph.microsoft.com/.default";
/** A cached token is replaced this long before it expires. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

export class AppTokenError extends Error {
  constructor(
    message: string,
    /** The OAuth error (for example invalid_client) or "network". Never a secret. */
    readonly code: string,
  ) {
    super(message);
    this.name = "AppTokenError";
  }
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type AppTokenDeps = {
  fetch: FetchLike;
  now: () => number;
  credentials: () => { tenantId: string; clientId: string; clientSecret: string };
};

/** The outcome of the last token request in this instance, for the Admin > Settings health card. */
export type AppTokenStatus = { ok: boolean; at: Date; code: string | null } | null;

export type AppTokenProvider = {
  getToken(opts?: { forceRefresh?: boolean }): Promise<string>;
  /** Application permissions (roles claim) of the cached token, or null when none is cached. */
  cachedRoles(): string[] | null;
  lastStatus(): AppTokenStatus;
  clear(): void;
};

/** Reads the roles claim of a JWT without verifying it (display only). */
export function tokenRoles(token: string): string[] {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { roles?: unknown };
    return Array.isArray(payload.roles) ? payload.roles.filter((r): r is string => typeof r === "string") : [];
  } catch {
    return [];
  }
}

export function createAppTokenProvider(deps: AppTokenDeps): AppTokenProvider {
  let cached: { token: string; expiresAt: number } | null = null;
  let inflight: Promise<string> | null = null;
  let status: AppTokenStatus = null;

  async function request(): Promise<string> {
    const { tenantId, clientId, clientSecret } = deps.credentials();
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      scope: APP_TOKEN_SCOPE,
      grant_type: "client_credentials",
    });
    let res: Response;
    try {
      res = await deps.fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      status = { ok: false, at: new Date(deps.now()), code: "network" };
      throw new AppTokenError("The Entra token endpoint could not be reached", "network");
    }
    const json = (await res.json().catch(() => ({}))) as { access_token?: unknown; expires_in?: unknown; error?: unknown; error_codes?: unknown };
    if (!res.ok || typeof json.access_token !== "string") {
      const code = typeof json.error === "string" ? json.error : `http_${res.status}`;
      const aadsts = Array.isArray(json.error_codes) && typeof json.error_codes[0] === "number" ? ` (AADSTS${json.error_codes[0]})` : "";
      status = { ok: false, at: new Date(deps.now()), code };
      throw new AppTokenError(`The Entra token endpoint refused the app-only token request: ${code}${aadsts}`, code);
    }
    const expiresIn = Number(json.expires_in ?? 3600);
    cached = { token: json.access_token, expiresAt: deps.now() + (Number.isFinite(expiresIn) ? expiresIn : 3600) * 1000 };
    status = { ok: true, at: new Date(deps.now()), code: null };
    return json.access_token;
  }

  return {
    async getToken(opts = {}) {
      if (!opts.forceRefresh && cached && cached.expiresAt - REFRESH_MARGIN_MS > deps.now()) return cached.token;
      if (opts.forceRefresh) cached = null;
      if (!inflight) {
        inflight = request().finally(() => {
          inflight = null;
        });
      }
      return inflight;
    },
    cachedRoles() {
      return cached && cached.expiresAt > deps.now() ? tokenRoles(cached.token) : null;
    },
    lastStatus() {
      return status;
    },
    clear() {
      cached = null;
      inflight = null;
      status = null;
    },
  };
}

let provider: AppTokenProvider | null = null;

/** The process-wide provider, using the Entra variables from env(). */
export function appTokenProvider(): AppTokenProvider {
  provider ??= createAppTokenProvider({
    fetch: (input, init) => fetch(input, init),
    now: () => Date.now(),
    credentials: () => {
      const e = env();
      return { tenantId: e.ENTRA_TENANT_ID, clientId: e.ENTRA_CLIENT_ID, clientSecret: e.ENTRA_CLIENT_SECRET };
    },
  });
  return provider;
}

/** For tests: replace the process-wide provider. Pass null to reset. */
export function setAppTokenProvider(p: AppTokenProvider | null): void {
  provider = p;
}
