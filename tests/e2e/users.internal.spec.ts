import type { Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, USER, go, outlined, signIn } from "./internal-helpers";

/**
 * Admin > Users: role filter chips with counts and search, one visible action per row, and the
 * More actions menu (keyboard, role change, time off, deactivate). Runs after internal.spec.ts
 * (the files run in name order) and undoes every change it makes.
 */
test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");
test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

const table = (page: Page) => page.getByRole("table", { name: /^Users/ });
const row = (page: Page, name: string) => table(page).getByRole("row", { name: new RegExp(name) });
const moreActions = (page: Page, name: string) => page.getByRole("button", { name: `More actions for ${name}` });
const menuOf = (page: Page, name: string) => page.getByRole("menu", { name: `More actions for ${name}` });
const chips = (page: Page) => page.getByRole("group", { name: "Filter by role" });

test("role chips filter the list, show counts and combine with the search", async ({ page }) => {
  await go(page, "/admin/users");
  await expect(page.getByRole("heading", { level: 1, name: "Users" })).toBeVisible();
  await expect(chips(page).getByRole("link", { name: /^All/ })).toHaveAttribute("aria-current", "true");
  await expect(chips(page).getByRole("link", { name: "All 6" })).toBeVisible();
  await expect(chips(page).getByRole("link", { name: "Agents 4" })).toBeVisible();
  await expect(chips(page).getByRole("link", { name: "Managers 1" })).toBeVisible();
  await expect(chips(page).getByRole("link", { name: "Admins 1" })).toBeVisible();
  await expect(table(page).locator("tbody tr")).toHaveCount(6);
  await page.screenshot({ path: path.join(SHOTS, "users-all.png"), fullPage: true });

  await chips(page).getByRole("link", { name: /^Managers/ }).click();
  await page.waitForURL(/\/admin\/users\?role=manager$/);
  await expect(chips(page).getByRole("link", { name: /^Managers/ })).toHaveAttribute("aria-current", "true");
  await expect(chips(page).getByRole("link", { name: /^All/ })).not.toHaveAttribute("aria-current", "true");
  await expect(table(page).locator("tbody tr")).toHaveCount(1);
  await expect(row(page, "Mara Manager")).toBeVisible();

  await go(page, "/admin/users?role=attention");
  await expect(row(page, "Bob Smith")).toBeVisible(); // broken Outlook
  await expect(row(page, "Carla Diaz")).toBeVisible(); // never connected
  await expect(row(page, "Ana Lopez")).toHaveCount(0); // connected
  await expect(row(page, "Ivan Inactive")).toHaveCount(0); // inactive, no upcoming bookings

  await page.getByLabel("Search users").fill("carla");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.waitForURL(/\/admin\/users\?role=attention&q=carla$/);
  await expect(table(page).locator("tbody tr")).toHaveCount(1);
  await expect(row(page, "Carla Diaz")).toBeVisible();
  await expect(chips(page).getByRole("link", { name: /^Needs attention/ })).toHaveAttribute("aria-current", "true");
  // Chips keep the search text, and count the users that match it.
  await expect(chips(page).getByRole("link", { name: /^All/ })).toHaveAttribute("href", "/admin/users?q=carla");
  await expect(chips(page).getByRole("link", { name: "Agents 1" })).toHaveAttribute("href", "/admin/users?q=carla&role=agent");
  await expect(chips(page).getByRole("link", { name: "Managers 0" })).toBeVisible();

  // A filter and search with no match say so.
  await go(page, "/admin/users?role=admin&q=carla");
  await expect(table(page)).toHaveCount(0);
  await expect(page.getByText("No users match this filter and search.")).toBeVisible();

  // An unknown ?role= value shows everyone.
  await go(page, "/admin/users?role=owner");
  await expect(chips(page).getByRole("link", { name: /^All/ })).toHaveAttribute("aria-current", "true");
  await expect(table(page).locator("tbody tr")).toHaveCount(6);
});

