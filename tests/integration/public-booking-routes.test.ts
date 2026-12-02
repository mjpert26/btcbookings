import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { TURNSTILE_VERIFY_URL, turnstileFailureKind } from "@/server/http/turnstile";
import { POST as bookPOST } from "@/app/api/public/book/route";
import { POST as managePOST } from "@/app/api/public/manage/route";
import { POST as lookupPOST } from "@/app/api/public/lookup/route";
import { GET as slotsGET } from "@/app/api/public/slots/route";
import { GET as icsGET } from "@/app/(public)/b/[token]/ics/route";
import { loadPublicEventType, toPublicEventType } from "@/server/booking/load";

/**
 * Route-level tests for the public booking API: /api/public/book, /manage, /slots, /lookup
 * and the invitee's calendar file. Cloudflare siteverify is replaced by a fake behind fetch;
 * every other outbound request fails, so live Outlook checks fall back to the cache.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});

const ORIGIN = "http://localhost:3000";
const PAGE_DAILY_MAX = 300;
const GLOBAL_DAILY_MAX = 2000;

type Siteverify = { success: boolean; action?: string; hostname?: string; "error-codes"?: string[] };
const cloudflare = {
  answers: new Map<string, Siteverify>(),
  calls: [] as { token: string; secret: string | null; remoteip: string | null }[],
  blocked: [] as string[],
};

let seq = 0;

beforeEach(async () => {
  await truncateAll(sql);
  cloudflare.answers.clear();
  cloudflare.calls.length = 0;
  cloudflare.blocked.length = 0;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    if (String(url) === TURNSTILE_VERIFY_URL) {
      const form = new URLSearchParams(String(init?.body ?? ""));
      const token = form.get("response") ?? "";
      cloudflare.calls.push({ token, secret: form.get("secret"), remoteip: form.get("remoteip") });
      return Response.json(cloudflare.answers.get(token) ?? { success: false, "error-codes": ["invalid-input-response"] });
    }
    cloudflare.blocked.push(new URL(String(url)).host);
    throw new Error("outbound HTTP is disabled in this test");
  });
  resetEnvCache();
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

/**
 * Freezes Date (timers stay real) for tests that count requests in a short rate-limit window.
 * Windows are aligned to the epoch, so a run that crosses a boundary would start a new count
 * halfway through and the expected 429 would not come.
 */
function freezeClock() {
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
}

/** Turns Turnstile on, as production runs it (site key and secret configured). */
function enableTurnstile(opts: { siteKey?: boolean } = {}) {
  vi.stubEnv("TURNSTILE_SECRET_KEY", "test-turnstile-secret");
  if (opts.siteKey !== false) vi.stubEnv("TURNSTILE_SITE_KEY", "test-turnstile-site-key");
  resetEnvCache();
  resetIntegrationSettingsCache();
}

/** A token the fake Cloudflare answers for. Each token is distinct, as real ones are. */
function token(answer: Siteverify): string {
  const t = `tok-${++seq}-${Math.random().toString(36).slice(2, 10)}`;
  cloudflare.answers.set(t, answer);
  return t;
}
const passFor = (action: string, hostname = "localhost") => token({ success: true, action, hostname });

function nextIp(): string {
  seq++;
  return `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}`;
}

