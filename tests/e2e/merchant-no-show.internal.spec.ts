import { randomUUID } from "node:crypto";
import path from "node:path";
import type { Page } from "@playwright/test";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, USER, go, signIn } from "./internal-helpers";

/**
 * Merchant no-shows and cancellation after the start on the booking page (spec 6.6, 6.8):
 * "Mark merchant no-show" appears for the host only once the meeting has started, and can be
 * undone; after the start the host has no Cancel, and an admin's Cancel needs a reason.
 * Bookings are added to Ana Lopez's Intro call page (tests/e2e/internal-seed.sql) and removed
 * afterwards.
 */
test.skip(!USER || !ADMIN || !DB_URL, "E2E_USER_TOKEN, E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

const ANA = "22222222-2222-4222-8222-222222222222";
const BOB = "33333333-3333-4333-8333-333333333333";
const INTRO_CALL = "e1000000-0000-4000-8000-000000000001";
// New ids on every run, so a rerun on the same database starts with an empty booking history.
const STARTED = randomUUID();
const UPCOMING = randomUUID();
const ADMIN_CANCEL = randomUUID();
const IDS = [STARTED, UPCOMING, ADMIN_CANCEL];

test.beforeAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.bookings where id = any(${IDS}::uuid[])`;
    // Meetings in progress or ahead (Cancel is offered until the end). Bob hosts the admin's one
    // so it does not overlap Ana's.
    const rows: [string, string, string, string, string][] = [
      [STARTED, "Morgan Merchant", "-20 minutes", "+10 minutes", ANA],
      [UPCOMING, "Uma Upcoming", "+5 days", "+5 days 30 minutes", ANA],
      [ADMIN_CANCEL, "Casey Cancel", "-10 minutes", "+20 minutes", BOB],
    ];
    for (const [id, name, start, end, host] of rows) {
      await db`
        insert into app.bookings (id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
        values (${id}, ${INTRO_CALL}, 'en', 'confirmed', now() + ${start}::interval, now() + ${end}::interval, ${name}, 'merchant@example.com', 'America/New_York', 'teams', ${`mns-${id}`})
      `;
      await db`
        insert into app.booking_hosts (booking_id, user_id, blocked_range)
        select id, ${host}, tstzrange(start_at, end_at) from app.bookings where id = ${id}
      `;
    }
  } finally {
    await db.end();
  }
});

test.afterAll(async () => {
  const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    await db`delete from app.bookings where id = any(${IDS}::uuid[])`;
  } finally {
    await db.end();
  }
});

const main = (page: Page) => page.getByRole("main");

test("a host marks a merchant no-show once the meeting has started, and undoes it", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, `/bookings/${STARTED}`);
  await expect(page.getByRole("heading", { level: 1, name: "Morgan Merchant" })).toBeVisible();

  await main(page).getByRole("button", { name: "Mark merchant no-show" }).click();
  const mark = page.getByRole("dialog", { name: "Mark the merchant as a no-show?" });
  await mark.getByLabel("Note (optional)").fill("Called twice, no answer");
  await mark.getByRole("button", { name: "Mark no-show" }).click();
  await expect(main(page).getByText(/^Merchant no-show, marked by Ana Lopez on /)).toBeVisible();
  await expect(main(page).getByText("Note: Called twice, no answer")).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "merchant-no-show-marked.png"), fullPage: true });

  await main(page).getByRole("button", { name: "Undo", exact: true }).click();
  const undo = page.getByRole("dialog", { name: "Undo the merchant no-show?" });
  await undo.getByRole("button", { name: "Undo no-show" }).click();
  await expect(main(page).getByRole("button", { name: "Mark merchant no-show" })).toBeVisible();
  await expect(main(page).getByText(/^Merchant no-show, marked by/)).toHaveCount(0);
});

test("before the start the host has Cancel but no Mark merchant no-show", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, `/bookings/${UPCOMING}`);
  await expect(page.getByRole("heading", { level: 1, name: "Uma Upcoming" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel booking" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Mark merchant no-show" })).toHaveCount(0);
});

test("after the start the host has no Cancel", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, `/bookings/${STARTED}`);
  await expect(page.getByRole("heading", { level: 1, name: "Morgan Merchant" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel booking" })).toHaveCount(0);
});

test("an admin cancels after the start only with a reason", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, `/bookings/${ADMIN_CANCEL}`);
  await page.getByRole("button", { name: "Cancel booking" }).click();
  const dialog = page.getByRole("dialog", { name: "Cancel this booking?" });
  await expect(dialog).toContainText("This meeting has started.");
  const reason = dialog.getByRole("textbox", { name: "Reason" });
  await expect(reason).toHaveAttribute("required", "");
  await expect(reason).toHaveAttribute("minlength", "3");
  // Without a reason the server refuses and marks the field.
  await dialog.getByRole("button", { name: "Cancel booking" }).click();
  await expect(dialog).toContainText("This meeting has started. Cancelling it needs a reason of at least 3 characters.");
  await expect(dialog).toContainText("Enter a reason of at least 3 characters.");
  await expect(reason).toHaveAttribute("aria-invalid", "true");
  await page.screenshot({ path: path.join(SHOTS, "cancel-after-start-admin.png"), fullPage: true });

  await reason.fill("Merchant called to cancel");
  await dialog.getByRole("button", { name: "Cancel booking" }).click();
  await expect(main(page).getByRole("paragraph").filter({ hasText: /^Cancelled$/ })).toBeVisible();
  await expect(main(page)).toContainText("Reason: Merchant called to cancel");
});
