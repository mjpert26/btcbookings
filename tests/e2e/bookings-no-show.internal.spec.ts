import type { Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, MARA_ID, SHOTS, USER, addSession, follow, go, removeSession, signIn } from "./internal-helpers";

/**
 * No-shows in lists and reports (spec 6.6): the bookings list No-show filter and badge for an
 * admin and for a team admin (no disputed option, no record-mode row), and /admin/no-shows for a
 * manager (read only) and not for an agent. Adds its own past bookings on Funding consultation,
 * hosted by Bob Smith, and removes them afterwards.
 */
test.skip(!USER || !ADMIN || !DB_URL, "E2E_USER_TOKEN, E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

const BOB = "33333333-3333-4333-8333-333333333333";
const PAGE_ID = "e1000000-0000-4000-8000-000000000003";
const IDS = {
  merchant: "b9000000-0000-4000-8000-000000000001",
  record: "b9000000-0000-4000-8000-000000000002",
  notify: "b9000000-0000-4000-8000-000000000003",
};

test.beforeAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    const rows: [string, string, number][] = [
      [IDS.merchant, "Nina Merchant", 1],
      [IDS.record, "Rhea Record", 2],
      [IDS.notify, "Noel Notify", 3],
    ];
    for (const [id, name, h] of rows) {
      await db`
        insert into app.bookings (id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
        values (${id}, ${PAGE_ID}, 'en', 'confirmed', date_trunc('hour', now()) - interval '2 days' + make_interval(hours => ${h}),
                date_trunc('hour', now()) - interval '2 days' + make_interval(hours => ${h}) + interval '30 minutes',
                ${name}, ${`${name.split(" ")[0].toLowerCase()}@example.com`}, 'America/New_York', 'teams', ${`e2e-no-show-${id}`})
      `;
      await db`
        insert into app.booking_hosts (booking_id, user_id, blocked_range, graph_event_id)
        select id, ${BOB}, tstzrange(start_at, end_at), 'AAMk-e2e' from app.bookings where id = ${id}
      `;
    }
    await db`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${IDS.merchant}, 'merchant', ${BOB}, 'host', 'web')`;
    await db`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode) values (${IDS.record}, 'rep', ${BOB}, 'system', 'system', 'record')`;
    await db`
      insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by)
      values (${IDS.notify}, 'rep', ${BOB}, 'system', 'system', 'notify', now(), ${BOB})
    `;
    await db`
      insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, reason)
      values (${IDS.merchant}, 1, now(), now(), ${BOB}, 'record', 'merchant_no_show', null),
             (${IDS.record}, 1, now(), now(), ${BOB}, 'record', 'rep_no_show', null),
             (${IDS.notify}, 1, now(), now(), ${BOB}, 'notify', 'rep_no_show', null)
    `;
  } finally {
    await db.end();
  }
});

test.afterAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.bookings where id = any(${Object.values(IDS)}::uuid[])`;
  } finally {
    await db.end();
  }
});

const row = (page: Page, name: string) => page.getByRole("row", { name: new RegExp(name) });
const noShowSelect = (page: Page) => page.getByLabel("No-show", { exact: true });

test("an admin filters the past bookings by rep no-show and sees the badges", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, "/bookings?tab=past");
  await expect(noShowSelect(page).locator("option")).toHaveText(["All bookings", "Any no-show", "Merchant no-show", "Rep no-show", "Rep no-show disputed", "No no-show"]);
  await expect(row(page, "Nina Merchant")).toContainText("No-show");
  await expect(row(page, "Rhea Record")).toContainText("No-show: Rep no-show (shadow record)");
  await expect(row(page, "Rhea Record").locator('[title="Rep no-show (shadow record)"]')).toBeVisible();

  await noShowSelect(page).selectOption("rep");
  await page.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/noShow=rep/);
  // The filter form submits with GET, a full page load: wait for it to hydrate before the
  // screenshot, which sets inline styles on inputs that React would report as a mismatch.
  await page.waitForLoadState("networkidle");
  await expect(row(page, "Rhea Record")).toBeVisible();
  await expect(row(page, "Noel Notify")).toBeVisible();
  await expect(row(page, "Nina Merchant")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Upcoming" })).toHaveAttribute("href", /noShow=rep/);
  await page.screenshot({ path: path.join(SHOTS, "bookings-no-show-admin.png"), fullPage: true });
});

test("a team admin gets no disputed option and never sees a record-mode row", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, "/bookings?tab=past");
  await expect(noShowSelect(page).locator("option")).toHaveText(["All bookings", "Any no-show", "Merchant no-show", "Rep no-show", "No no-show"]);
  await expect(row(page, "Rhea Record")).toBeVisible();
  await expect(row(page, "Rhea Record")).not.toContainText("No-show");
  await expect(row(page, "Noel Notify")).toContainText("No-show");
  await go(page, "/bookings?tab=past&noShow=rep");
  await expect(row(page, "Noel Notify")).toBeVisible();
  await expect(row(page, "Rhea Record")).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, "bookings-no-show-team-admin.png"), fullPage: true });
});

test("a manager opens the no-show report from the nav, read only, and follows a rep to the bookings list", async ({ page }) => {
  const token = `no-show-manager-${Date.now()}`;
  await addSession(token, MARA_ID);
  try {
    await signIn(page, token);
    await go(page, "/dashboard");
    await follow(page, page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "No-shows" }), /\/admin\/no-shows$/);
    await expect(page.getByRole("heading", { level: 1, name: "No-shows" })).toBeVisible();
    const report = page.getByRole("table", { name: /^No-shows per rep/ });
    await expect(report.getByRole("row", { name: /^Bob Smith/ })).toBeVisible();
    await expect(page.getByRole("main").getByRole("button")).toHaveText(["Apply"]);
    await page.screenshot({ path: path.join(SHOTS, "no-show-report-manager.png"), fullPage: true });

    await follow(page, report.getByRole("link", { name: "Bob Smith" }), /\/bookings\?tab=past&.*host=/);
    await expect(page.getByRole("list", { name: "More filters" })).toContainText("Primary host: Bob Smith");
    await expect(row(page, "Noel Notify")).toBeVisible();
  } finally {
    await removeSession(token);
  }
});

test("an agent has no No-shows item and cannot open the report", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, "/dashboard");
  await expect(page.getByRole("link", { name: "No-shows" })).toHaveCount(0);
  await page.goto("/admin/no-shows");
  await page.waitForURL(/\/dashboard\?error=forbidden/);
});
