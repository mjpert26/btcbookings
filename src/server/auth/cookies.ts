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

/** Attributes shared by every auth cookie (session, impersonation, sign-in binding). */
function attributes() {
  return { httpOnly: true, secure: production(), sameSite: "lax" as const, path: "/" };
}

/** Options for setting an auth cookie that lasts `maxAge` seconds. */
export function authCookieOptions(maxAge: number) {
  return { ...attributes(), maxAge };
}

/**
 * The argument for cookies().delete() that removes an auth cookie. A deletion must repeat the
 * attributes the cookie was set with: browsers ignore a Set-Cookie for a __Host- cookie without
 * Secure and Path=/, even one that only expires it, and delete(name) alone omits Secure.
 */
export function authCookieDeletion(name: string) {
  return { name, ...attributes() };
}
