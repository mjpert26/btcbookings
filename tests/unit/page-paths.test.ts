import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { documentLocaleSource, lowercasePagePath, REQUEST_URL_HEADER } from "@/lib/page-paths";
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

describe("documentLocaleSource", () => {
  const source = (url: string) => {
    const u = new URL(url, "http://localhost");
    return documentLocaleSource(u.pathname, u.searchParams);
  };
  const token = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE";

  it("reads the language of event and listing pages from the URL", () => {
    expect(source("/dana-rivera/intro-call")).toEqual({ kind: "url", locale: "en" });
    expect(source("/dana-rivera/intro-call/es")).toEqual({ kind: "url", locale: "es" });
    expect(source("/sales/consultation")).toEqual({ kind: "url", locale: "en" });
    expect(source("/sales/consultation/es")).toEqual({ kind: "url", locale: "es" });
    expect(source("/sales/dana-rivera/consultation")).toEqual({ kind: "url", locale: "en" });
    expect(source("/sales/dana-rivera/consultation/es")).toEqual({ kind: "url", locale: "es" });
    expect(source("/dana-rivera")).toEqual({ kind: "url", locale: "en" });
    expect(source("/dana-rivera?lang=es")).toEqual({ kind: "url", locale: "es" });
    expect(source("/sales?lang=es")).toEqual({ kind: "url", locale: "es" });
    expect(source("/sales?lang=fr")).toEqual({ kind: "url", locale: "en" });
  });

  it("leaves the home page to the visitor and manage links to the booking", () => {
    expect(source("/")).toEqual({ kind: "visitor" });
    expect(source(`/b/${token}?new=1`)).toEqual({ kind: "booking", token });
    expect(source("/b/not-a-token")).toEqual({ kind: "default" });
    expect(source(`/b/${token}/ics`)).toEqual({ kind: "default" });
  });

  it("uses the default for internal and unknown paths", () => {
    for (const url of ["/dashboard?lang=es", "/login", "/admin/settings", "/t", "/t/sales/consultation", "/x/y/z/en", "/x/y/z/fr", "/w/x/y/z/es", "/dana-rivera/intro-call/en", "/Dana-Rivera/intro-call/es"]) {
      expect(source(url), url).toEqual({ kind: "default" });
    }
  });
});

describe("proxy", () => {
  it("redirects permanently and keeps the query string", () => {
    const res = proxy(new NextRequest("https://book.bigthinkcapital.com/Mike-Perticone/15min?month=2026-12&utm_source=SF"));
    expect(res.status).toBe(308);
    expect(res.headers.get("location")).toBe("https://book.bigthinkcapital.com/mike-perticone/15min?month=2026-12&utm_source=SF");
  });

  it("passes other requests through with the path and query for the root layout", () => {
    for (const path of ["/mike-perticone/15min?lang=es", "/b/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789-_ABCDE"]) {
      const res = proxy(new NextRequest(`https://book.bigthinkcapital.com${path}`, { headers: { [REQUEST_URL_HEADER]: "/spoofed/es" } }));
      expect(res.headers.get("location"), path).toBeNull();
      expect(res.headers.get("x-middleware-next"), path).toBe("1");
      expect(res.headers.get(`x-middleware-request-${REQUEST_URL_HEADER}`), path).toBe(path);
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
