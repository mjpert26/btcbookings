import type { Locator, Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, APP_BASE, DB_URL, MARA_ID, SHOTS, USER, addSession, follow, go, outlined, removeSession, signIn } from "./internal-helpers";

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
      "No-shows",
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
      expect(await linkLabels(page)).toEqual([...MAIN, "Teams", "Time off", "No-shows", "Audit log"]);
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

test.describe("sidebar, accessibility", () => {
  test("the current page stays marked in forced colours", async ({ page }) => {
    await page.emulateMedia({ forcedColors: "active" });
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    expect(await outlined(mainNav(page).locator('[aria-current="page"]'))).toBe(true);
    expect(await outlined(mainNav(page).getByRole("link", { name: "Time off" }))).toBe(false);
    await page.screenshot({ path: path.join(SHOTS, "shell-sidebar-forced-colors.png") });
  });

  test("every control is inside a landmark, the account menu in the sidebar's", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    const outside = await page.evaluate(() => {
      const landmark = [
        "main", "nav", "aside", "header", "footer", "form[aria-label]", "form[aria-labelledby]", "section[aria-label]", "section[aria-labelledby]",
        '[role="main"]', '[role="navigation"]', '[role="complementary"]', '[role="banner"]', '[role="contentinfo"]', '[role="search"]', '[role="region"]', '[role="form"]',
      ].join(",");
      const focusable = 'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])';
      return [...document.querySelectorAll<HTMLElement>(focusable)]
        .filter((el) => el.getClientRects().length > 0 && !el.closest(landmark))
        .map((el) => `${el.tagName.toLowerCase()} ${(el.getAttribute("aria-label") ?? el.textContent ?? "").trim()}`);
    });
    // The skip link comes before every landmark by design.
    expect(outside).toEqual(["a Skip to content"]);
    const sidebar = page.getByRole("complementary", { name: "Sidebar" });
    await expect(sidebar.getByRole("link", { name: "BTC Scheduling" })).toBeVisible();
    await expect(sidebar.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(sidebar.getByRole("button", { name: /Account menu/ })).toBeVisible();
  });

  test("the focus ring is never cut off by the scrolling navigation", async ({ page }) => {
    // A short window, so the admin's navigation scrolls and Tab scrolls items into view.
    await page.setViewportSize({ width: 1280, height: 600 });
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await page.getByRole("link", { name: "BTC Scheduling", exact: true }).focus();
    const count = await mainNav(page).getByRole("link").count();
    expect(count).toBeGreaterThan(10);
    for (let i = 0; i < count; i++) {
      await page.keyboard.press("Tab");
      const room = await page.evaluate(() => {
        const a = document.activeElement as HTMLElement;
        const nav = a.closest("nav")!;
        const r = a.getBoundingClientRect();
        const n = nav.getBoundingClientRect();
        const s = getComputedStyle(a);
        return {
          label: a.textContent?.trim(),
          ring: parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset),
          inNav: nav.getAttribute("aria-label") === "Main",
          space: Math.min(r.top - n.top, n.bottom - r.bottom, r.left - n.left, n.right - r.right),
        };
      });
      expect(room.inNav, `Tab ${i + 1}`).toBe(true);
      expect(room.ring, room.label).toBeGreaterThan(0);
      expect(room.space, `room for the ring around ${room.label}`).toBeGreaterThanOrEqual(room.ring);
    }
    await page.screenshot({ path: path.join(SHOTS, "shell-sidebar-focus-ring.png") });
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
    // Only admins change booking pages, so an agent lands on the page's card on the Booking
    // pages list, which takes focus and shows the public link and Copy link, not on the editor.
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/event-types#page-e1000000-0000-4000-8000-000000000001$/);
    const card = page.getByRole("article", { name: "Intro call" });
    await expect(card).toBeFocused();
    await expect(card).toHaveAttribute("data-targeted", "");
    await expect(card.getByText("/ana-lopez/intro-call")).toBeVisible();
    await expect(card.getByRole("button", { name: "Copy link for Intro call" })).toBeVisible();

    // From the list itself, another result focuses its card without leaving the page.
    await page.keyboard.press("Control+k");
    await expect(input).toBeFocused();
    await page.keyboard.type("funding");
    await expect(dialog(page).getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Funding consultation/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/event-types#page-e1000000-0000-4000-8000-000000000003$/);
    const funding = page.getByRole("article", { name: "Funding consultation" });
    await expect(funding).toBeFocused();
    await expect(funding).toHaveAttribute("data-targeted", "");
    await expect(card).not.toHaveAttribute("data-targeted", "");
  });

  test("announces the number of results, also for one character", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    await searchButton(page).click();
    const status = dialog(page).locator("[aria-live=polite]");
    await expect(status).toHaveText("");
    await page.keyboard.type("b");
    const count = await dialog(page).getByRole("option").count();
    expect(count).toBeGreaterThan(0);
    await expect(status).toHaveText(`${count} result${count === 1 ? "" : "s"}`);
    await page.keyboard.type("ook");
    await expect(dialog(page).getByRole("option")).toHaveText([/Bookings/, /Booking pages/]);
    await expect(status).toHaveText("2 results");
  });

  test("an admin opens a booking page result in the editor", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
    await page.keyboard.type("funding");
    const option = dialog(page).getByRole("group", { name: "Booking pages" }).getByRole("option", { name: /Funding consultation/ });
    await expect(option).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(option).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/event-types\/e1000000-0000-4000-8000-000000000003$/);
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Funding consultation");
  });

  test("elsewhere than on a Mac the shortcut is Ctrl+K, and Cmd (Meta) +K does nothing", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await expect(searchButton(page)).toHaveAttribute("aria-keyshortcuts", "Control+K");
    await expect(searchButton(page).locator("kbd")).toHaveText("Ctrl K");
    await page.keyboard.press("Meta+k");
    await expect(dialog(page)).toHaveCount(0);
    await page.keyboard.press("Control+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
  });

  test("on a Mac the shortcut is Cmd+K, and Ctrl+K stays with the text field", async ({ page }) => {
    // Ctrl+K in a macOS text field deletes to the end of the line; quick search must not take it.
    await page.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, "platform", { configurable: true, get: () => "MacIntel" });
      Object.defineProperty(Navigator.prototype, "userAgentData", { configurable: true, get: () => ({ platform: "macOS", mobile: false, brands: [] }) });
    });
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    await expect(searchButton(page)).toHaveAttribute("aria-keyshortcuts", "Meta+K");
    await expect(searchButton(page).locator("kbd")).toHaveText("\u2318K");
    const field = page.getByLabel("Search users");
    await field.fill("ana lopez");
    await field.press("Home");
    await page.evaluate(() => {
      const w = window as unknown as { ctrlKPrevented?: boolean };
      document.addEventListener("keydown", (e) => {
        if (e.key.toLowerCase() === "k") setTimeout(() => (w.ctrlKPrevented = e.defaultPrevented));
      });
    });
    await page.keyboard.press("Control+k");
    await expect.poll(() => page.evaluate(() => (window as unknown as { ctrlKPrevented?: boolean }).ctrlKPrevented)).toBe(false);
    await expect(dialog(page)).toHaveCount(0);
    await expect(field).toBeFocused();
    await page.keyboard.press("Meta+k");
    await expect(dialog(page).getByRole("combobox")).toBeFocused();
  });

  test("the selected option has an outline, which stays in forced colours", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    for (const forcedColors of ["none", "active"] as const) {
      await page.emulateMedia({ forcedColors });
      await page.keyboard.press("Control+k");
      await expect(dialog(page).getByRole("combobox")).toBeFocused();
      await page.keyboard.type("book");
      const options = dialog(page).getByRole("option");
      await expect(options).toHaveText([/Bookings/, /Booking pages/]);
      await page.keyboard.press("ArrowDown");
      await expect(options.nth(1)).toHaveAttribute("aria-selected", "true");
      expect(await outlined(options.nth(1)), `selected, forced colours ${forcedColors}`).toBe(true);
      expect(await outlined(options.nth(0)), `not selected, forced colours ${forcedColors}`).toBe(false);
      if (forcedColors === "active") await page.screenshot({ path: path.join(SHOTS, "shell-quick-search-forced-colors.png") });
      await page.keyboard.press("Escape");
      await expect(dialog(page)).toHaveCount(0);
    }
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

  test("a link to the current path with another query closes it @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users?role=admin");
    const rows = page.getByRole("table", { name: /^Users/ }).locator("tbody tr");
    await expect(rows).toHaveCount(1);
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Users" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await expect(rows).toHaveCount(6);
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
  });

  test("the logo and the current page's own link close it @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    const toggle = page.getByRole("button", { name: "Open menu" });
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await toggle.click();
    await drawer.getByRole("link", { name: "BTC Scheduling" }).click();
    await expect(drawer).toHaveCount(0);
    await toggle.click();
    await drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Dashboard" }).click();
    await expect(drawer).toHaveCount(0);
    await expect(page).toHaveURL(/\/dashboard$/);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test("opening a quick search result closes it @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/admin/users");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("button", { name: "Close menu" })).toBeFocused();
    await page.keyboard.press("Control+k");
    const search = page.getByRole("dialog", { name: "Quick search" });
    await expect(search.getByRole("combobox")).toBeFocused();
    await page.keyboard.type("carla");
    await expect(search.getByRole("group", { name: "People" }).getByRole("option", { name: /Carla Diaz/ })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/users\?q=carla\.diaz%40bigthinkcapital\.com$/);
    await expect(search).toHaveCount(0);
    await expect(drawer).toHaveCount(0);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle).toBeFocused();
    await expect(page.getByRole("table", { name: /^Users/ }).locator("tbody tr")).toHaveCount(1);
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

  test("pages with their own wide tables are no wider than a 390 px phone @mobile", async ({ page }) => {
    // These tables are not the shared Table: their scroll boxes must be positioned too, or the
    // visually hidden labels in their cells widen the page.
    await page.setViewportSize({ width: 390, height: 844 });
    await signIn(page, ADMIN!);
    for (const url of [
      "/event-types/e1000000-0000-4000-8000-000000000003",
      "/event-types/e1000000-0000-4000-8000-000000000001/variants",
      "/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ]) {
      await go(page, url);
      await expect(page.getByRole("main").locator("table").first(), url).toBeAttached();
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), url).toBeLessThanOrEqual(0);
    }
    await go(page, "/event-types/e1000000-0000-4000-8000-000000000001/variants");
    await page.screenshot({ path: path.join(SHOTS, "variants-390.png") });
  });
});

