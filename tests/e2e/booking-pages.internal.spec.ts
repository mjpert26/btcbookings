import path from "node:path";
import type { Page } from "@playwright/test";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, go, outlined, removeSession, signIn } from "./internal-helpers";

/**
 * Booking pages (/event-types): the title, cards with Copy link and View page for people who can
 * view and copy pages but not change them, and the admin's management view.
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

const main = (page: Page) => page.getByRole("main");
const host = APP_BASE.replace(/^https?:\/\//, "");

/** The column tracks of the card grid (the list around the first card). */
const columns = (page: Page) =>
  main(page)
    .getByRole("article")
    .first()
    .evaluate((card) => getComputedStyle(card.closest("ul")!).gridTemplateColumns.split(" "));

test("an agent sees their booking pages as cards they can copy and open", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, USER!);
  await go(page, "/event-types");
  await expect(page).toHaveTitle(/^Booking pages/);
  await expect(page.getByRole("heading", { level: 1, name: "Booking pages" })).toBeVisible();

  const card = page.getByRole("article", { name: "Intro call" });
  await expect(card.getByText("Personal", { exact: true })).toBeVisible();
  await expect(card).toContainText("15 min / 30 min · Microsoft Teams");
  await expect(card.getByText(`${host}/ana-lopez/intro-call`)).toBeVisible();
  const view = card.getByRole("link", { name: /View page/ });
  await expect(view).toHaveAttribute("href", `${APP_BASE}/ana-lopez/intro-call`);
  await expect(view).toHaveAttribute("target", "_blank");
  await card.getByRole("button", { name: "Copy link for Intro call" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez/intro-call`);
  await card.getByRole("button", { name: "Copy Spanish link for Intro call" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez/intro-call/es`);

  const team = page.getByRole("article", { name: "Funding consultation" });
  await expect(team.getByText("Team: Funding Advisors", { exact: true })).toBeVisible();
  // Two columns on a wide screen.
  expect(await columns(page)).toHaveLength(2);
  await expect(main(page).getByText("You see only the teams you belong to.")).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "booking-pages-agent.png"), fullPage: true });
});

test("an agent's cards say when merchant text reminders are on", async ({ page }) => {
  test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to change the page's reminder channels");
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  const id = "e1000000-0000-4000-8000-000000000001";
  const [before] = await db<{ channels: string[] }[]>`select merchant_reminder_channels as channels from app.event_types where id = ${id}`;
  try {
    await signIn(page, USER!);
    await db`update app.event_types set merchant_reminder_channels = '{email,sms}' where id = ${id}`;
    await go(page, "/event-types");
    await expect(page.getByRole("article", { name: "Intro call" })).toContainText("Text reminders on");
    await db`update app.event_types set merchant_reminder_channels = '{email}' where id = ${id}`;
    await go(page, "/event-types");
    await expect(page.getByRole("article", { name: "Intro call" })).not.toContainText("Text reminders on");
  } finally {
    await db`update app.event_types set merchant_reminder_channels = ${before.channels} where id = ${id}`;
    await db.end();
  }
});

test("a manager sees every page read-only, grouped by team and owner", async ({ page }) => {
  test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a manager session");
  const token = `booking-pages-manager-${Date.now()}`;
  await addSession(token, MARA_ID);
  try {
    await signIn(page, token);
    await go(page, "/event-types");
    await expect(page.getByRole("heading", { level: 1, name: "Booking pages" })).toBeVisible();
    await expect(main(page).getByRole("heading", { level: 2, name: "Funding Advisors" })).toBeVisible();
    await expect(main(page).getByRole("region", { name: /Ana Lopez/ }).getByRole("article", { name: "Intro call" })).toBeVisible();
    await expect(main(page).getByRole("link", { name: /New (team )?booking page|Create booking page/ })).toHaveCount(0);
    for (const card of await main(page).getByRole("article").all()) {
      await expect(card.getByRole("link")).toHaveText([/View page/]);
    }
  } finally {
    await removeSession(token);
  }
});

