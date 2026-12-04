import type { Locator, Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";

/**
 * Setup shared by the internal e2e specs (internal.spec.ts and *.internal.spec.ts). The
 * environment variables are described in internal.spec.ts.
 */
export const USER = process.env.E2E_USER_TOKEN;
export const ADMIN = process.env.E2E_ADMIN_TOKEN;
export const SHOTS = process.env.E2E_SHOT_DIR ?? "test-results/shots";
export const DB_URL = process.env.E2E_INTERNAL_DATABASE_URL;
/** The app's APP_BASE_URL, without a trailing slash (public links and Copy my link use it). */
export const APP_BASE = (process.env.E2E_APP_BASE_URL ?? process.env.E2E_BASE_URL ?? "http://localhost:3100").replace(/\/+$/, "");
/** Mara Manager in tests/e2e/internal-seed.sql. */
export const MARA_ID = "55555555-5555-4555-8555-555555555555";
mkdirSync(SHOTS, { recursive: true });

export async function signIn(page: Page, token: string) {
  const base = new URL(test.info().project.use.baseURL ?? "http://localhost:3100");
  await page.context().addCookies([{ name: "btc_session", value: token, domain: base.hostname, path: "/", httpOnly: true, sameSite: "Lax" }]);
}

/** Navigates and waits until the client bundle has loaded and hydrated. */
export async function go(page: Page, url: string) {
  await page.goto(url);
  await page.waitForLoadState("networkidle");
}

/** Clicks a link and waits for the resulting page to load. */
export async function follow(page: Page, link: Locator, url: RegExp) {
  await link.click();
  await page.waitForURL(url);
  await page.waitForLoadState("networkidle");
}

/** Visits a page, fails on server errors or uncaught client errors, and saves a screenshot. */
export async function visit(page: Page, url: string, shot: string) {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const res = await page.goto(url);
  expect(res?.status(), `${url} status`).toBeLessThan(400);
  await expect(page.locator("body")).not.toContainText("Application error");
  await expect(page.locator("body")).not.toContainText("Unhandled Runtime Error");
  await expect(page.locator("main")).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.screenshot({ path: path.join(SHOTS, `${shot}.png`), fullPage: true });
  expect(errors, `client errors on ${url}`).toEqual([]);
}

/**
 * Adds a one-hour session for `userId` whose raw token is `token`. The session id is the SHA-256
 * of the token's UTF-8 bytes, as the app computes it. Needs DB_URL.
 */
export async function addSession(token: string, userId: string): Promise<void> {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`insert into app.sessions (id, user_id, expires_at)
             values (encode(sha256(convert_to(${token}, 'UTF8')), 'hex'), ${userId}, now() + interval '1 hour')`;
  } finally {
    await db.end();
  }
}

/** Deletes the session added by addSession(). Needs DB_URL. */
export async function removeSession(token: string): Promise<void> {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.sessions where id = encode(sha256(convert_to(${token}, 'UTF8')), 'hex')`;
  } finally {
    await db.end();
  }
}

/**
 * Whether the element draws a visible outline of at least 2 px. Unlike background colours, an
 * outline stays visible in forced colours (Windows High Contrast), where colours are replaced.
 */
export function outlined(locator: Locator): Promise<boolean> {
  return locator.evaluate((el) => {
    const s = getComputedStyle(el);
    const transparent = s.outlineColor === "transparent" || /rgba\(.*,\s*0\)$/.test(s.outlineColor);
    return s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2 && !transparent;
  });
}