function post(path: string, body: unknown, init: { origin?: string | null; ip?: string } = {}): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json", "x-forwarded-for": init.ip ?? nextIp() };
  if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
  return new NextRequest(`${ORIGIN}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

const book = (body: unknown, init?: { origin?: string | null; ip?: string }) => bookPOST(post("/api/public/book", body, init));
const manage = (body: unknown, init?: { origin?: string | null; ip?: string }) => managePOST(post("/api/public/manage", body, init));

async function bookingPage(slug = "intro") {
  const host = await makeHost(sql, { name: "Ana Host" });
  const ev = await makeEvent(sql, { userId: host.id }, { slug });
  return { host, ev, ref: `user:${host.slug}`, pageKey: `user:${host.slug}:${slug}` };
}

function bookBody(ref: string, event: string, over: Record<string, unknown> = {}) {
  const who = invitee();
  return { ref, event, lang: "en", start: futureSlot(2, 15), duration: 30, name: who.name, email: who.email, timezone: who.timezone, ...over };
}

function dayWindow(): Date {
  const nowSec = Math.floor(Date.now() / 1000);
  return new Date((nowSec - (nowSec % 86_400)) * 1000);
}

async function setDailyCount(key: string, count: number) {
  await sql`
    insert into app.rate_limits (key, window_start, count) values (${key}, ${dayWindow()}, ${count})
    on conflict (key, window_start) do update set count = excluded.count
  `;
}

async function dailyCount(key: string): Promise<number> {
  const [row] = await sql<{ count: number }[]>`select count from app.rate_limits where key = ${key} and window_start = ${dayWindow()}`;
  return row ? Number(row.count) : 0;
}

type ErrorRow = { source: string; route: string | null; error_name: string; message: string; context: Record<string, unknown>; occurrences: number; fingerprint: string };
async function errorLog(): Promise<ErrorRow[]> {
  return sql<ErrorRow[]>`select source, route, error_name, message, context, occurrences, fingerprint from app.error_log order by first_seen_at, message`;
}

function expectRetryAfter(res: Response, maxSeconds: number) {
  const value = Number(res.headers.get("retry-after"));
  expect(value).toBeGreaterThan(0);
  expect(value).toBeLessThanOrEqual(maxSeconds);
}

describe("POST /api/public/book", () => {
  it("rejects requests from other origins with 403", async () => {
    const { ref } = await bookingPage();
    for (const origin of [null, "https://evil.example", "not a url"]) {
      const res = await book(bookBody(ref, "intro"), { origin });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
    expect(await sql`select id from app.bookings`).toHaveLength(0);
  });

  it("validates the body with 400 and field errors", async () => {
    const { ref } = await bookingPage();
    const notJson = await book("{not json");
    expect(notJson.status).toBe(400);
    expect(await notJson.json()).toMatchObject({ error: "invalid" });

    const res = await book(bookBody("nobody", "Intro!", { email: "not-an-email", duration: 3, timezone: "Mars/Base" }));
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; fields: Record<string, string> };
    expect(body.error).toBe("invalid");
    expect(Object.keys(body.fields).sort()).toEqual(["duration", "email", "event", "ref", "timezone"]);
    expect(body.fields.timezone).toBe("invalid_timezone");

    const tooLong = await book(bookBody(ref, "intro", { name: "x".repeat(40_000) }));
    expect(tooLong.status).toBe(400);
    expect(cloudflare.calls).toHaveLength(0);
  });

  it("creates a booking (201) and answers an idempotent retry (200) with the same token", async () => {
    const { ref, host } = await bookingPage();
    const body = bookBody(ref, "intro", { idempotencyKey: "retry-key-0001" });
    const first = await book(body);
    expect(first.status).toBe(201);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const created = (await first.json()) as { token: string; booking: Record<string, unknown> };
    expect(created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.booking).toMatchObject({ status: "confirmed", start: new Date(body.start).toISOString(), hosts: [{ name: "Ana Host" }] });

    const retry = await book(body);
    expect(retry.status).toBe(200);
    const replayed = (await retry.json()) as { token: string };
    expect(replayed.token).toBe(created.token);

    const rows = await sql<{ id: string }[]>`select id from app.bookings`;
    expect(rows).toHaveLength(1);
    const text = JSON.stringify(created);
    expect(text).not.toContain(rows[0].id);
    expect(text).not.toContain(host.email);
    expect(text).not.toContain(host.id);
    // The replay is not a second booking for the daily caps.
    expect(await dailyCount("book:global")).toBe(1);
  });

  it("answers 409 when the slot is taken", async () => {
    const { ref } = await bookingPage();
    const start = futureSlot(3, 16);
    expect((await book(bookBody(ref, "intro", { start }))).status).toBe(201);
    const second = await book(bookBody(ref, "intro", { start }));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "slot_taken" });
    expect(await sql`select id from app.bookings`).toHaveLength(1);
  });

  it("answers 404 for an unknown booking page", async () => {
    const res = await book(bookBody("user:nobody-here", "intro"));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });

  it("limits requests per IP with 429 and Retry-After", async () => {
    freezeClock();
    const ip = "192.0.2.10";
    for (let i = 0; i < 10; i++) expect((await book("{}", { ip })).status).toBe(400);
    const limited = await book("{}", { ip });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "rate_limited" });
    expectRetryAfter(limited, 600);
    // Another address is unaffected.
    expect((await book("{}")).status).toBe(400);
  });

  it("applies the per-email limit only to requests that passed Turnstile", async () => {
    freezeClock();
    enableTurnstile();
    const { ref } = await bookingPage();
    const email = "same.person@example.com";
    for (let i = 0; i < 6; i++) {
      const res = await book(bookBody(ref, "intro", { email, turnstileToken: token({ success: false, "error-codes": ["invalid-input-response"] }) }));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "verification_failed" });
    }
    for (let day = 2; day < 7; day++) {
      const res = await book(bookBody(ref, "intro", { email, start: futureSlot(day, 15), turnstileToken: passFor("book") }));
      expect(res.status).toBe(201);
    }
    const limited = await book(bookBody(ref, "intro", { email, start: futureSlot(8, 15), turnstileToken: passFor("book") }));
    expect(limited.status).toBe(429);
    expectRetryAfter(limited, 600);
  });

  it("counts completed bookings toward the daily caps, not attempts, and records a reached cap once", async () => {
    const { ref, pageKey } = await bookingPage();
    await setDailyCount("book:global", GLOBAL_DAILY_MAX - 1);
    const start = futureSlot(2, 17);

    // Failed attempts do not count: an unknown page, an invalid answer and a taken slot.
    expect((await book(bookBody("user:nobody-here", "intro"))).status).toBe(404);
    expect((await book(bookBody(ref, "intro", { answers: { unknown: "x" } }))).status).toBe(400);
    expect((await book(bookBody(ref, "intro", { start }))).status).toBe(201);
    expect(await dailyCount("book:global")).toBe(GLOBAL_DAILY_MAX);
    expect(await dailyCount(`book:page:${pageKey}`)).toBe(1);

    // The cap is reached now. Refusals do not count and log one entry per cap per day.
    for (let i = 0; i < 3; i++) {
      const res = await book(bookBody(ref, "intro", { start: futureSlot(3 + i, 15) }));
      expect(res.status).toBe(429);
      expect(await res.json()).toEqual({ error: "rate_limited" });
      expectRetryAfter(res, 86_400);
    }
    expect(await dailyCount("book:global")).toBe(GLOBAL_DAILY_MAX);
    expect(await sql`select id from app.bookings`).toHaveLength(1);
    const logged = await errorLog();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({
      source: "route",
      route: "/api/public/book",
      error_name: "DailyCapReached",
      occurrences: 1,
      context: { cap: "book:global", max: GLOBAL_DAILY_MAX },
    });
    expect(logged[0].message).toContain("public bookings across all booking pages");
  });

  it("enforces the per-page cap separately and logs it as its own entry", async () => {
    const { ref, pageKey } = await bookingPage();
    const other = await bookingPage("other");
    await setDailyCount(`book:page:${pageKey}`, PAGE_DAILY_MAX);
    const refused = await book(bookBody(ref, "intro"));
    expect(refused.status).toBe(429);
    expectRetryAfter(refused, 86_400);
    // Other pages still take bookings.
    expect((await book(bookBody(other.ref, "other"))).status).toBe(201);
    const logged = await errorLog();
    expect(logged.map((r) => r.context.cap)).toEqual([`book:page:${pageKey}`]);
    expect(logged[0].message).toContain(`booking page ${pageKey}`);
  });

  it("requires a valid Turnstile token for action book once a secret is set", async () => {
    enableTurnstile();
    const { ref } = await bookingPage();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const missing = await book(bookBody(ref, "intro"));
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: "verification_failed" });
    const wrongForm = await book(bookBody(ref, "intro", { turnstileToken: passFor("cancel") }));
    expect(await wrongForm.json()).toEqual({ error: "verification_failed" });
    const otherSite = await book(bookBody(ref, "intro", { turnstileToken: passFor("book", "evil.example") }));
    expect(await otherSite.json()).toEqual({ error: "verification_failed" });
    expect(await sql`select id from app.bookings`).toHaveLength(0);

    const ip = "203.0.113.77";
    const tok = passFor("book");
    const ok = await book(bookBody(ref, "intro", { turnstileToken: tok }), { ip });
    expect(ok.status).toBe(201);
    expect(cloudflare.calls.at(-1)).toEqual({ token: tok, secret: "test-turnstile-secret", remoteip: ip });
    expect(warn).toHaveBeenCalledWith("[turnstile] verification failed", { action: "book", kind: "visitor", codes: ["missing_token"] });
  });
});

describe("Turnstile failure reporting", () => {
  it("records configuration failures in the error log, once per reason and action", async () => {
    enableTurnstile();
    const { ref } = await bookingPage();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const email = "private.person@example.com";
    const ip = "198.18.0.42";
    const sent: string[] = [];
    const attempt = async (answer: Siteverify) => {
      const t = token(answer);
      sent.push(t);
      return book(bookBody(ref, "intro", { email, turnstileToken: t }), { ip: `${ip.slice(0, -2)}${sent.length}` });
    };

    for (let i = 0; i < 2; i++) expect((await attempt({ success: true, action: "book", hostname: "btcbookings.vercel.app" })).status).toBe(400);
    expect((await attempt({ success: false, "error-codes": ["invalid-input-secret"] })).status).toBe(400);
    // A token solved on another form (for example the home page lookup) is the visitor's doing, not a misconfiguration.
    expect((await attempt({ success: true, action: "lookup", hostname: "localhost" })).status).toBe(400);
    expect(warn).toHaveBeenLastCalledWith("[turnstile] verification failed", { action: "book", kind: "visitor", codes: ["action_mismatch"] });

    const logged = await errorLog();
    expect(logged.map((r) => [r.error_name, r.context.codes, r.occurrences])).toEqual([
      ["TurnstileConfigurationError", ["hostname_mismatch"], 2],
      ["TurnstileConfigurationError", ["invalid-input-secret"], 1],
    ]);
    expect(logged.every((r) => r.source === "route" && r.route === "/api/public/book" && r.context.action === "book")).toBe(true);
    expect(logged[0].context.acceptedHostnames).toEqual(["localhost"]);
    expect(new Set(logged.map((r) => r.fingerprint)).size).toBe(2);

    // Neither the error log nor the console output carries a token, an IP address or the email.
    const output = JSON.stringify(logged) + JSON.stringify(warn.mock.calls);
    for (const secret of [...sent, email, "198.18.0", "test-turnstile-secret"]) expect(output).not.toContain(secret);
  });

  it("only warns for visitor failures and keeps them out of the error log", async () => {
    enableTurnstile();
    const { ref } = await bookingPage();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    for (const codes of [["invalid-input-response"], ["timeout-or-duplicate"], ["missing-input-response"]]) {
      const res = await book(bookBody(ref, "intro", { turnstileToken: token({ success: false, "error-codes": codes }) }));
      expect(res.status).toBe(400);
      expect(warn).toHaveBeenLastCalledWith("[turnstile] verification failed", { action: "book", kind: "visitor", codes });
    }
    expect(await errorLog()).toEqual([]);
  });

  it("treats a missing token as a configuration failure when no site key is configured", async () => {
    enableTurnstile({ siteKey: false });
    const { ref } = await bookingPage();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect((await book(bookBody(ref, "intro"))).status).toBe(400);
    const logged = await errorLog();
    expect(logged.map((r) => r.context)).toEqual([{ action: "book", codes: ["site_key_missing"] }]);
  });

  it("fails closed and records it when Cloudflare cannot be reached", async () => {
    enableTurnstile();
    const { ref } = await bookingPage();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", async () => new Response("unavailable", { status: 503 }));
    const res = await book(bookBody(ref, "intro", { turnstileToken: "any-token" }));
    expect(res.status).toBe(400);
    expect((await errorLog()).map((r) => r.context.codes)).toEqual([["turnstile_unreachable"]]);
  });

  it("classifies reasons", () => {
    expect(turnstileFailureKind("missing_token")).toBe("visitor");
    expect(turnstileFailureKind("invalid-input-response")).toBe("visitor");
    expect(turnstileFailureKind("timeout-or-duplicate")).toBe("visitor");
    expect(turnstileFailureKind("invalid-input-response,timeout-or-duplicate")).toBe("visitor");
    expect(turnstileFailureKind("action_mismatch")).toBe("visitor");
    for (const reason of ["hostname_mismatch", "invalid-input-secret", "missing-input-secret", "settings_unavailable", "no_hostnames", "turnstile_unreachable", "bad-request", "failed", "invalid-input-response,invalid-input-secret", ""]) {
      expect(turnstileFailureKind(reason), reason).toBe("configuration");
    }
  });
});

describe("POST /api/public/manage", () => {
  async function booked(start = futureSlot(2, 15)) {
    const page = await bookingPage();
    const res = await book(bookBody(page.ref, "intro", { start }));
    expect(res.status).toBe(201);
    const { token: manageToken } = (await res.json()) as { token: string };
    return { ...page, manageToken };
  }

  it("rejects requests from other origins with 403", async () => {
    const { manageToken } = await booked();
    for (const origin of [null, "https://evil.example"]) {
      const res = await manage({ action: "status", token: manageToken }, { origin });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "forbidden" });
    }
  });

  it("validates the body with 400", async () => {
    const { manageToken } = await booked();
    for (const body of ["nope", {}, { action: "status", token: "short" }, { action: "delete", token: manageToken }, { action: "slots", token: manageToken, from: "yesterday", to: "today" }]) {
      const res = await manage(body);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
  });

  it("answers status, slots and 404 for an unknown token", async () => {
    const { manageToken } = await booked();
    const status = await manage({ action: "status", token: manageToken });
    expect(status.status).toBe(200);
    expect(await status.json()).toEqual({ status: "confirmed", onlineMeetingUrl: null });

    const slots = await manage({ action: "slots", token: manageToken, from: futureSlot(3, 0), to: futureSlot(4, 0) });
    expect(slots.status).toBe(200);
    const body = (await slots.json()) as { slots: { start: string; end: string }[] };
    expect(Object.keys(body)).toEqual(["slots"]);
    expect(body.slots.length).toBeGreaterThan(0);
    for (const s of body.slots) expect(Object.keys(s).sort()).toEqual(["end", "start"]);

    const unknown = await manage({ action: "status", token: "A".repeat(43) });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: "not_found" });
  });

  it("requires Turnstile action cancel to cancel and reschedule to reschedule", async () => {
    const { manageToken } = await booked();
    enableTurnstile();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const newStart = futureSlot(4, 15);

    const cancelWithBook = await manage({ action: "cancel", token: manageToken, turnstileToken: passFor("book") });
    expect(cancelWithBook.status).toBe(400);
    expect(await cancelWithBook.json()).toEqual({ error: "verification_failed" });
    const cancelWithout = await manage({ action: "cancel", token: manageToken });
    expect(cancelWithout.status).toBe(400);
    const rescheduleWithCancel = await manage({ action: "reschedule", token: manageToken, start: newStart, turnstileToken: passFor("cancel") });
    expect(rescheduleWithCancel.status).toBe(400);
    const [still] = await sql<{ status: string }[]>`select status from app.bookings`;
    expect(still.status).toBe("confirmed");

    const rescheduled = await manage({ action: "reschedule", token: manageToken, start: newStart, turnstileToken: passFor("reschedule") });
    expect(rescheduled.status).toBe(200);
    const moved = (await rescheduled.json()) as { token: string; booking: { start: string; status: string } };
    expect(moved.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(moved.token).not.toBe(manageToken);
    expect(moved.booking).toMatchObject({ start: new Date(newStart).toISOString(), status: "confirmed" });

    const cancelled = await manage({ action: "cancel", token: moved.token, reason: "Plans changed", turnstileToken: passFor("cancel") });
    expect(cancelled.status).toBe(200);
    expect(((await cancelled.json()) as { booking: { status: string } }).booking.status).toBe("cancelled");

    // Tokens from the wrong form are visitor failures: warned, not recorded as configuration problems.
    expect(warn).toHaveBeenCalledWith("[turnstile] verification failed", { action: "cancel", kind: "visitor", codes: ["action_mismatch"] });
    expect(warn).toHaveBeenCalledWith("[turnstile] verification failed", { action: "reschedule", kind: "visitor", codes: ["action_mismatch"] });
    expect(await errorLog()).toEqual([]);
  });

  it("answers 409 when the booking can no longer be changed", async () => {
    const { manageToken } = await booked();
    expect((await manage({ action: "cancel", token: manageToken })).status).toBe(200);
    const again = await manage({ action: "cancel", token: manageToken });
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "not_allowed" });
  });

  it("limits writes per IP with 429 and Retry-After", async () => {
    freezeClock();
    const ip = "192.0.2.20";
    const unknown = "B".repeat(43);
    for (let i = 0; i < 10; i++) expect((await manage({ action: "cancel", token: unknown }, { ip })).status).toBe(404);
    const limited = await manage({ action: "cancel", token: unknown }, { ip });
    expect(limited.status).toBe(429);
    expectRetryAfter(limited, 600);
    // Reads have their own, larger allowance.
    expect((await manage({ action: "status", token: unknown }, { ip })).status).toBe(404);
  });
});

describe("GET /api/public/slots", () => {
  function slots(query: Record<string, string>, ip = nextIp()) {
    return slotsGET(new NextRequest(`${ORIGIN}/api/public/slots?${new URLSearchParams(query)}`, { headers: { "x-forwarded-for": ip } }));
  }

  it("returns start and end pairs only, without host identities", async () => {
    const { ref, host } = await bookingPage();
    const res = await slots({ ref, event: "intro", lang: "en", from: futureSlot(2, 0), to: futureSlot(3, 0), duration: "30" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { slots: { start: string; end: string }[] };
    expect(Object.keys(body)).toEqual(["slots"]);
    expect(body.slots.length).toBeGreaterThan(0);
    for (const s of body.slots) {
      expect(Object.keys(s).sort()).toEqual(["end", "start"]);
      expect(Date.parse(s.end) - Date.parse(s.start)).toBe(30 * 60_000);
      expect(new Date(s.start).toISOString()).toBe(s.start);
    }
    const text = JSON.stringify(body);
    expect(text).not.toContain(host.email);
    expect(text).not.toContain(host.id);
  });

  it("answers 400 for an invalid query and 404 for an unknown page", async () => {
    await bookingPage();
    const invalid: Record<string, string>[] = [
      {},
      { ref: "nobody", event: "intro", from: futureSlot(2, 0), to: futureSlot(3, 0) },
      { ref: "user:a", event: "intro", from: "soon", to: "later" },
    ];
    for (const query of invalid) {
      const res = await slots(query);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid" });
    }
    const missing = await slots({ ref: "user:nobody-here", event: "intro", from: futureSlot(2, 0), to: futureSlot(3, 0) });
    expect(missing.status).toBe(404);
  });

  it("limits requests per IP with 429 and Retry-After", async () => {
    freezeClock();
    const ip = "192.0.2.30";
    for (let i = 0; i < 60; i++) expect((await slots({}, ip)).status).toBe(400);
    const limited = await slots({}, ip);
    expect(limited.status).toBe(429);
    expectRetryAfter(limited, 60);
  });
});

describe("GET /b/[token]/ics", () => {
  const ics = (t: string) => icsGET(new Request(`${ORIGIN}/b/${t}/ics`), { params: Promise.resolve({ token: t }) } as never);

  it("serves a calendar file for a confirmed booking and 404 otherwise", async () => {
    const { ref } = await bookingPage();
    const res = await book(bookBody(ref, "intro"));
    const { token: manageToken } = (await res.json()) as { token: string };

    const file = await ics(manageToken);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="meeting.ics"');
    expect(file.headers.get("cache-control")).toBe("no-store");
    const text = await file.text();
    expect(text).toContain("BEGIN:VCALENDAR");
    expect(text).toContain("BEGIN:VEVENT");

    for (const t of ["C".repeat(43), "not-a-token"]) {
      const missing = await ics(t);
      expect(missing.status).toBe(404);
      expect(missing.headers.get("cache-control")).toBe("no-store");
    }

    expect((await manage({ action: "cancel", token: manageToken })).status).toBe(200);
    expect((await ics(manageToken)).status).toBe(404);
  });
});

describe("POST /api/public/lookup", () => {
  const lookup = (body: unknown, ip?: string) => lookupPOST(post("/api/public/lookup", body, { ip }));

  it("applies the per-email limit only after Turnstile and reports failures for action lookup", async () => {
    freezeClock();
    enableTurnstile();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const email = "merchant@example.com";
    for (let i = 0; i < 4; i++) expect((await lookup({ email, turnstileToken: token({ success: false, "error-codes": ["timeout-or-duplicate"] }) })).status).toBe(400);
    expect(warn).toHaveBeenLastCalledWith("[turnstile] verification failed", { action: "lookup", kind: "visitor", codes: ["timeout-or-duplicate"] });
    for (let i = 0; i < 3; i++) expect((await lookup({ email, turnstileToken: passFor("lookup") })).status).toBe(200);
    expect((await lookup({ email, turnstileToken: passFor("lookup") })).status).toBe(429);

    expect((await lookup({ email: "other@example.com", turnstileToken: passFor("book") })).status).toBe(400);
    expect(warn).toHaveBeenLastCalledWith("[turnstile] verification failed", { action: "lookup", kind: "visitor", codes: ["action_mismatch"] });
    expect((await lookup({ email: "other@example.com", turnstileToken: passFor("lookup", "evil.example") })).status).toBe(400);
    expect((await errorLog()).map((r) => [r.route, r.context.action, r.context.codes])).toEqual([["/api/public/lookup", "lookup", ["hostname_mismatch"]]]);
  });

  it("records the daily lookup cap once when it is reached", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDailyCount("lookup:global", 1000);
    for (let i = 0; i < 3; i++) {
      const res = await lookup({ email: `visitor${i}@example.com` });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ next: null });
    }
    const logged = await errorLog();
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ route: "/api/public/lookup", error_name: "DailyCapReached", occurrences: 1, context: { cap: "lookup:global", max: 1000 } });
  });
});

describe("partner extras stay private", () => {
  const PARTNER = ["partner.inbox@example.com", "bcc.inbox@example.com", "reply.inbox@example.com"];
  const KEYS = /partner_?email|partner_?notify|partner_?duplicate|log_?skipped|logSkippedConverted|partnerDuplicateCheck|partnerNotify/i;

  async function partnerPage() {
    const page = await bookingPage();
    await sql`
      insert into app.event_type_sf_settings
        (event_type_id, create_sf_lead, static_values, log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
         partner_email_to, partner_email_bcc, partner_email_reply_to)
      values (${page.ev.id}, true, ${sql.json({ csbs__ISO__c: "001Hp00002abcdeIAA" })}, true, true, true,
              ${[PARTNER[0]]}::text[], ${[PARTNER[1]]}::text[], ${PARTNER[2]})`;
    return page;
  }

  function expectNothingPartner(value: unknown) {
    const text = JSON.stringify(value);
    for (const address of PARTNER) expect(text).not.toContain(address);
    expect(text).not.toMatch(KEYS);
  }

  it("keeps the new settings out of the public event type and the booking engine's bundle", async () => {
    const { host } = await partnerPage();
    const loaded = await loadPublicEventType(sql, { kind: "user", slug: host.slug }, "intro", "en");
    expect(loaded).not.toBeNull();
    // The engine reads explicit columns of the settings row; the partner extras are not among them.
    expect(Object.keys(loaded!.resolved.sfSettings ?? {}).sort()).toEqual(
      ["campaign_id", "create_sf_lead", "event_type_id", "field_mapping", "lead_mode", "owner_fixed_id", "owner_mode", "static_values"].sort(),
    );
    expectNothingPartner(loaded!.resolved.sfSettings);
    expectNothingPartner(await toPublicEventType(sql, loaded!));
  });

  it("keeps them out of the slots and booking responses", async () => {
    const { ref } = await partnerPage();
    const slots = await slotsGET(
      new NextRequest(`${ORIGIN}/api/public/slots?${new URLSearchParams({ ref, event: "intro", lang: "en", from: futureSlot(2, 0), to: futureSlot(3, 0), duration: "30" })}`, {
        headers: { "x-forwarded-for": nextIp() },
      }),
    );
    expect(slots.status).toBe(200);
    expectNothingPartner(await slots.json());
    const res = await book(bookBody(ref, "intro"));
    expect(res.status).toBe(201);
    expectNothingPartner(await res.json());
  });
});