test("an admin keeps the page management view", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, "/event-types");
  await expect(page.getByRole("heading", { level: 1, name: "Booking pages" })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "New booking page" })).toBeVisible();
  await expect(main(page).getByRole("link", { name: "New team booking page for Funding Advisors" })).toBeVisible();
  const intro = page.getByRole("article", { name: "Intro call" });
  await expect(intro.getByRole("link", { name: "Intro call", exact: true })).toHaveAttribute("href", "/event-types/e1000000-0000-4000-8000-000000000001");
  await expect(intro.getByRole("link", { name: /View page/ })).toHaveCount(0);
  await expect(intro.getByRole("button", { name: "Copy link for Intro call" })).toBeVisible();
  expect(await columns(page)).toHaveLength(2);
  await page.screenshot({ path: path.join(SHOTS, "booking-pages-admin.png"), fullPage: true });

  // The editor's headings and breadcrumb name it a booking page too.
  await intro.getByRole("link", { name: "Intro call", exact: true }).click();
  await page.waitForURL(/\/event-types\/e1000000-0000-4000-8000-000000000001$/);
  await expect(page).toHaveTitle(/^Edit booking page/);
  await expect(page.getByRole("navigation", { name: "Page breadcrumb" }).getByRole("link", { name: "Booking pages" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete booking page" })).toBeVisible();
});

test("a link to a page's card focuses and marks it", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, "/event-types#page-e1000000-0000-4000-8000-000000000003");
  const card = page.getByRole("article", { name: "Funding consultation" });
  await expect(card).toBeFocused();
  await expect(card).toHaveAttribute("data-targeted", "");
  await expect(card).toBeInViewport();
});

test("the mark on a linked card goes once focus leaves the card, so it never passes for focus", async ({ page }) => {
  await signIn(page, USER!);
  await page.setViewportSize({ width: 1280, height: 900 });
  await go(page, "/event-types#page-e1000000-0000-4000-8000-000000000003");
  const card = page.getByRole("article", { name: "Funding consultation" });
  await expect(card).toBeFocused();
  expect(await outlined(card)).toBe(true);
  // Into the card's own controls: the mark stays.
  await page.keyboard.press("Tab");
  expect(await card.evaluate((el) => el !== document.activeElement && el.contains(document.activeElement))).toBe(true);
  await expect(card).toHaveAttribute("data-targeted", "");
  // Out of the card (to the Intro call card before it): the mark goes, and only the focused control has a ring.
  await page.keyboard.press("Shift+Tab");
  expect(await card.evaluate((el) => !el.contains(document.activeElement))).toBe(true);
  await expect(card).not.toHaveAttribute("data-targeted", "");
  expect(await outlined(card)).toBe(false);
  await page.screenshot({ path: path.join(SHOTS, "booking-pages-mark-after-focus-leaves.png") });
});

test("in forced colours the cards' buttons keep a visible boundary", async ({ page }) => {
  await signIn(page, USER!);
  await page.emulateMedia({ forcedColors: "active" });
  await go(page, "/event-types");
  const buttons = page.getByRole("main").getByRole("button", { name: /^Copy (Spanish )?link for / });
  expect(await buttons.count()).toBeGreaterThan(1);
  for (const button of await buttons.all()) {
    const border = await button.evaluate((el) => {
      const s = getComputedStyle(el);
      return { width: parseFloat(s.borderTopWidth), style: s.borderTopStyle };
    });
    const name = (await button.textContent())?.trim();
    expect(border.width, `${name}: border width`).toBeGreaterThanOrEqual(1);
    expect(border.style, `${name}: border style`).not.toBe("none");
  }
  await page.screenshot({ path: path.join(SHOTS, "booking-pages-forced-colors.png") });
});

test("cards are one column on a phone @mobile", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, "/event-types");
  await expect(page.getByRole("article", { name: "Intro call" })).toBeVisible();
  expect(await columns(page)).toHaveLength(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await page.screenshot({ path: path.join(SHOTS, "booking-pages-agent-phone.png"), fullPage: true });
});

test("a booking page result opened from the menu drawer focuses its card @mobile", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, "/dashboard");
  await page.getByRole("button", { name: "Open menu" }).click();
  await expect(page.getByRole("dialog", { name: "Menu" })).toBeVisible();
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Quick search" });
  await expect(search.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("intro");
  await expect(search.getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Intro call/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/event-types#page-e1000000-0000-4000-8000-000000000001$/);
  await expect(page.getByRole("dialog", { name: "Menu" })).toHaveCount(0);
  const card = page.getByRole("article", { name: "Intro call" });
  await expect(card).toBeFocused();
  await expect(card).toBeInViewport();
});

test("a booking page result opened from the list with a notice focuses its card", async ({ page }) => {
  await signIn(page, USER!);
  // The editor sends an agent to /event-types?notice=admins_only.
  await go(page, "/event-types/new");
  await expect(page).toHaveURL(/\/event-types\?notice=admins_only$/);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("dialog", { name: "Quick search" });
  await expect(search.getByRole("combobox")).toBeFocused();
  await page.keyboard.type("funding");
  await expect(search.getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Funding consultation/ })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/event-types#page-e1000000-0000-4000-8000-000000000003$/);
  const card = page.getByRole("article", { name: "Funding consultation" });
  await expect(card).toBeFocused();
  await expect(card).toHaveAttribute("data-targeted", "");
});
