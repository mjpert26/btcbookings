import "server-only";

/**
 * Cookie names. __Host- cookies require Secure, which browsers reject on plain
 * http://localhost, so development uses the same names without the prefix.
 */
export const SESSION_COOKIE = "__Host-btc_session";
export const IMPERSONATION_COOKIE = "__Host-btc_impersonation";

function production(): boolean {
  return process.env.NODE_ENV === "production";
}

export function sessionCookieName(): string {
  return production() ? SESSION_COOKIE : "btc_session";
}

export function impersonationCookieName(): string {
  return production() ? IMPERSONATION_COOKIE : "btc_impersonation";
}