test.describe("sticky actions column", () => {
  test("Tab never leaves a control hidden under the sticky column (WCAG 2.4.11)", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a dead lead job");
    await signIn(page, ADMIN!);
    const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
    const [job] = await db<{ id: string }[]>`
      insert into app.jobs (kind, payload, status, attempts, last_error, booking_id, idempotency_key)
      values ('sf_lead_create', '{"bookingId": "b1000000-0000-4000-8000-000000000002"}', 'dead', 8, 'n8n returned 502 Bad Gateway',
              'b1000000-0000-4000-8000-000000000002', ${`e2e-sticky-focus-${Date.now()}`})
      returning id
    `;
    try {
      for (const width of [360, 390, 1024, 1100]) {
        await page.setViewportSize({ width, height: 900 });
        await go(page, "/admin/salesforce/jobs");
        const table = page.getByRole("table", { name: "Salesforce lead jobs" });
        expect(await table.evaluate((t) => t.parentElement!.scrollWidth > t.parentElement!.clientWidth), `${width}: the table scrolls`).toBe(true);
        await page.getByRole("button", { name: "Apply" }).focus();
        let checked = 0;
        for (let i = 0; i < 60; i++) {
          await page.keyboard.press("Tab");
          const focus = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement;
            const box = el.closest(".btc-sticky-actions");
            const row = el.closest("tr");
            const sticky = row?.lastElementChild;
            if (!box || !row || !sticky) return null;
            const label = (el.getAttribute("aria-label") ?? el.textContent ?? "").trim();
            if (sticky.contains(el)) return { label, sticky: true, right: 0, left: 0, stickyLeft: 0, boxLeft: 0 };
            const r = el.getBoundingClientRect();
            return { label, sticky: false, right: r.right, left: r.left, stickyLeft: sticky.getBoundingClientRect().left, boxLeft: box.getBoundingClientRect().left };
          });
          if (!focus) {
            if (checked > 0) break;
            continue;
          }
          if (focus.sticky) continue;
          checked++;
          // The control and its 5 px focus ring clear the sticky column, and its start is in the box.
          expect(focus.right + 5, `${width} px, ${focus.label}: right edge and ring`).toBeLessThanOrEqual(focus.stickyLeft + 0.5);
          expect(focus.left, `${width} px, ${focus.label}: left edge`).toBeGreaterThanOrEqual(focus.boxLeft - 0.5);
        }
        expect(checked, `${width} px: controls checked`).toBeGreaterThan(2);
        if (width === 390) await page.screenshot({ path: path.join(SHOTS, "sticky-focus-390.png") });
      }
    } finally {
      await db`delete from app.jobs where id = ${job.id}`;
      await db.end();
    }
  });
});

