import type { Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, USER, go, signIn } from "./internal-helpers";

/**
 * Change host on the booking page (spec 2.7 and 15): who sees the button, the dialog's labels and
 * keyboard use, the button disabled while an admin is signed in as someone, and (titles tagged
 * @swap, which need work package B's swap service) Assign anyway with a reason and a team admin
 * who cannot override "unavailable". The bookings are created here and removed afterwards.
 *
 * Seed: Mike Perticone (admin), Ana Lopez (team admin and member of Funding Advisors), Bob Smith
 * (member), Carla Diaz (pending member), Mara Manager, Ivan Inactive (deactivated).
 */
test.skip(!USER || !ADMIN || !DB_URL, "E2E_USER_TOKEN, E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

const BOB = "33333333-3333-4333-8333-333333333333";
const ANA = "22222222-2222-4222-8222-222222222222";
const CONSULTATION = "e1000000-0000-4000-8000-000000000003";
const BOB_MEMBER = "a1000000-0000-4000-8000-000000000002";
const BOOKINGS = ["c4000000-0000-4000-8000-000000000001", "c4000000-0000-4000-8000-000000000002", "c4000000-0000-4000-8000-000000000003"];
const [VIEW, SWAP, UNAVAILABLE] = BOOKINGS;

test.beforeAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    for (const [i, id] of BOOKINGS.entries()) {
      // Bob's meetings on the team page, days apart so they never overlap the seed's.
      const start = new Date(Date.now() + (10 + i) * 86_400_000);
      start.setUTCHours(15, 0, 0, 0);
      const end = new Date(start.getTime() + 30 * 60_000);
      await db`
        insert into app.bookings (id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
        values (${id}, ${CONSULTATION}, 'en', 'confirmed', ${start}, ${end}, ${`Change Host ${i + 1}`}, ${`change-host-${i + 1}@example.com`}, 'America/New_York', 'phone', ${`ch${i + 1}`})
      `;
      await db`
        insert into app.booking_hosts (booking_id, user_id, team_member_id, blocked_range, graph_event_id)
        values (${id}, ${BOB}, ${BOB_MEMBER}, tstzrange(${start}, ${end}), ${`AAMk-ch${i + 1}`})
      `;
    }
  } finally {
    await db.end();
  }
});