test("the selected chip stays marked in forced colours", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  await go(page, "/admin/users?role=agent");
  const links = chips(page).getByRole("link");
  await expect(links).toHaveCount(5);
  for (const link of await links.all()) {
    const current = (await link.getAttribute("aria-current")) === "true";
    expect(await outlined(link), `${await link.textContent()} (current: ${current})`).toBe(current);
  }
  await page.screenshot({ path: path.join(SHOTS, "users-chips-forced-colors.png") });
});

test("at 1280 px the role chips stay on one row beside the search", async ({ page }) => {
  // 1280 px wide leaves 960 px beside the sidebar. The chips must not wrap inside their box;
  // when both do not fit, the search moves below the chips instead.
  await page.setViewportSize({ width: 1280, height: 900 });
  await go(page, "/admin/users");
  const chipBox = (await chips(page).boundingBox())!;
  const searchBox = (await page.getByRole("search").boundingBox())!;
  const firstChip = (await chips(page).getByRole("link").first().boundingBox())!;
  const lastChip = (await chips(page).getByRole("link").last().boundingBox())!;
  expect(Math.abs(lastChip.y - firstChip.y), "all chips on one row").toBeLessThan(2);
  expect(Math.abs(chipBox.y + chipBox.height - (searchBox.y + searchBox.height)), "search on the chips' row").toBeLessThan(2);

  // Narrower (1024 px): the chips still keep one row and the search wraps below them.
  await page.setViewportSize({ width: 1024, height: 768 });
  await go(page, "/admin/users");
  const first = (await chips(page).getByRole("link").first().boundingBox())!;
  const last = (await chips(page).getByRole("link").last().boundingBox())!;
  expect(Math.abs(last.y - first.y), "all chips on one row at 1024 px").toBeLessThan(2);
  expect((await page.getByRole("search").boundingBox())!.y).toBeGreaterThan((await chips(page).boundingBox())!.y + 10);
});

test("each row shows one visible action and a More actions menu", async ({ page }) => {
  await go(page, "/admin/users");
  await expect(row(page, "Ana Lopez").getByRole("button", { name: "Sign in as Ana Lopez" })).toBeVisible();
  await expect(row(page, "Ana Lopez").getByText("Connected", { exact: true })).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Needs reconnect", { exact: true })).toBeVisible();
  await expect(row(page, "Carla Diaz").getByText("Not connected", { exact: true })).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" })).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: /^Sign in as/ })).toHaveCount(0);
  await expect(row(page, "Ivan Inactive").getByText("Inactive", { exact: true })).toBeVisible();
  // No Sign in as on your own row or on another admin's.
  await expect(row(page, "Mike Perticone").getByRole("button", { name: /^Sign in as/ })).toHaveCount(0);
  for (const name of ["Ana Lopez", "Bob Smith", "Carla Diaz", "Mara Manager", "Ivan Inactive", "Mike Perticone"]) {
    await expect(moreActions(page, name)).toBeVisible();
    await expect(moreActions(page, name)).toHaveAttribute("aria-expanded", "false");
  }
  // No other row buttons: role changes, time off and deactivate are in the menu.
  await expect(table(page).getByRole("button", { name: /^Make / })).toHaveCount(0);
  await expect(table(page).getByRole("button", { name: /^Deactivate/ })).toHaveCount(0);
  await expect(table(page).getByRole("link", { name: /Time off/ })).toHaveCount(0);
});