/**
 * Room for text in a form control (its width inside the padding) and the width the text needs in
 * the control's font. `text` defaults to the selected option of a select, else the placeholder.
 */
function textRoom(control: Locator, text?: string) {
  return control.evaluate((el: HTMLInputElement | HTMLSelectElement, given) => {
    const s = getComputedStyle(el);
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = `${s.fontStyle} ${s.fontWeight} ${s.fontSize} ${s.fontFamily}`;
    const shown = given ?? (el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text ?? "" : el.placeholder);
    return { text: shown, need: ctx.measureText(shown).width, room: el.clientWidth - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight) };
  }, text);
}

test.describe("filters at laptop widths", () => {
  test("the Bookings filter keeps its buttons in its card and shows the selected values", async ({ page }) => {
    await signIn(page, USER!);
    for (const width of [1024, 1100, 1200, 1280, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await go(page, "/bookings");
      const form = page.getByRole("form", { name: "Filter bookings" });
      const inside = await form.evaluate((f) => {
        const s = getComputedStyle(f);
        const r = f.getBoundingClientRect();
        const right = r.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight);
        return [...f.querySelectorAll<HTMLElement>("input:not([type=hidden]), select, a, button")].map((c) => ({
          name: (c.getAttribute("name") ?? c.textContent ?? "").trim(),
          over: c.getBoundingClientRect().right - right,
        }));
      });
      for (const c of inside) expect(c.over, `${width} px: ${c.name} inside the card`).toBeLessThanOrEqual(0.5);
      for (const name of ["eventType", "status"]) {
        const t = await textRoom(form.locator(`select[name=${name}]`));
        expect(t.need, `${width} px: "${t.text}" fits`).toBeLessThanOrEqual(t.room);
      }
      if (width === 1024) await page.screenshot({ path: path.join(SHOTS, "bookings-filter-1024.png") });
    }
  });

  test("the audit log's Action starts with hint is not cut off", async ({ page }) => {
    await signIn(page, ADMIN!);
    for (const width of [1024, 1280, 1366, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await go(page, "/admin/audit");
      const t = await textRoom(page.getByLabel("Action starts with"));
      expect(t.need, `${width} px: "${t.text}" fits`).toBeLessThanOrEqual(t.room);
    }
  });
});

test.describe("laptop widths", () => {
  const ADMIN_TABLE_PAGES = [
    "/admin",
    "/admin/users",
    "/admin/time-off",
    "/admin/salesforce/lead-routing",
    "/admin/integrations",
    "/admin/salesforce/jobs",
    "/admin/sync",
    "/admin/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/sync",
    "/admin/webhooks",
    "/admin/settings",
    "/admin/audit",
    "/admin/errors",
    "/bookings",
  ];

  /** scrollWidth minus clientWidth of every table's scroll box in <main>. */
  const tableOverflow = (page: Page) =>
    page.evaluate(() =>
      [...document.querySelectorAll<HTMLTableElement>("main table")].map((t) => ({ caption: t.caption?.textContent ?? "", overflow: t.parentElement!.scrollWidth - t.parentElement!.clientWidth })),
    );

  for (const width of [1280, 1366]) {
    test(`at ${width} px the admin's tables fit beside the sidebar`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await signIn(page, ADMIN!);
      let tables = 0;
      for (const url of ADMIN_TABLE_PAGES) {
        await go(page, url);
        for (const t of await tableOverflow(page)) {
          tables++;
          expect(t.overflow, `${url}: ${t.caption}`).toBeLessThanOrEqual(0);
        }
      }
      expect(tables).toBeGreaterThan(8);
      // Nothing scrolls under the sticky actions column, so its edge shadow is hidden.
      await go(page, "/admin/users");
      expect(await stickyEdgeOpacity(page)).toBe(0);
      if (width === 1280) await page.screenshot({ path: path.join(SHOTS, "laptop-1280-users.png") });
    });
  }

  test("where a table still scrolls (1024 px), the row actions stay in view", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add an open sync alert and a dead lead job");
    await page.setViewportSize({ width: 1024, height: 768 });
    await signIn(page, ADMIN!);
    // An open mass-removal alert and a dead lead job, so the Sync alerts and Salesforce jobs
    // tables have row actions whatever ran before.
    const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
    const [alert] = await db<{ id: string }[]>`
      insert into app.sync_alerts (team_id, kind, detail)
      values ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'mass_removal_blocked', '{"removals": 5, "active": 6, "thresholdPct": 50}')
      returning id
    `;
    const [job] = await db<{ id: string }[]>`
      insert into app.jobs (kind, payload, status, attempts, last_error, booking_id, idempotency_key)
      values ('sf_lead_create', '{"bookingId": "b1000000-0000-4000-8000-000000000002"}', 'dead', 8, 'n8n returned 502 Bad Gateway',
              'b1000000-0000-4000-8000-000000000002', ${`e2e-sticky-${Date.now()}`})
      returning id
    `;
    try {
      await checkActionsInView(page);
      // Columns are hidden under the sticky actions column, so its edge shows a shadow.
      await go(page, "/admin/users");
      expect(await stickyEdgeOpacity(page)).toBeGreaterThan(0);
    } finally {
      await db`delete from app.sync_alerts where id = ${alert.id}`;
      await db`delete from app.jobs where id = ${job.id}`;
      await db.end();
    }
    await go(page, "/admin/users");
    await page.screenshot({ path: path.join(SHOTS, "laptop-1024-users.png") });
  });
});

