import { describe, expect, it } from "vitest";
import { safeReturnTo } from "@/server/http/redirects";

const APP = "https://book.bigthinkcapital.com";

/** Where a browser goes when it receives the result as a Location header on /login. */
function resolved(value: string): URL {
  return new URL(value, `${APP}/login`);
}

describe("safeReturnTo", () => {
  it("keeps same-origin paths with queries and fragments", () => {
    expect(safeReturnTo("/dashboard/bookings")).toBe("/dashboard/bookings");
    expect(safeReturnTo("/bookings?tab=past#x")).toBe("/bookings?tab=past#x");
    const authorize = "/oauth/authorize?client_id=btc_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fapi%2Fmcp%2Fauth_callback&state=s1";
    expect(safeReturnTo(authorize)).toBe(authorize);
    expect(safeReturnTo("/admin/errors?source=route&status=all")).toBe("/admin/errors?source=route&status=all");
  });

  it("resolves harmless dot segments", () => {
    expect(safeReturnTo("/./dashboard")).toBe("/dashboard");
    expect(safeReturnTo("/a/../bookings?tab=past")).toBe("/bookings?tab=past");
    expect(safeReturnTo("/bookings/./upcoming/../past")).toBe("/bookings/past");
    expect(safeReturnTo("/../../dashboard")).toBe("/dashboard");
  });

  it("rejects dot segments that normalize to a protocol-relative URL", () => {
    for (const value of [
      "/.//evil.example/login",
      "/..//evil.example",
      "/a/..//evil.example",
      "/%2e//evil.example",
      "/%2E%2E//evil.example",
      "/./\\evil.example",
    ]) {
      expect(safeReturnTo(value), value).toBe("/dashboard");
    }
  });

  it("rejects the forms decoded from a query string by Next's searchParams", () => {
    for (const query of ["returnTo=/.//evil.example/login", "returnTo=%2F.%2F%2Fevil.example%2Flogin", "returnTo=/..//evil.example"]) {
      expect(safeReturnTo(new URLSearchParams(query).get("returnTo")), query).toBe("/dashboard");
    }
  });

  it("rejects other origins, schemes, backslashes and control characters", () => {
    for (const value of [
      "https://evil.example",
      "//evil.example",
      "/\\evil.example",
      "/\\/evil.example",
      "javascript:alert(1)",
      "evil.example",
      "/\t/evil.example",
      "/\n/evil.example",
      "",
    ]) {
      expect(safeReturnTo(value), JSON.stringify(value)).toBe("/dashboard");
    }
    expect(safeReturnTo(null)).toBe("/dashboard");
    expect(safeReturnTo(undefined, "/settings")).toBe("/settings");
    expect(safeReturnTo(`/${"a".repeat(2048)}`)).toBe("/dashboard");
  });

  it("keeps encoded slashes as a path on this origin", () => {
    // The URL parser does not decode %2F, so the browser requests that literal path here.
    expect(safeReturnTo("/%2F%2Fevil.example")).toBe("/%2F%2Fevil.example");
    expect(safeReturnTo("/%09/evil.example")).toBe("/%09/evil.example");
    expect(safeReturnTo("/%5Cevil.example")).toBe("/%5Cevil.example");
  });

  it("never returns a value that leaves the app's origin", () => {
    const hostile = [
      "/.//evil.example/login",
      "/%2e%2e//evil.example",
      "/%2F%2Fevil.example",
      "/%5C%5Cevil.example",
      "/.%2F/evil.example",
      "/./%2F/evil.example",
      "/a/b/../../..//evil.example",
      "/?x=//evil.example",
      "/#//evil.example",
    ];
    for (const value of hostile) {
      const out = safeReturnTo(value);
      expect(out.startsWith("/") && !out.startsWith("//"), `${value} -> ${out}`).toBe(true);
      expect(resolved(out).origin, `${value} -> ${out}`).toBe(APP);
    }
  });
});