test.afterAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.time_off where note = 'change-host e2e'`;
    await db`delete from app.jobs where booking_id = any(${BOOKINGS}::uuid[])`;
    await db`delete from app.audit_log where entity_type = 'booking' and entity_id = any(${BOOKINGS}::text[])`;
    await db`delete from app.bookings where id = any(${BOOKINGS}::uuid[])`;
  } finally {
    await db.end();
  }
});

const trigger = (page: Page) => page.getByRole("button", { name: "Change host" });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Change host" });

test("an admin opens the dialog with the keyboard: labelled fields, team members first, Escape closes it", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, `/bookings/${VIEW}`);
  await expect(trigger(page)).toBeVisible();
  await trigger(page).focus();
  await page.keyboard.press("Enter");
  const d = dialog(page);
  await expect(d).toBeVisible();
  await expect(d).toContainText("Host to replace: Bob Smith (primary host)");
  const newHost = d.getByLabel("New host");
  await expect(newHost).toBeVisible();
  await expect(d.getByLabel("Search people")).toBeVisible();
  // Team members first, then every other active user; never the current host or a deactivated user.
  await expect(newHost.locator("optgroup[label='Team members'] option")).toHaveText(["Ana Lopez"]);
  await expect(newHost.locator("optgroup[label='Other people'] option")).toHaveText(["Carla Diaz", "Mara Manager", "Mike Perticone"]);
  await expect(newHost.locator("option", { hasText: "Ivan Inactive" })).toHaveCount(0);
  await expect(d.getByRole("button", { name: "Check availability" })).toBeDisabled();

  // The search narrows the list.
  await d.getByLabel("Search people").fill("mara");
  await expect(newHost.locator("option:not([value=''])")).toHaveText(["Mara Manager"]);
  await d.getByLabel("Search people").fill("");
  await newHost.selectOption({ label: "Ana Lopez" });
  await expect(d.getByRole("button", { name: "Check availability" })).toBeEnabled();
  await page.screenshot({ path: path.join(SHOTS, "change-host-dialog.png"), fullPage: true });

  await page.keyboard.press("Escape");
  await expect(d).toBeHidden();
  await expect(trigger(page)).toBeFocused();
});

test("a team admin sees only the active members of the page's team", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, `/bookings/${VIEW}`);
  await trigger(page).click();
  const newHost = dialog(page).getByLabel("New host");
  await expect(newHost.locator("option:not([value=''])")).toHaveText(["Ana Lopez"]);
  await expect(newHost.locator("optgroup")).toHaveCount(0);
});

test.describe("Enter in the search box", () => {
  // Until work package B replaces the swap service stub, the availability check answers 500.
  test.use({ allowedConsoleErrors: [new RegExp(`status of 500 .*/bookings/${VIEW}\\)`)] });

  test("does not send the form", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, `/bookings/${VIEW}`);
    await trigger(page).click();
    const d = dialog(page);
    await d.getByLabel("New host").selectOption({ label: "Ana Lopez" });
    const actions: string[] = [];
    page.on("request", (r) => {
      if (r.method() === "POST" && r.headers()["next-action"]) actions.push(r.url());
    });
    const search = d.getByLabel("Search people");
    await search.fill("car");
    await search.press("Enter");
    await expect(d).toBeVisible();
    await expect(d.getByLabel("New host")).toHaveValue(ANA);
    // Server actions run one at a time in order, so once the check's answer is shown, a form
    // that Enter had sent would already be counted.
    await d.getByRole("button", { name: "Check availability" }).click();
    await expect(d.getByText(/^(Availability could not be checked|Ana Lopez (is free|has conflicts|cannot take))/)).toBeVisible();
    expect(actions).toHaveLength(1);
    await expect(d.getByText("Reload the page and try again.")).toHaveCount(0);
  });
});

test("the button is disabled with the hint while an admin is signed in as someone", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, "/admin/users");
  await page.getByRole("button", { name: "Sign in as Ana Lopez" }).click();
  await page.waitForURL(/\/dashboard$/);
  await page.waitForLoadState("networkidle");
  await go(page, `/bookings/${VIEW}`);
  await expect(trigger(page)).toBeDisabled();
  await expect(page.getByText("Not available while signed in as someone else.").first()).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "change-host-impersonating.png"), fullPage: true });
  await page.getByRole("button", { name: "Return to admin" }).click();
  await page.waitForURL(/\/admin\/users$/);
});

test("@swap an admin assigns anyway: a reason is required, then the hosts card shows the change", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, `/bookings/${SWAP}`);
  await trigger(page).click();
  const d = dialog(page);
  await d.getByLabel("New host").selectOption({ label: "Ana Lopez" });
  await d.getByRole("button", { name: "Check availability" }).click();
  // The e2e app cannot reach Outlook, so the check reports that it could not check live.
  await expect(d.getByText("Ana Lopez has conflicts at this time")).toBeVisible();
  await expect(d.getByText("Could not check Outlook live; the last saved calendar was used")).toBeVisible();
  await expect(d.getByRole("button", { name: "Change host" })).toHaveCount(0);
  const reason = d.getByLabel("Reason for assigning anyway");
  await expect(reason).toBeVisible();
  await expect(d.getByText("Visible to admins only.")).toBeVisible();

  await d.getByRole("button", { name: "Assign anyway" }).click();
  await expect(d.getByText("Give a reason of 3 to 500 characters. Only admins can read it.").first()).toBeVisible();
  await reason.fill("Merchant asked for Ana.");
  await d.getByRole("button", { name: "Assign anyway" }).click();
  await expect(d).toBeHidden();
  const hosts = page.getByRole("region", { name: "Hosts and Outlook" });
  await expect(hosts).toContainText("Ana Lopez");
  await expect(hosts).toContainText("Removed from this booking");
  await page.screenshot({ path: path.join(SHOTS, "change-host-done.png"), fullPage: true });
});

test("@swap a team admin cannot assign anyway over time off", async ({ page }) => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    const [b] = await db<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${UNAVAILABLE}`;
    await db`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, note)
      values (${ANA}, ${new Date(b.start_at.getTime() - 3_600_000)}, ${new Date(b.end_at.getTime() + 3_600_000)}, false, 'America/New_York', 'change-host e2e')
    `;
  } finally {
    await db.end();
  }
  await signIn(page, USER!);
  await go(page, `/bookings/${UNAVAILABLE}`);
  await trigger(page).click();
  const d = dialog(page);
  await d.getByLabel("New host").selectOption({ label: "Ana Lopez" });
  await d.getByRole("button", { name: "Check availability" }).click();
  await expect(d.getByText("Unavailable (time off or out of office)")).toBeVisible();
  await expect(d.getByText("You cannot assign anyway over these conflicts. Choose someone else, or ask an admin.")).toBeVisible();
  await expect(d.getByRole("button", { name: "Assign anyway" })).toHaveCount(0);
  await expect(d.getByLabel("Reason for assigning anyway")).toHaveCount(0);
});
