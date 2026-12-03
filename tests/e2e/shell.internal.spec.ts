import type { Page } from "@playwright/test";
import path from "node:path";
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, go, removeSession, signIn } from "./internal-helpers";

/**
 * The app shell (docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md): the sidebar
 * per role, the current page, the account menu, the top bar and quick search. Tests tagged
 * @mobile run in the mobile project (the menu drawer).
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

const mainNav = (page: Page) => page.getByRole("navigation", { name: "Main" });
const linkLabels = async (page: Page) => (await mainNav(page).getByRole("link").allTextContents()).map((t) => t.trim());
const headings = async (page: Page) => (await mainNav(page).locator("p").allTextContents()).map((t) => t.trim());
const accountButton = (page: Page) => page.getByRole("button", { name: /Account menu/ });
const MAIN = ["Dashboard", "Bookings", "Booking pages", "Availability"];

test.describe("sidebar", () => {
  test("an agent sees the main items with My teams and nothing from Admin", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    expect(await linkLabels(page)).toEqual([...MAIN, "My teams"]);
    expect(await headings(page)).toEqual([]);
    await page.screenshot({ path: path.join(SHOTS, "shell-agent-sidebar.png") });
  });

  test("an admin sees the Admin overview and four groups; Integrations is Admin > Integrations", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    expect(await linkLabels(page)).toEqual([
      ...MAIN,
      "Teams",
      "Admin",
      "Users",
      "Time off",
      "Home page routing",
      "Lead routing (ISO)",
      "Import",
      "Integrations",
      "Salesforce jobs",
      "Sync status",
      "Webhooks",
      "Settings",
      "Audit log",
      "Errors",
    ]);
    expect(await headings(page)).toEqual(["People", "Booking flow", "Connections", "System"]);
    await expect(mainNav(page).getByRole("link", { name: "Admin", exact: true })).toHaveAttribute("href", "/admin");
    await expect(mainNav(page).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await page.screenshot({ path: path.join(SHOTS, "shell-admin-sidebar.png") });
  });

  test("a manager sees Time off and Audit log under a plain Admin heading", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a manager session");
    const token = `shell-manager-${Date.now()}`;
    await addSession(token, MARA_ID);
    try {
      await signIn(page, token);
      await go(page, "/dashboard");
      expect(await linkLabels(page)).toEqual([...MAIN, "Teams", "Time off", "Audit log"]);
      expect(await headings(page)).toEqual(["Admin"]);
      await expect(mainNav(page).getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
      await page.screenshot({ path: path.join(SHOTS, "shell-manager-sidebar.png") });
    } finally {
      await removeSession(token);
    }
  });

  test("marks the current page, including pages below an item", async ({ page }) => {
    await signIn(page, ADMIN!);
    const current = mainNav(page).locator('[aria-current="page"]');
    for (const [url, label] of [
      ["/dashboard", "Dashboard"],
      ["/admin", "Admin"],
      ["/admin/users", "Users"],
      ["/admin/salesforce/jobs", "Salesforce jobs"],
      ["/admin/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/sync", "Sync status"],
      ["/bookings/b1000000-0000-4000-8000-000000000001", "Bookings"],
    ] as const) {
      await go(page, url);
      await expect(current, url).toHaveCount(1);
      await expect(current, url).toHaveText(label);
    }
  });
});

test.describe("account menu", () => {
  test("opens from the keyboard with the admin's links and returns focus on Esc", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    const button = accountButton(page);
    await expect(button).toContainText("Mike Perticone");
    await expect(button).toContainText("Admin");
    await button.focus();
    await page.keyboard.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await expect(menu.locator("xpath=..")).toContainText("mike.perticone@bigthinkcapital.com");
    await expect(menu.getByRole("menuitem")).toHaveText([/View my booking page/, "API keys and apps", "Sign out"]);
    const view = menu.getByRole("menuitem", { name: /View my booking page/ });
    await expect(view).toBeFocused();
    await expect(view).toHaveAttribute("href", `${APP_BASE}/mike-perticone`);
    await expect(view).toHaveAttribute("target", "_blank");
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: "API keys and apps" })).toBeFocused();
    await page.keyboard.press("End");
    await expect(menu.getByRole("menuitem", { name: "Sign out" })).toBeFocused();
    await page.keyboard.press("Home");
    await expect(view).toBeFocused();
    await page.screenshot({ path: path.join(SHOTS, "shell-account-menu.png") });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(button).toBeFocused();
  });

  test("an agent's menu has no API keys and apps, and a click outside closes it", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await accountButton(page).click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem")).toHaveText([/View my booking page/, "Sign out"]);
    await expect(menu.getByRole("menuitem", { name: /View my booking page/ })).toHaveAttribute("href", `${APP_BASE}/ana-lopez`);
    await page.locator("main h1").click();
    await expect(menu).toBeHidden();
  });
});
