import { afterEach, describe, expect, it, vi } from "vitest";
import { ResponseCookies } from "next/dist/server/web/spec-extension/cookies";
import { authCookieDeletion, authCookieOptions, impersonationCookieName, sessionCookieName } from "@/server/auth/cookies";
import { oauthBindingCookieName } from "@/server/auth/oauth-binding";

/**
 * The Set-Cookie headers Next.js sends for the auth cookies. Browsers ignore a Set-Cookie for a
 * __Host- cookie that lacks Secure or Path=/, including one that only deletes it, so a deletion
 * must repeat the attributes the cookie was set with.
 */
function header(write: (c: ResponseCookies) => void): string {
  const h = new Headers();
  write(new ResponseCookies(h));
  return h.get("set-cookie") ?? "";
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("auth cookies in production", () => {
  const names = () => [sessionCookieName(), impersonationCookieName(), oauthBindingCookieName()];

  it("use the __Host- prefix", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(names()).toEqual(["__Host-btc_session", "__Host-btc_impersonation", "__Host-btc_oauth"]);
  });

  it("are set with Secure, HttpOnly, SameSite=Lax and Path=/", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const name of names()) {
      const set = header((c) => c.set(name, "token", authCookieOptions(600)));
      expect(set).toMatch(new RegExp(`^${name}=token; `));
      expect(set.split("; ")).toEqual(expect.arrayContaining(["Path=/", "Max-Age=600", "Secure", "HttpOnly", "SameSite=lax"]));
    }
  });

  it("are deleted with the same attributes, including Secure", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const name of names()) {
      const deleted = header((c) => c.delete(authCookieDeletion(name)));
      expect(deleted).toMatch(new RegExp(`^${name}=; `));
      expect(deleted.split("; ")).toEqual(
        expect.arrayContaining(["Path=/", "Expires=Thu, 01 Jan 1970 00:00:00 GMT", "Secure", "HttpOnly", "SameSite=lax"]),
      );
    }
  });
});

describe("auth cookies in development", () => {
  it("drop the prefix and Secure, which browsers refuse on http://localhost", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(sessionCookieName()).toBe("btc_session");
    expect(authCookieOptions(60)).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 60 });
    expect(authCookieDeletion("btc_session")).toEqual({ name: "btc_session", httpOnly: true, secure: false, sameSite: "lax", path: "/" });
  });
});