/**
 * At the current width, every row action (a control in the last column) of the tables with row
 * actions that scroll at 1024 px is inside the table's visible box.
 */
async function checkActionsInView(page: Page) {
  for (const [url, caption] of [
    ["/admin/users", /^Users/],
    ["/admin/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/sync", "Sync alerts"],
    ["/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "Team members"],
    ["/admin/salesforce/jobs", "Salesforce lead jobs"],
    ["/admin/salesforce/lead-routing", "Lead settings by booking page"],
  ] as const) {
    await go(page, url);
    const table = page.getByRole("table", { name: caption });
    const box = (await table.locator("xpath=..").boundingBox())!;
    const controls = table.locator("tbody tr > td:last-child").locator("a[href], button, summary");
    expect(await controls.count(), url).toBeGreaterThan(0);
    for (const control of await controls.all()) {
      if (!(await control.isVisible())) continue;
      const name = (await control.getAttribute("aria-label")) ?? (await control.textContent());
      const b = (await control.boundingBox())!;
      expect(b.x, `${url}: ${name}`).toBeGreaterThanOrEqual(box.x - 0.5);
      expect(b.x + b.width, `${url}: ${name}`).toBeLessThanOrEqual(box.x + box.width + 0.5);
    }
  }
}

/** Opacity of the shadow at the edge of the Users table's sticky actions column (first body row). */
function stickyEdgeOpacity(page: Page): Promise<number> {
  return page
    .getByRole("table", { name: /^Users/ })
    .locator("tbody tr")
    .first()
    .locator("td")
    .last()
    .evaluate((td) => Number(getComputedStyle(td, "::before").opacity));
}
