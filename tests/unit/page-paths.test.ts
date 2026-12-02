import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { lowercasePagePath } from "@/lib/page-paths";
import { config, proxy } from "@/proxy";

describe("lowercasePagePath", () => {
  it("lowercases public page paths with uppercase letters", () => {
    expect(lowercasePagePath("/Mike-Perticone")).toBe("/mike-perticone");
    expect(lowercasePagePath("/Mike-Perticone/15min")).toBe("/mike-perticone/15min");
    expect(lowercasePagePath("/Avery-Orofino/Intro-Call/ES")).toBe("/avery-orofino/intro-call/es");
    expect(lowercasePagePath("/T/Sales/Consultation/es")).toBe("/t/sales/consultation/es");
    expect(lowercasePagePath("/Jane-Doe-BigThinkCapital/30min")).toBe("/jane-doe-bigthinkcapital/30min");
  });

  it("leaves lowercase paths alone", () => {
    for (const path of ["/", "/mike-perticone", "/t/sales/consultation", "/dashboard"]) expect(lowercasePagePath(path), path).toBeNull();
  });

  it("never touches manage links, APIs, MCP, OAuth, build assets or files", () => {
    for (const path of [
      "/b/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE",
      "/B/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE",
      "/b/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE/ics",
      "/api/public/Slots",
      "/API/v1/me",
      "/MCP",
      "/oauth/Authorize",
      "/_next/static/chunks/Main.js",
      "/.well-known/OAuth-Authorization-Server",
      "/brand/BTC-Logo.png",
      "/Caf%C3%A9",
      "/A/B/C/D/E",
      "/Mike-Perticone/",
    ]) {
      expect(lowercasePagePath(path), path).toBeNull();
    }
  });
});

describe("proxy", () => {
  it("redirects permanently and keeps the query string", () => {
    const res = proxy(new NextRequest("https://book.bigthinkcapital.com/Mike-Perticone/15min?month=2026-12&utm_source=SF"));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://book.bigthinkcapital.com/mike-perticone/15min?month=2026-12&utm_source=SF");
  });

  it("passes other requests through", () => {
    for (const url of ["https://book.bigthinkcapital.com/mike-perticone/15min", "https://book.bigthinkcapital.com/b/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE"]) {
      const res = proxy(new NextRequest(url));
      expect(res.headers.get("location"), url).toBeNull();
      expect(res.headers.get("x-middleware-next"), url).toBe("1");
    }
    const post = proxy(new NextRequest("https://book.bigthinkcapital.com/Mike-Perticone", { method: "POST" }));
    expect(post.headers.get("location")).toBeNull();
  });

  it("does not run for API routes, build assets or well-known documents", () => {
    const [source] = config.matcher;
    const re = new RegExp(`^${source}$`);
    for (const path of ["/", "/Mike-Perticone/15min", "/b/token", "/login", "/mcp"]) expect(re.test(path), path).toBe(true);
    for (const path of ["/api/public/book", "/_next/static/chunk.js", "/.well-known/oauth-authorization-server"]) expect(re.test(path), path).toBe(false);
  });
});
