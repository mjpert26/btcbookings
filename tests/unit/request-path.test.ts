import { readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config, proxy } from "@/proxy";
import { loginUrl, REQUEST_PATH_HEADER, requestPath } from "@/server/auth/request-path";

describe("requestPath", () => {
  it("keeps the path and query but drops the router's _rsc parameter", () => {
    expect(requestPath(new URL("http://x/bookings/abc"))).toBe("/bookings/abc");
    expect(requestPath(new URL("http://x/admin/time-off?user=1&_rsc=abc"))).toBe("/admin/time-off?user=1");
    expect(requestPath(new URL("http://x/dashboard?_rsc=abc"))).toBe("/dashboard");
  });
});

describe("loginUrl", () => {
  it("returns to safe same-origin paths only", () => {
    expect(loginUrl("/bookings/abc?tab=past")).toBe("/login?returnTo=%2Fbookings%2Fabc%3Ftab%3Dpast");
    for (const bad of [null, undefined, "", "//evil.example", "https://evil.example/", "/\\evil.example", "/x\ty", "/login", "/login?returnTo=%2Fdashboard"]) {
      expect(loginUrl(bad)).toBe("/login");
    }
  });
});

describe("proxy", () => {
  it("records the requested path for the page, replacing any value the client sent", () => {
    const res = proxy(new NextRequest("http://localhost:3000/bookings/abc?tab=past&_rsc=1x", { headers: { [REQUEST_PATH_HEADER]: "//evil.example" } }));
    expect(res.headers.get(`x-middleware-request-${REQUEST_PATH_HEADER}`)).toBe("/bookings/abc?tab=past");
    expect(res.headers.get("x-middleware-override-headers")).toContain(REQUEST_PATH_HEADER);
  });

  // Checked with Next.js's own matcher semantics, so the matcher may be widened (for example
  // when another feature needs the proxy on public pages) without breaking this test.
  it("runs on every internal section, but not on API routes or build assets", () => {
    const matches = (url: string) => unstable_doesMiddlewareMatch({ config, url });
    const sections = readdirSync(path.resolve(import.meta.dirname, "../../src/app/(app)"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith("_"))
      .map((d) => d.name);
    expect(sections.length).toBeGreaterThan(5);
    for (const s of sections) {
      expect(matches(`/${s}`), `/${s}`).toBe(true);
      expect(matches(`/${s}/x/y?z=1`), `/${s}/x/y`).toBe(true);
    }
    for (const url of ["/api/v1/users", "/api/auth/login", "/_next/static/chunks/app.js"]) {
      expect(matches(url), url).toBe(false);
    }
  });
});