test("More actions works with the keyboard", async ({ page }) => {
  await go(page, "/admin/users");
  const trigger = moreActions(page, "Bob Smith");
  await trigger.focus();
  await page.keyboard.press("Enter");
  const menu = menuOf(page, "Bob Smith");
  await expect(menu).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(menu.getByRole("menuitem")).toHaveText(["Add time off", "Make manager", "Make admin", "Salesforce user…", "Deactivate…"]);
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Make manager" })).toBeFocused();
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(menu.getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(menu.getByRole("menuitem", { name: "Add time off" })).toBeFocused();
  await page.screenshot({ path: path.join(SHOTS, "users-more-actions.png") });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  // Space opens it too, and Tab closes it.
  await page.keyboard.press(" ");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(menu).toBeHidden();

  // A click outside closes it.
  await trigger.click();
  await expect(menu).toBeVisible();
  await page.getByRole("heading", { level: 1, name: "Users" }).click();
  await expect(menu).toBeHidden();
});

test("a role change from the menu, and back", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Bob Smith").focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("ArrowDown");
  await expect(menuOf(page, "Bob Smith").getByRole("menuitem", { name: "Make manager" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Bob Smith is now a manager.")).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Manager", { exact: true })).toBeVisible();
  await expect(menuOf(page, "Bob Smith")).toBeHidden();

  await moreActions(page, "Bob Smith").click();
  const menu = menuOf(page, "Bob Smith");
  await expect(menu.getByRole("menuitem")).toHaveText(["Add time off", "Make agent", "Make admin", "Salesforce user…", "Deactivate…"]);
  await menu.getByRole("menuitem", { name: "Make agent" }).click();
  await expect(page.getByText("Bob Smith is now an agent.")).toBeVisible();
  await expect(row(page, "Bob Smith").getByText("Agent", { exact: true })).toBeVisible();
});

test("Add time off opens Admin > Time off for that person", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Carla Diaz").click();
  await menuOf(page, "Carla Diaz").getByRole("menuitem", { name: "Add time off" }).click();
  await page.waitForURL(/\/admin\/time-off\?user=44444444-4444-4444-8444-444444444444$/);
  await expect(page.getByRole("heading", { level: 1, name: "Time off" })).toBeVisible();
});

test("Reactivate is the visible action of an inactive user; Deactivate… in the menu confirms first", async ({ page }) => {
  await go(page, "/admin/users");
  // An inactive user's menu has the role changes only: no time off and no Deactivate….
  await moreActions(page, "Ivan Inactive").click();
  await expect(menuOf(page, "Ivan Inactive").getByRole("menuitem")).toHaveText(["Make manager", "Make admin", "Salesforce user…"]);
  await page.keyboard.press("Escape");

  await row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" }).click();
  await expect(page.getByText(/Ivan Inactive is active again\./)).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Sign in as Ivan Inactive" })).toBeVisible();

  const trigger = moreActions(page, "Ivan Inactive");
  await trigger.focus();
  await page.keyboard.press("ArrowUp");
  await expect(menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Deactivate Ivan Inactive?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Ivan Inactive hosts no upcoming bookings.");
  await expect(menuOf(page, "Ivan Inactive")).toBeHidden();
  await page.screenshot({ path: path.join(SHOTS, "users-deactivate-dialog.png") });
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  // Cancel closes it too, and nothing changes.
  await trigger.click();
  await menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" }).click();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Sign in as Ivan Inactive" })).toBeVisible();

  await trigger.click();
  await menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" }).click();
  await dialog.getByRole("button", { name: "Deactivate", exact: true }).click();
  await expect(page.getByText(/Ivan Inactive is deactivated\./)).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" })).toBeVisible();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: /^Sign in as/ })).toHaveCount(0);

  // Reactivating on the same page does not bring the confirmation back by itself.
  await row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" }).click();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Sign in as Ivan Inactive" })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await expect(dialog).toHaveCount(0);

  // Deactivate again, which leaves Ivan inactive as in the seed and shows the dialog still works.
  await trigger.click();
  await menuOf(page, "Ivan Inactive").getByRole("menuitem", { name: "Deactivate…" }).click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Deactivate", exact: true }).click();
  await expect(row(page, "Ivan Inactive").getByRole("button", { name: "Reactivate Ivan Inactive" })).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.locator("dialog[open]")).toHaveCount(0);
});

