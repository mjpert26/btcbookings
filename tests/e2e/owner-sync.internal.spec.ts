import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, go, signIn } from "./internal-helpers";

/**
 * Salesforce owner sync (spec 3.2, 3.6, 3.7): the per-page setting, the Salesforce user dialog on
 * Admin > Users, the Salesforce jobs kind filter and "Re-sync Salesforce owner" on the booking
 * page. Uses the seeded page e1...03 and booking b1...02, and undoes every change it makes.
 */
test.skip(!ADMIN || !DB_URL, "E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

const PAGE = "e1000000-0000-4000-8000-000000000003";
const BOOKING = "b1000000-0000-4000-8000-000000000002";
const CARLA = "44444444-4444-4444-8444-444444444444";
const LEAD = "00Q5e00000AbCdEEAV";
const LABEL = "Change the Salesforce Lead owner when the host changes";

const db = () => postgres(DB_URL!, { max: 1, onnotice: () => {} });

test.beforeAll(async () => {
  const sql = db();
  try {
    await sql`
      insert into app.jobs (kind, payload, booking_id, status, idempotency_key, result)
      values ('sf_lead_owner_sync', ${sql.json({ bookingId: BOOKING, trigger: "swap", requestId: "8a1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10" })},
              ${BOOKING}, 'succeeded', 'e2e-owner-sync-1',
              ${sql.json({ trigger: "swap", requestId: "8a1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10", status: "skipped", reason: "hot_lead", taskMoved: 0 })})
    `;
  } finally {
    await sql.end();
  }
});

test.afterAll(async () => {
  const sql = db();
  try {
    await sql`delete from app.jobs where kind = 'sf_lead_owner_sync' and booking_id = ${BOOKING}`;
    await sql`delete from app.salesforce_user_links where user_id = ${CARLA}`;
    await sql`update app.event_type_sf_settings set sync_owner_on_host_change = false, owner_mode = 'assigned_host' where event_type_id = ${PAGE}`;
    await sql`update app.bookings set sf_lead_id = null where id = ${BOOKING}`;
    await sql`delete from app.integration_settings where key = 'SF_LEAD_OWNER_SYNC'`;
  } finally {
    await sql.end();
  }
});

test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

test("the per-page owner sync setting shows only for Assigned host and saves", async ({ page }) => {
  await go(page, `/admin/event-types/${PAGE}/salesforce`);
  const setting = page.getByRole("switch", { name: LABEL });
  await expect(setting).toBeVisible();
  await expect(setting).toHaveAttribute("aria-checked", "false");
  await expect(page.getByText("Owner sync is turned off for every page (SF_LEAD_OWNER_SYNC in Admin > Settings)")).toBeVisible();

  await page.getByRole("radio", { name: /A fixed User or Queue/ }).check();
  await expect(page.getByRole("switch", { name: LABEL })).toHaveCount(0);
  await page.getByRole("radio", { name: /Assigned host/ }).check();

  await page.getByRole("switch", { name: LABEL }).click();
  await page.getByRole("button", { name: "Save Salesforce settings" }).click();
  await expect(page.getByText(/^Saved\./).first()).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "owner-sync-page-setting.png"), fullPage: true });

  await go(page, "/admin/salesforce/lead-routing");
  await expect(page.getByText("1 page changes the Lead owner when the host changes")).toBeVisible();
  await expect(page.getByText("SF_LEAD_OWNER_SYNC is off")).toBeVisible();
});

test("an admin sets and clears a Salesforce user override", async ({ page }) => {
  await go(page, "/admin/users");
  await page.getByRole("button", { name: "More actions for Carla Diaz" }).click();
  await page.getByRole("menuitem", { name: "Salesforce user…" }).click();
  const dialog = page.getByRole("dialog", { name: "Salesforce user for Carla Diaz" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Salesforce User Id").fill("005Vy00000TpHNt");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Carla Diaz now uses Salesforce user 005Vy00000TpHNtIAN.").first()).toBeVisible();
  await go(page, "/admin/users");
  const row = page.getByRole("row", { name: /Carla Diaz/ });
  await expect(row.getByText("Salesforce user set")).toBeVisible();

  await page.getByRole("button", { name: "More actions for Carla Diaz" }).click();
  await page.getByRole("menuitem", { name: "Salesforce user…" }).click();
  await expect(dialog.getByLabel("Salesforce User Id")).toHaveValue("005Vy00000TpHNtIAN");
  await dialog.getByRole("button", { name: "Clear override" }).click();
  await expect(page.getByText(/Carla Diaz's Salesforce user override is cleared/).first()).toBeVisible();
  await go(page, "/admin/users");
  await expect(page.getByRole("row", { name: /Carla Diaz/ }).getByText("Salesforce user set")).toHaveCount(0);
});

test("Salesforce jobs filter by kind and show owner sync outcomes", async ({ page }) => {
  await go(page, "/admin/salesforce/jobs");
  const filter = page.getByRole("form", { name: "Filter jobs" });
  await filter.getByLabel("Kind").selectOption("sf_lead_owner_sync");
  await filter.getByRole("button", { name: "Apply" }).click();
  await page.waitForURL(/kind=sf_lead_owner_sync/);
  // Let the new page hydrate before the screenshot below touches its inputs.
  await page.waitForLoadState("networkidle");
  const table = page.getByRole("table", { name: "Salesforce lead jobs" });
  await expect(table.getByText("Skipped: The Lead is a Hot Lead (hot_lead)")).toBeVisible();
  await expect(table.getByText("Owner sync").first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Retry dead jobs in bulk" })).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "owner-sync-jobs.png"), fullPage: true });
});

test("an admin re-syncs the Salesforce owner from the booking page", async ({ page }) => {
  const sql = db();
  try {
    await sql`update app.bookings set sf_lead_id = ${LEAD} where id = ${BOOKING}`;
    await sql`update app.event_type_sf_settings set owner_mode = 'assigned_host', sync_owner_on_host_change = true where event_type_id = ${PAGE}`;
    await sql`
      insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'on')
      on conflict (key) do update set value_plain = 'on'
    `;
  } finally {
    await sql.end();
  }
  await go(page, `/bookings/${BOOKING}`);
  const lines = page.getByRole("group", { name: "Salesforce owner sync" });
  await expect(lines.getByText("Not changed: The Lead is a Hot Lead")).toBeVisible();
  await lines.getByRole("button", { name: "Re-sync Salesforce owner" }).click();
  const dialog = page.getByRole("dialog", { name: "Re-sync Salesforce owner" });
  await expect(dialog.getByText("Last owner sync:")).toBeVisible();
  // The override is offered only after owner_changed_elsewhere.
  await expect(dialog.getByRole("checkbox", { name: "Override the Salesforce owner change" })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, "owner-sync-resync-dialog.png"), fullPage: true });
  await dialog.getByRole("button", { name: "Re-sync" }).click();
  await expect(page.getByText("Re-sync queued. The Salesforce Lead owner is updated within a few minutes.").first()).toBeVisible();
  await go(page, `/bookings/${BOOKING}`);
  await expect(page.getByRole("group", { name: "Salesforce owner sync" }).getByText("An owner sync is waiting to run.")).toBeVisible();
});
