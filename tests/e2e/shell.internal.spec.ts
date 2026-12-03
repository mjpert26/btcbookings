import type { Page } from "@playwright/test";
import path from "node:path";
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, follow, go, removeSession, signIn } from "./internal-helpers";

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

test.describe("top bar", () => {
  test("the breadcrumb comes from the navigation", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    const crumbs = page.getByRole("navigation", { name: "Breadcrumb", exact: true });
    await expect(crumbs).toHaveText(/Admin\s*\/\s*People\s*\/\s*Users/);
    await expect(crumbs.getByRole("link", { name: "Admin" })).toHaveAttribute("href", "/admin");
    await expect(crumbs.locator('[aria-current="page"]')).toHaveText("Users");
    await go(page, "/bookings/b1000000-0000-4000-8000-000000000001");
    await expect(crumbs.getByRole("link", { name: "Bookings" })).toHaveAttribute("href", "/bookings");
    await page.screenshot({ path: path.join(SHOTS, "shell-top-bar.png") });
  });

  test("Copy my link copies the user's booking page URL", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Copy my link" }).click();
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible();
    await expect(page.getByText("Link copied to clipboard")).toBeAttached();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez`);
  });
});

test.describe("quick search", () => {
  const dialog = (page: Page) => page.getByRole("dialog", { name: "Quick search" });
  const searchButton = (page: Page) => page.getByRole("button", { name: "Search pages, people and booking pages" });

  test("Ctrl+K opens it, Esc closes it and returns focus, Enter opens the selected page", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await searchButton(page).focus();
    await page.keyboard.press("Control+k");
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(searchButton(page)).toBeFocused();

    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("audit");
    await expect(dialog(page).getByRole("option", { name: /Audit log/ })).toHaveAttribute("aria-selected", "true");
    await page.screenshot({ path: path.join(SHOTS, "shell-quick-search.png") });
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/audit$/);
    await expect(dialog(page)).toHaveCount(0);
    await expect(mainNav(page).locator('[aria-current="page"]')).toHaveText("Audit log");
  });

  test("the search button opens it, and Esc returns focus to the button", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(dialog(page)).toHaveCount(0);
    await expect(searchButton(page)).toBeFocused();
  });

  test("an admin finds a person and opens Admin > Users for them", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("carla");
    const person = dialog(page).getByRole("group", { name: "People" }).getByRole("option", { name: /Carla Diaz/ });
    await expect(person).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/users\?q=carla\.diaz%40bigthinkcapital\.com$/);
    await expect(page.getByRole("main").getByText("carla.diaz@bigthinkcapital.com")).toBeVisible();
  });

  test("an agent moves with the arrow keys and finds their booking pages, but no people", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    const input = dialog(page).getByRole("combobox");
    await expect(input).toBeFocused();
    await page.keyboard.type("book");
    const options = dialog(page).getByRole("option");
    await expect(options).toHaveText([/Bookings/, /Booking pages/]);
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(input).toHaveAttribute("aria-activedescendant", (await options.nth(1).getAttribute("id"))!);
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");

    await input.fill("carla");
    await expect(dialog(page).getByText("No results")).toBeVisible();

    await input.fill("intro");
    const intro = dialog(page).getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Intro call/ });
    await expect(intro).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/event-types\/e1000000-0000-4000-8000-000000000001$/);
  });

  test("Shift+Enter copies a booking page's public link and keeps the dialog open", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("intro");
    await expect(dialog(page).getByRole("option", { name: /Intro call/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Shift+Enter");
    await expect(dialog(page).getByText("Link copied to clipboard")).toBeAttached();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${APP_BASE}/ana-lopez/intro-call`);
    await expect(dialog(page)).toBeVisible();
  });
});

test.describe("menu drawer @mobile", () => {
  test("focus moves in and stays in; Esc closes it and returns focus @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("button", { name: "Close menu" })).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    for (let i = 0; i < 10; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest("dialog"))), `Tab ${i + 1}`).toBe(true);
    }
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press("Shift+Tab");
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest("dialog"))), `Shift+Tab ${i + 1}`).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test("the current page is marked, Close menu returns focus, and a link closes it @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("navigation", { name: "Main" }).locator('[aria-current="page"]')).toHaveText("Users");
    await page.screenshot({ path: path.join(SHOTS, "shell-admin-drawer.png") });
    await drawer.getByRole("button", { name: "Close menu" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toBeFocused();

    await toggle.click();
    await follow(page, drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Bookings" }), /\/bookings$/);
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test("the top bar fits a 320 px screen with the menu, search and copy buttons @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await page.setViewportSize({ width: 320, height: 740 });
    await go(page, "/dashboard");
    for (const name of ["Open menu", "Search pages, people and booking pages", "Copy my link"]) {
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeInViewport();
      const box = (await button.boundingBox())!;
      expect(Math.min(box.width, box.height), `${name} target size`).toBeGreaterThanOrEqual(44);
    }
    const bar = page.getByRole("banner");
    expect(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: path.join(SHOTS, "shell-320.png") });
  });
});

test.describe("narrow screens @mobile", () => {
  test("wide tables scroll inside their card, not the page @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    for (const url of ["/bookings", "/admin/salesforce/jobs", "/admin/audit"]) {
      await go(page, url);
      await expect(page.getByRole("main").locator("table").first()).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), url).toBeLessThanOrEqual(0);
    }
  });

  test("no page in the admin's navigation is wider than the phone @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    // Admin > Integrations names a callback URL longer than the screen; it must wrap.
    const urls = ["/admin", "/admin/users", "/admin/time-off", "/admin/home-routing", "/admin/salesforce/lead-routing", "/admin/import",
      "/admin/integrations", "/admin/sync", "/admin/webhooks", "/admin/settings", "/admin/errors", "/settings/integrations"];
    for (const url of urls) {
      await go(page, url);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), url).toBeLessThanOrEqual(0);
    }
  });
});