test("when a role change takes the row out of the filtered list, focus moves to a nearby row or the list", async ({ page }) => {
  const changeRole = async (name: string, item: string, message: string) => {
    await moreActions(page, name).focus();
    await page.keyboard.press("Enter");
    const menu = menuOf(page, name);
    await expect(menu.getByRole("menuitem").first()).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(menu.getByRole("menuitem", { name: item })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText(message)).toBeVisible();
    await expect(row(page, name)).toHaveCount(0);
  };

  // Agents: Ana, Bob, Carla, Ivan. Carla leaves; the next row's menu button gets focus.
  await go(page, "/admin/users?role=agent");
  await changeRole("Carla Diaz", "Make manager", "Carla Diaz is now a manager.");
  await expect(moreActions(page, "Ivan Inactive")).toBeFocused();

  // Managers: Carla and Mara. Carla leaves again; the other row's menu button gets focus.
  await go(page, "/admin/users?role=manager");
  await changeRole("Carla Diaz", "Make agent", "Carla Diaz is now an agent.");
  await expect(moreActions(page, "Mara Manager")).toBeFocused();

  // The only row: focus moves to the list, which now says that nobody matches.
  await go(page, "/admin/users?role=agent&q=carla");
  await changeRole("Carla Diaz", "Make manager", "Carla Diaz is now a manager.");
  await expect(page.getByText("No users match this filter and search.")).toBeVisible();
  await expect(page.getByRole("region", { name: "User list" })).toBeFocused();

  // Back to an agent, as in the seed.
  await go(page, "/admin/users?role=manager&q=carla");
  await changeRole("Carla Diaz", "Make agent", "Carla Diaz is now an agent.");
  await expect(page.getByRole("region", { name: "User list" })).toBeFocused();
});

test("the last admin's menu has no role changes and no Deactivate", async ({ page }) => {
  await go(page, "/admin/users");
  await moreActions(page, "Mike Perticone").click();
  await expect(menuOf(page, "Mike Perticone").getByRole("menuitem")).toHaveText(["Add time off", "Salesforce user…"]);
  await expect(row(page, "Mike Perticone").getByText("Last admin")).toBeVisible();
});

test("a sign-in waiting for confirmation is listed above the users and can be rejected", async ({ page }) => {
  test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a held sign-in");
  // A Microsoft sign-in held because it matched Carla Diaz's imported account by name only.
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  const oid = `e2e-held-${Date.now()}`;
  try {
    await db`insert into app.account_link_requests (user_id, entra_oid, email, name)
             values ('44444444-4444-4444-8444-444444444444', ${oid}, 'carla.d@example.com', 'Carla Diaz')`;
    await go(page, "/admin/users");
    await expect(page.getByRole("heading", { level: 2, name: "Sign-ins waiting for confirmation" })).toBeVisible();
    const pending = page.getByRole("table", { name: "Pending confirmations (1)" });
    const held = pending.getByRole("row", { name: /carla\.d@example\.com/ });
    await expect(held).toContainText("carla.diaz@bigthinkcapital.com");
    await expect(held.getByRole("button", { name: "Confirm and link carla.d@example.com" })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "users-pending-confirmation.png"), fullPage: true });
    await held.getByRole("button", { name: "Not the same person carla.d@example.com" }).click();
    await expect(page.getByText("Carla Diaz will get a new account at their next sign-in.")).toBeVisible();
    await expect(page.getByRole("heading", { level: 2, name: "Sign-ins waiting for confirmation" })).toHaveCount(0);
  } finally {
    await db`delete from app.account_link_requests where entra_oid = ${oid}`;
    await db.end();
  }
});

test("on a phone, the More actions menu opens inside the window @mobile", async ({ page }) => {
  await go(page, "/admin/users");
  await expect(chips(page)).toBeVisible();
  await expect(page.getByLabel("Search users")).toBeVisible();
  // The page is no wider than the phone: the table scrolls inside its card.
  expect(await page.evaluate(() => window.innerWidth)).toBe(page.viewportSize()!.width);
  const trigger = moreActions(page, "Bob Smith");
  await trigger.scrollIntoViewIfNeeded();
  await trigger.click();
  const menu = menuOf(page, "Bob Smith");
  await expect(menu).toBeVisible();
  // The menu panel stays inside the window.
  const box = await menu.boundingBox();
  const win = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  expect(box).toBeTruthy();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(win.width);
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(win.height);
  await page.screenshot({ path: path.join(SHOTS, "users-mobile-menu.png") });
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
});
