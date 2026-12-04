import type { Page } from "@playwright/test";
import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, SHOTS, USER, follow, go, signIn, visit } from "./internal-helpers";

/**
 * Smoke tests for the internal (employee and admin) UI.
 *
 * Requirements: the app is running and its database contains two sessions whose raw
 * tokens are given in E2E_USER_TOKEN (a regular user who is a team admin of at least one
 * team) and E2E_ADMIN_TOKEN (a global admin). The tests are skipped when either is unset.
 * The interaction tests change data, so run them against a disposable database.
 *
 * E2E_SHOT_DIR (default test-results/shots) receives a full-page screenshot per page.
 * E2E_INTERNAL_DATABASE_URL (optional) is the app's database; the tests that change data
 * directly (ending a Sign in as early) are skipped without it.
 * Every test also fails on browser console errors, such as hydration mismatches (fixtures.ts).
 * Shared helpers are in internal-helpers.ts; more specs are in *.internal.spec.ts.
 */

test.skip(!USER || !ADMIN, "E2E_USER_TOKEN and E2E_ADMIN_TOKEN are required");

test.describe("signed out", () => {
  test("sign-in page and error codes", async ({ page }) => {
    await visit(page, "/login", "login");
    await expect(page.getByRole("link", { name: "Sign in with Microsoft" })).toHaveAttribute("href", /\/api\/auth\/login\?returnTo=/);
    await visit(page, "/login?error=not_allowed", "login-error");
    await expect(page.getByRole("alert").filter({ hasText: "This account cannot sign in" })).toBeVisible();
    await visit(page, "/login?signedOut=1", "login-signed-out");
    await expect(page.getByRole("status").filter({ hasText: "signed out" })).toBeVisible();
  });

  test("protected pages redirect to sign-in", async ({ page }) => {
    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/login/);
  });
});

test.describe("regular user", () => {
  test.beforeEach(async ({ page }) => signIn(page, USER!));

  const pages: [string, string][] = [
    ["/dashboard", "user-dashboard"],
    ["/bookings", "user-bookings"],
    ["/bookings?tab=past", "user-bookings-past"],
    ["/event-types", "user-event-types"],
    ["/availability", "user-availability"],
    ["/teams", "user-teams"],
  ];
  for (const [url, shot] of pages) {
    test(`renders ${url}`, async ({ page }) => visit(page, url, shot));
  }

  test("admin pages are not reachable", async ({ page }) => {
    await page.goto("/admin");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Admin" })).toHaveCount(0);
  });

  test("Integrations is not offered or reachable, and connecting an app is refused", async ({ page }) => {
    await go(page, "/dashboard");
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    // API keys and apps (Settings > Integrations) is in the account menu, for admins only.
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    // OAuth consent for an MCP client: a plain refusal, with nothing to approve.
    await go(page, "/oauth/authorize");
    await expect(page.getByRole("alert").filter({ hasText: "Only admins can connect apps to BTC Scheduler." })).toBeVisible();
    await expect(page.getByRole("button", { name: "Allow access" })).toHaveCount(0);
  });

  test("detail pages", async ({ page }) => {
    await go(page, "/bookings");
    await follow(page, page.getByRole("table").getByRole("link").first(), /\/bookings\/[0-9a-f-]{36}/);
    await visit(page, page.url(), "user-booking-detail");
    await expect(page.getByText("Salesforce lead")).toHaveCount(0);
  });

  test("availability validation and overrides", async ({ page }) => {
    await go(page, "/availability");
    await page.getByLabel("Monday interval 1 end").fill("08:00");
    await expect(page.getByText("Start time must be before end time").first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Save weekly hours" })).toBeDisabled();
    await page.getByLabel("Monday interval 1 end").fill("17:00");
    await page.getByRole("button", { name: "Save weekly hours" }).click();
    await expect(page.getByText("Weekly hours saved.")).toBeVisible();

    const date = new Date(Date.now() + 10 * 86400_000).toISOString().slice(0, 10);
    await page.locator('input[name="date"]').fill(date);
    await page.getByRole("button", { name: "Add override" }).click();
    await expect(page.getByText("Marked unavailable for that date.")).toBeVisible();

    await page.getByRole("button", { name: "Save preferences" }).click();
    await expect(page.getByText("Booking preferences saved.")).toBeVisible();
  });

  test("booking pages are read-only: cards with copy links, no New button, no editor", async ({ page }) => {
    await go(page, "/event-types");
    const main = page.getByRole("main");
    await expect(main.getByRole("link", { name: /New (team )?booking page|Create booking page/ })).toHaveCount(0);
    const card = (name: string) => main.getByRole("listitem").filter({ has: page.getByRole("heading", { name }) });
    const origin = new URL(page.url()).origin;
    // Her own page: name, durations and location, with copy buttons and View page as its only link.
    await expect(card("Intro call")).toContainText("15 min / 30 min · Microsoft Teams");
    await expect(card("Intro call")).toContainText("Personal");
    await expect(card("Intro call").getByRole("button", { name: "Copy link" })).toBeVisible();
    await expect(card("Intro call").getByRole("button", { name: "Copy Spanish link" })).toBeVisible();
    await expect(card("Intro call").getByRole("link")).toHaveCount(1);
    await expect(card("Intro call").getByRole("link", { name: /View page/ })).toHaveAttribute("href", `${origin}/ana-lopez/intro-call`);
    // A page of the team she administers is read-only too.
    await expect(card("Funding consultation")).toContainText("Team: Funding Advisors");
    await expect(card("Funding consultation").getByRole("button", { name: "Copy link" })).toBeVisible();
    await expect(card("Funding consultation").getByRole("link")).toHaveCount(1);
    await expect(card("Funding consultation").getByRole("link", { name: /View page/ })).toHaveAttribute("href", `${origin}/t/funding-advisors/consultation`);
    await page.screenshot({ path: path.join(SHOTS, "user-event-types-read-only.png"), fullPage: true });

    // The editor pages send her back to the list with a notice.
    for (const url of [
      "/event-types/new",
      "/event-types/new?team=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "/event-types/e1000000-0000-4000-8000-000000000001",
      "/event-types/e1000000-0000-4000-8000-000000000001/variants",
      "/event-types/e1000000-0000-4000-8000-000000000003",
    ]) {
      await go(page, url);
      await expect(page, url).toHaveURL(/\/event-types\?notice=admins_only$/);
      await expect(page.getByRole("status").filter({ hasText: "Only admins can create or change booking pages." })).toBeVisible();
    }

    // No way in from the dashboard or the team page either.
    await go(page, "/dashboard");
    await expect(page.getByRole("link", { name: "New booking page" })).toHaveCount(0);
    await go(page, "/teams/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    await expect(page.getByRole("link", { name: "New team booking page" })).toHaveCount(0);
    await expect(main.getByRole("link", { name: "Funding consultation" })).toHaveCount(0);
  });

  test("team admin can pause and unpause a manual member; queue members are sync-managed", async ({ page }) => {
    await go(page, "/teams");
    await follow(page, page.getByRole("main").getByRole("link", { name: "Funding Advisors" }), /\/teams\/[0-9a-f-]{36}$/);
    await visit(page, page.url(), "user-team-admin");
    await expect(page.getByText("Skipped by round-robin until reconnected").first()).toBeVisible();
    // Bob is a queue member: team admins cannot pause him (global admins can).
    await expect(page.getByRole("button", { name: "Pause Bob Smith" })).toHaveCount(0);
    await page.getByRole("button", { name: "Pause Carla Diaz" }).click();
    await expect(page.getByText("Member paused.")).toBeVisible();
    await page.getByRole("button", { name: "Unpause Carla Diaz" }).click();
    await expect(page.getByText(/Member is active again|pending onboarding/)).toBeVisible();
    // The pause and unpause are written as admin membership events.
    await expect(page.getByRole("table", { name: "Membership events" }).getByText("admin").first()).toBeVisible();
  });

  test("team admin removes a manual member; queue members have no remove button", async ({ page }) => {
    await go(page, "/teams");
    await follow(page, page.getByRole("main").getByRole("link", { name: "Funding Advisors" }), /\/teams\/[0-9a-f-]{36}$/);
    await expect(page.getByRole("button", { name: "Remove Bob Smith" })).toHaveCount(0);
    await page.getByRole("button", { name: "Remove Carla Diaz" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Remove Carla Diaz from the team?");
    await dialog.getByRole("button", { name: "Remove member" }).click();
    await expect(page.getByText("Member removed from the team.")).toBeVisible();
    await expect(page.getByRole("table", { name: "Team members" }).getByText("carla.diaz@bigthinkcapital.com")).toHaveCount(0);
  });

  test("host can cancel a booking", async ({ page }) => {
    await go(page, "/bookings");
    await follow(page, page.getByRole("table").getByRole("link").first(), /\/bookings\/[0-9a-f-]{36}/);
    await page.getByRole("button", { name: "Cancel booking" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await page.getByRole("button", { name: "Cancel booking" }).click();
    await dialog.getByLabel("Reason (optional)").fill("Rescheduling with the client by phone.");
    await dialog.getByRole("button", { name: "Cancel booking" }).click();
    // The page re-renders as cancelled, which removes the dialog and the cancel button.
    await expect(page.getByText(/Cancelled by host/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel booking" })).toHaveCount(0);
  });
});

test.describe("admin", () => {
  test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

  const pages: [string, string][] = [
    ["/dashboard", "admin-dashboard"],
    ["/admin", "admin-overview"],
    ["/admin/users", "admin-users"],
    ["/admin/audit", "admin-audit"],
    ["/admin/salesforce/jobs", "admin-sf-jobs"],
    ["/event-types", "admin-event-types"],
    ["/event-types/new", "admin-event-type-new"],
    ["/bookings", "admin-bookings"],
  ];
  for (const [url, shot] of pages) {
    test(`renders ${url}`, async ({ page }) => visit(page, url, shot));
  }

  test("integrations: the account menu link, and an API key created and revoked", async ({ page }) => {
    await go(page, "/dashboard");
    // The sidebar's Integrations is Admin > Integrations; the admin's own keys are in the account menu.
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await page.getByRole("button", { name: /Account menu/ }).click();
    await follow(page, page.getByRole("menuitem", { name: "API keys and apps" }), /\/settings\/integrations$/);
    await visit(page, page.url(), "admin-settings-integrations");
    await page.getByLabel("Key name").fill("E2E workflows");
    await page.getByRole("button", { name: "Create API key" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Copy this key now." })).toContainText("btc_pat_");
    const row = page.getByRole("table", { name: "Your API keys" }).getByRole("row", { name: /E2E workflows/ });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Revoke" }).click();
    await expect(page.getByRole("row", { name: /E2E workflows/ })).toHaveCount(0);
  });

  test("edits an agent's page from the list; the page shows both public links", async ({ page }) => {
    await go(page, "/event-types");
    await expect(page.getByRole("main").getByRole("link", { name: "New booking page" })).toBeVisible();
    const ana = page.getByRole("region", { name: /Ana Lopez/ });
    await follow(page, ana.getByRole("link", { name: "Intro call", exact: true }), /\/event-types\/e1000000-0000-4000-8000-000000000001$/);
    await visit(page, page.url(), "admin-event-type-edit");

    const links = page.getByRole("region", { name: "Public links" });
    await expect(links).toContainText(`${process.env.E2E_APP_BASE_URL ?? "http://localhost:3100"}/ana-lopez/intro-call`);
    await expect(links).toContainText("/ana-lopez/intro-call/es");
    await expect(links.getByRole("button", { name: "Copy English link" })).toBeVisible();
    await expect(links.getByRole("button", { name: "Copy Spanish link" })).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "admin-event-type-links.png"), fullPage: false });

    await page.getByLabel("Buffer after (min)").fill("5");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Booking page saved.")).toBeVisible();
    await page.reload();
    await expect(page.getByLabel("Buffer after (min)")).toHaveValue("5");
  });

  test("creates a page for an agent with a question, then a Spanish variant", async ({ page }) => {
    const slug = `e2e-${Date.now().toString(36)}`;
    await go(page, "/event-types/new");
    await page.getByRole("button", { name: "Create booking page" }).click();
    await expect(page.getByText("Enter a name.")).toBeVisible();

    await page.getByLabel("Owner").selectOption({ label: "User: Ana Lopez (ana.lopez@bigthinkcapital.com)" });
    await page.locator('input[name="name"]').fill("E2E consultation");
    await page.getByLabel("URL slug").fill(slug);
    await page.getByRole("button", { name: "+ Add question" }).click();
    await page.getByLabel("Label (English)").first().fill("Company name");
    await page.getByLabel("Label (Spanish)").first().fill("Nombre de la empresa");
    await page.getByRole("button", { name: "Create booking page" }).click();
    await page.waitForURL(/\/event-types\/[0-9a-f-]{36}\?created=1/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByText("Booking page created")).toBeVisible();
    await expect(page.getByLabel("Key (used in Salesforce mapping)")).toHaveValue("company_name");
    // The page is Ana's.
    await expect(page.getByRole("region", { name: "Public links" })).toContainText(`/ana-lopez/${slug}`);

    await page.getByRole("button", { name: "Add Spanish variant" }).click();
    await page.waitForURL(/\/variants\?created=1/);
    await page.waitForLoadState("networkidle");
    await visit(page, page.url(), "admin-variants");
    await expect(page.getByText("Inherited").first()).toBeVisible();
    await page.getByRole("switch", { name: "Override Location" }).click();
    await expect(page.getByText("Location is now overridden on the variant.")).toBeVisible();
    await expect(page.getByText("Overridden").first()).toBeVisible();
  });

  test("team sync: validation, link queue, resolve alert", async ({ page }) => {
    await go(page, "/admin");
    await follow(page, page.getByRole("row", { name: /Funding Advisors/ }).getByRole("link", { name: /^Queues/ }), /\/sync$/);
    await visit(page, page.url(), "admin-team-sync");
    await page.getByLabel("Queue ID").fill("00X123");
    await page.getByRole("button", { name: "Link queue" }).click();
    await expect(page.getByText("Queue IDs start with 00G")).toBeVisible();
    await page.getByLabel("Queue ID").fill("00GVy00000TRvHdMAL");
    await page.getByRole("button", { name: "Link queue" }).click();
    await expect(page.getByText("Queue linked.")).toBeVisible();
    await expect(page.getByText("00GVy00000TRvHdMAL", { exact: true }).first()).toBeVisible();
    // A blocked mass removal can be approved for the next snapshot.
    await page.getByRole("button", { name: "Approve mass removal" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Approve the blocked removals?");
    await page.screenshot({ path: path.join(SHOTS, "admin-team-sync-approve.png"), fullPage: false });
    await dialog.getByRole("button", { name: "Approve and resolve" }).click();
    await expect(page.getByText(/Alert resolved\. The next queue snapshot within 30 minutes/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Approve mass removal" })).toHaveCount(0);
    // Without N8N_SIGNING_SECRET the backend refuses to call n8n and says why.
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByText(/N8N_SIGNING_SECRET|n8n could not be reached|n8n did not accept|Sync requested/)).toBeVisible();
  });

  test("create a team", async ({ page }) => {
    await go(page, "/admin");
    await follow(page, page.getByRole("link", { name: "New team" }), /\/admin\/teams\/new$/);
    await visit(page, page.url(), "admin-team-new");
    await page.getByRole("button", { name: "Create team" }).click();
    await expect(page.getByText("Enter a name.")).toBeVisible();
    const name = `E2E Team ${Date.now().toString(36)}`;
    await page.getByLabel("Team name").fill(name);
    await expect(page.getByLabel("URL slug")).toHaveValue(/^e2e-team-/);
    await page.getByRole("button", { name: "Create team" }).click();
    await page.waitForURL(/\/teams\/[0-9a-f-]{36}\?created=1$/);
    await expect(page.getByText("Team created")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name })).toBeVisible();
    await page.getByLabel("Add member by email").fill("new.person@bigthinkcapital.com");
    await page.getByRole("button", { name: "Add member" }).click();
    await expect(page.getByText(/new\.person@bigthinkcapital\.com added/)).toBeVisible();
  });

  test("team slack: dry run, preview", async ({ page }) => {
    await go(page, "/admin");
    await follow(page, page.getByRole("row", { name: /Funding Advisors/ }).getByRole("link", { name: /^Slack/ }), /\/slack$/);
    await visit(page, page.url(), "admin-team-slack");
    await expect(page.getByText("DRY RUN").first()).toBeVisible();
    await expect(page.getByText("/invite @BTC Scheduler")).toBeVisible();
    await follow(page, page.getByRole("link", { name: /^Preview/ }).first(), /preview=/);
    // The preview reads the channel's real members from Slack; without a bot token it says so.
    const preview = page.getByRole("region", { name: /^Preview for/ });
    await expect(preview).toBeVisible();
    await expect(preview.getByText(/Would add|Slack is not configured/).first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "admin-team-slack-preview.png"), fullPage: true });
    await page.getByRole("button", { name: "Check health" }).first().click();
    await expect(page.getByText(/Channel is healthy|Slack is not configured|The bot is not in this channel|Slack reported|Slack did not confirm/).first()).toBeVisible();
    await page.getByRole("switch", { name: /Dry run for/ }).first().click();
    await expect(page.getByText("Dry run is off.")).toBeVisible();
  });

  test("salesforce settings and job retry", async ({ page }) => {
    await go(page, "/event-types/e1000000-0000-4000-8000-000000000003");
    await follow(page, page.getByRole("link", { name: "Salesforce settings" }), /\/salesforce$/);
    await visit(page, page.url(), "admin-sf-settings");
    await page.getByLabel("Lead source (ISO)").fill("bad");
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText("Account IDs start with 001")).toBeVisible();
    await page.getByLabel("Lead source (ISO)").fill("0015e00000AbCdEAAV");
    const task = page.getByRole("switch", { name: "Create a Meeting Booked Task" });
    await expect(task).toHaveAttribute("aria-checked", "false");
    await task.click();
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("switch", { name: "Create a Meeting Booked Task" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("switch", { name: "Create a Meeting Booked note" })).toHaveAttribute("aria-checked", "false");

    await go(page, "/admin/salesforce/jobs?status=problem");
    await page.getByText("8 attempts").first().click();
    await expect(page.getByText("HTTP 502").first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "admin-sf-jobs-history.png"), fullPage: true });
    // The row's own Retry button, not the bulk "Retry all ... failed jobs" button above the table.
    const retry = page.getByRole("button", { name: "Retry", exact: true });
    if (await retry.count()) {
      await retry.first().click();
      await expect(page.getByText("Job queued for retry.")).toBeVisible();
    }
  });

  test("salesforce partner extras", async ({ page }) => {
    await go(page, "/admin/event-types/e1000000-0000-4000-8000-000000000003/salesforce");
    await expect(page.getByRole("group", { name: "Partner extras" })).toBeVisible();
    await page.getByLabel("Lead source (ISO)").fill("0015e00000AbCdEAAV");
    const notify = page.getByRole("switch", { name: "Email the partner when a new Lead is created" });
    await expect(notify).toHaveAttribute("aria-checked", "false");
    await notify.click();
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText("Add at least one partner recipient.")).toBeVisible();

    await page.getByLabel("Partner recipients").fill("Partner@Example.com\nops@example.com");
    await page.getByLabel("BCC (optional)").fill("audit@example.com, ops@example.com");
    await page.getByLabel("Reply-To (optional)").fill("not-an-address");
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText("Enter a valid email address.")).toBeVisible();
    await page.getByLabel("Reply-To (optional)").fill("reply@example.com");
    await page.getByRole("switch", { name: "Check for duplicates and email the partner" }).click();
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();

    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("switch", { name: "Email the partner when a new Lead is created" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("switch", { name: "Check for duplicates and email the partner" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("switch", { name: "Log skipped converted Leads in Salesforce" })).toHaveAttribute("aria-checked", "false");
    // Lowercased, and the To address removed from BCC.
    await expect(page.getByLabel("Partner recipients")).toHaveValue("partner@example.com\nops@example.com");
    await expect(page.getByLabel("BCC (optional)")).toHaveValue("audit@example.com");
    await expect(page.getByLabel("Reply-To (optional)")).toHaveValue("reply@example.com");
    await page.screenshot({ path: path.join(SHOTS, "admin-sf-partner-extras.png"), fullPage: true });

    await go(page, "/admin/salesforce/lead-routing");
    await expect(page.getByText("Partner email").first()).toBeVisible();
    await expect(page.getByText("Duplicate check").first()).toBeVisible();

    // The lead job result shows what the duplicate check found and the partner email it queued.
    await go(page, "/admin/salesforce/jobs?status=succeeded");
    const result = page.getByRole("list", { name: "Job result" }).first();
    await expect(result).toContainText("Duplicate check: Lead without a note within 3 days (00Q5e00000XyZaBEAV, last note 21 days ago, matched by email)");
    await expect(result).toContainText("Duplicate notice: queued (Lead Accepted)");
  });

  test("salesforce partner extras follow the lead mode", async ({ page }) => {
    // Runs after "salesforce partner extras", which saved the ISO, both email options and recipients.
    await go(page, "/admin/event-types/e1000000-0000-4000-8000-000000000003/salesforce");
    const log = page.getByRole("switch", { name: "Log skipped converted Leads in Salesforce" });
    const meetingBookedHint = page.getByText("Not used with Update the invitee's Lead only: no Lead is created, so this email is never sent.");
    await log.click();
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();

    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(meetingBookedHint).toHaveCount(0);
    // Update only never creates a Lead, so Meeting Booked cannot be sent. The switch stays
    // usable so the option can be turned off.
    await page.getByRole("radio", { name: /Update the invitee's Lead only/ }).check();
    await expect(meetingBookedHint).toBeVisible();
    await expect(page.getByRole("switch", { name: "Email the partner when a new Lead is created" })).toBeEnabled();

    // Always create: the log switch is disabled but keeps its stored value, and clearing the
    // ISO must not block the save.
    await page.getByRole("radio", { name: /Always create a new Lead/ }).check();
    await expect(meetingBookedHint).toHaveCount(0);
    await expect(log).toBeDisabled();
    await expect(log).toHaveAttribute("aria-checked", "true");
    await expect(page.getByText("Not used with Always create a new Lead.")).toBeVisible();
    await page.getByLabel("Lead source (ISO)").fill("");
    await page.getByRole("button", { name: "Save Salesforce settings" }).click();
    await expect(page.getByText(/Saved\./)).toBeVisible();
    await expect(page.getByText("Set the Lead source (ISO) first. The log row records it.")).toHaveCount(0);
  });

  test("bulk replace keeps a page's partner extras", async ({ page }) => {
    // Runs after the partner extras tests: the page has both partner emails on.
    await go(page, "/admin/salesforce/bulk");
    await page.getByRole("radio", { name: /A list of pages/ }).check();
    await page.getByRole("textbox", { name: "Pages", exact: true }).fill("e1000000-0000-4000-8000-000000000003");
    await page.getByLabel("Lead source (ISO)").fill("0015e00000AbCdEAAV");
    await page.getByRole("checkbox", { name: "Replace existing settings" }).check();
    await page.getByRole("button", { name: "Preview pages" }).click();
    const preview = page.getByRole("table", { name: "Pages in this preview" });
    await expect(preview.getByText("Partner email")).toBeVisible();
    await expect(preview.getByText("Duplicate check")).toBeVisible();
    await expect(preview.getByText("Keeps its partner extras unless the settings above turn them on")).toBeVisible();
    await page.getByRole("button", { name: "Apply to 1 page" }).click();
    await expect(page.getByText(/1 replaced page kept its own partner extras\./)).toBeVisible();

    await go(page, "/admin/event-types/e1000000-0000-4000-8000-000000000003/salesforce");
    await expect(page.getByRole("switch", { name: "Email the partner when a new Lead is created" })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByLabel("Partner recipients")).toHaveValue("partner@example.com\nops@example.com");
  });

  test("variant salesforce inheritance page", async ({ page }) => {
    await visit(page, "/admin/event-types/e1000000-0000-4000-8000-000000000002/salesforce", "admin-sf-variant");
    await expect(page.getByRole("switch", { name: "Override Salesforce settings" })).toBeVisible();
  });

  test("overview counts link to the problem lists", async ({ page }) => {
    await go(page, "/admin");
    await expect(page.getByText("Dead Salesforce lead jobs")).toBeVisible();
    await expect(page.getByText("Broken Outlook connections", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("table", { name: "Broken Outlook connections" }).getByText("Bob Smith")).toBeVisible();
  });

  test("disconnect Outlook from the dashboard", async ({ page }) => {
    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Disconnect Outlook" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Disconnect your Outlook calendar?");
    await page.screenshot({ path: path.join(SHOTS, "admin-dashboard-disconnect.png"), fullPage: false });
    await dialog.getByRole("button", { name: "Disconnect", exact: true }).click();
    await expect(page.getByText("Outlook disconnected.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Reconnect Outlook" }).first()).toBeVisible();
  });
});

/**
 * Records what happens in a page after an admin returns to it: checks of who is signed in
 * (/api/auth/state), router refreshes (RSC requests that are not prefetches), document loads
 * and main-frame navigations. `reloaded()` is true once the document was replaced.
 */
async function watchReturn(page: Page) {
  const seen = { checks: 0, refreshes: 0, documents: 0, navigations: [] as string[] };
  page.on("request", (r) => {
    const h = r.headers();
    if (new URL(r.url()).pathname === "/api/auth/state") seen.checks++;
    if (r.resourceType() === "document") seen.documents++;
    if (h["rsc"] === "1" && !h["next-router-prefetch"] && !h["next-router-segment-prefetch"]) seen.refreshes++;
  });
  page.on("framenavigated", (f) => {
    if (f === page.mainFrame()) seen.navigations.push(f.url());
  });
  await page.evaluate(() => Object.assign(window, { __e2eDocument: true }));
  const reloaded = async () => !(await page.evaluate(() => "__e2eDocument" in window));
  return { seen, reloaded };
}

/** The tab becomes visible and focused again, after the watcher's 5-second gap. */
async function returnToTab(page: Page) {
  await page.clock.fastForward(6_000);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

test.describe("admin returning to a tab", () => {
  test.beforeEach(async ({ page }) => signIn(page, ADMIN!));
  // Chrome logs each failed request of the failure cases below. One pattern: test.use() would
  // read a second array element as fixture options.
  test.use({ allowedConsoleErrors: [/status of 504|net::ERR_INTERNET_DISCONNECTED/] });

  const failures = {
    /** The browser knows it is offline (navigator.onLine is false), as right after a laptop wakes. */
    offline: async (page: Page) => page.context().setOffline(true),
    /** The server cannot be reached although the browser thinks it is online. */
    unreachable: async (page: Page) => page.route("**/*", (route) => route.abort("internetdisconnected")),
    /** Every request times out at the edge. */
    "a 504": async (page: Page) =>
      page.route("**/*", (route) => route.fulfill({ status: 504, contentType: "text/html", body: "<html><body>FUNCTION_INVOCATION_TIMEOUT</body></html>" })),
  };

  for (const [name, fail] of Object.entries(failures)) {
    test(`keeps unsaved input on an admin page when the check fails (${name})`, async ({ page }) => {
      await page.clock.install();
      await go(page, "/admin/settings");
      const input = page.getByRole("main").locator('input[name="value"][type="text"]').first();
      await input.fill("unsaved value typed by the admin");
      const url = page.url();
      const { seen, reloaded } = await watchReturn(page);

      await fail(page);
      await returnToTab(page);
      await page.waitForTimeout(2_000);
      await page.context().setOffline(false);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.waitForTimeout(1_000);

      expect(page.url()).toBe(url);
      expect(seen.navigations).toEqual([]);
      expect(seen.documents).toBe(0);
      expect(await reloaded()).toBe(false);
      expect(seen.refreshes).toBe(0);
      // Offline, the tab does not even try.
      expect(seen.checks).toBe(name === "offline" ? 0 : 1);
      await expect(input).toHaveValue("unsaved value typed by the admin");
    });
  }

  test("goes to sign-in when the session was signed out in another tab", async ({ page, context }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to give this test a session of its own");
    // A session of this test only, so signing it out leaves the shared admin session alone.
    const token = `e2e-sign-out-${test.info().workerIndex}-${test.info().retry}-${Date.now()}`;
    const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
    try {
      await db`
        insert into app.sessions (id, user_id, expires_at)
        select encode(sha256(convert_to(${token}, 'UTF8')), 'hex'), user_id, now() + interval '1 hour'
        from app.sessions where id = encode(sha256(convert_to(${ADMIN!}, 'UTF8')), 'hex')
      `;
    } finally {
      await db.end();
    }
    await signIn(page, token);
    await page.clock.install();
    await go(page, "/admin/settings");
    const mainNav = page.getByRole("navigation", { name: "Main" });
    await expect(mainNav.getByRole("link", { name: "Admin" })).toBeVisible();

    const other = await context.newPage();
    await go(other, "/dashboard");
    await other.getByRole("button", { name: /Account menu/ }).click();
    await other.getByRole("menuitem", { name: "Sign out" }).click();
    await other.waitForURL(/\/login/);
    await other.close();

    await returnToTab(page);
    await page.waitForURL(/\/login\?returnTo=%2Fadmin%2Fsettings/);
    await expect(mainNav.getByRole("link", { name: "Admin" })).toHaveCount(0);
  });

  test("does not refresh when nothing changed", async ({ page }) => {
    await page.clock.install();
    await go(page, "/admin/settings");
    const input = page.getByRole("main").locator('input[name="value"][type="text"]').first();
    await input.fill("unsaved value typed by the admin");
    const { seen, reloaded } = await watchReturn(page);
    await returnToTab(page);
    await expect.poll(() => seen.checks).toBe(1);
    await page.waitForTimeout(1_000);
    expect(seen.refreshes).toBe(0);
    expect(await reloaded()).toBe(false);
    await expect(input).toHaveValue("unsaved value typed by the admin");
  });
});

test.describe("admin signed in as an agent", () => {
  test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

  const banner = (page: Page) => page.getByRole("region", { name: "Signed in as" });
  const nav = (page: Page) => page.getByRole("navigation", { name: "Main" });

  /** Admin > Users > Sign in as `name`; waits for the dashboard. */
  async function signInAs(page: Page, name: string) {
    await go(page, "/admin/users");
    await page.getByRole("button", { name: `Sign in as ${name}` }).click();
    await page.waitForURL(/\/dashboard$/);
    await page.waitForLoadState("networkidle");
    await expect(banner(page)).toContainText(`You're signed in as ${name}`);
  }

  test("offers Sign in as for other active agents and managers only", async ({ page }) => {
    await go(page, "/admin/users");
    for (const name of ["Ana Lopez", "Carla Diaz", "Mara Manager"]) {
      await expect(page.getByRole("button", { name: `Sign in as ${name}` })).toBeVisible();
    }
    // Not for the admin's own row (the only admin) or a deactivated user.
    for (const name of ["Mike Perticone", "Ivan Inactive"]) {
      await expect(page.getByRole("button", { name: `Sign in as ${name}` })).toHaveCount(0);
    }
  });

  test("signs in as Ana: banner, her dashboard, blocked controls, an audited change, return", async ({ page }) => {
    await go(page, "/admin/users");
    await page.getByRole("button", { name: "Sign in as Ana Lopez" }).click();
    await page.waitForURL(/\/dashboard$/);
    await page.waitForLoadState("networkidle");

    const banner = page.getByRole("region", { name: "Signed in as" }).filter({ hasText: "You're signed in as Ana Lopez (Agent)." });
    await expect(banner).toContainText("Changes are recorded under your name.");
    await expect(banner).toContainText(/\d+ min left\./);
    // Ana's navigation and account: no Admin link.
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Admin" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Ana Lopez/ })).toBeVisible();
    await visit(page, "/dashboard", "impersonation-dashboard");

    // Outlook stays with Ana. Integrations is for admins: Ana has no link and no page.
    await expect(page.getByRole("button", { name: "Disconnect Outlook" })).toBeDisabled();
    await expect(page.getByText("Not available while signed in as someone else.").first()).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);

    // An allowed change is saved for Ana.
    await go(page, "/availability");
    const date = new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 10);
    await page.locator('input[name="date"]').fill(date);
    await page.getByRole("button", { name: "Add override" }).click();
    await expect(page.getByText("Marked unavailable for that date.")).toBeVisible();

    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("region", { name: "Signed in as" })).toHaveCount(0);

    // The change is recorded under the admin's name.
    await go(page, "/admin/audit?action=availability.override_set");
    await expect(page.getByRole("table", { name: "Audit log entries" }).getByText("Mike Perticone as Ana Lopez").first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "impersonation-audit.png"), fullPage: true });
  });

  test("signed in as a manager, Integrations is not offered or reachable", async ({ page }) => {
    const openAccountMenu = async () => {
      await page.getByRole("button", { name: /Account menu/ }).click();
      await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    };
    await go(page, "/dashboard");
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toBeVisible();
    await page.keyboard.press("Escape");
    await signInAs(page, "Mara Manager");
    await expect(nav(page).getByRole("link", { name: "Audit log" })).toBeVisible();
    await expect(nav(page).getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(nav(page).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await openAccountMenu();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toBeVisible();
  });

  test("beside the sidebar, Return to admin stays on one line inside its button", async ({ page }) => {
    await signInAs(page, "Mara Manager");
    const button = banner(page).getByRole("button", { name: "Return to admin" });
    for (const width of [1024, 1100, 1180, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      const fit = await button.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const lines = new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size;
        const text = range.getBoundingClientRect();
        const box = el.getBoundingClientRect();
        return { lines, height: box.height, textInside: text.top >= box.top && text.bottom <= box.bottom, right: box.right };
      });
      expect(fit.lines, `${width} px: lines`).toBe(1);
      expect(fit.height, `${width} px: height`).toBe(36);
      expect(fit.textInside, `${width} px: label inside the button`).toBe(true);
      expect(fit.right, `${width} px: inside the window`).toBeLessThanOrEqual(width);
      if (width === 1024) await page.screenshot({ path: path.join(SHOTS, "impersonation-banner-1024.png") });
    }
    await button.click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(banner(page)).toHaveCount(0);
  });

  test("the banner counts down and stays current across nav-link navigation", async ({ page }) => {
    await page.clock.install();
    await signInAs(page, "Ana Lopez");
    await expect(banner(page)).toContainText("60 min left.");
    await page.clock.fastForward("50:00");
    await expect(banner(page)).toContainText("10 min left.");
    // Layouts do not re-render on client-side navigation; the banner keeps counting.
    await follow(page, nav(page).getByRole("link", { name: "Bookings" }), /\/bookings$/);
    await expect(banner(page)).toContainText("10 min left.");
  });

  test("the banner is a landmark; only its sentence is live, and the minutes are announced at 5 and 1", async ({ page }) => {
    const intro = "You're signed in as Ana Lopez (Agent). Changes are recorded under your name.";
    /**
     * The banner's text, by the live region it is in: `status` (any live region except the
     * visually hidden warning), `warning` (the warning) and `quiet` (none). Also the number of
     * live regions in the banner.
     */
    const byLiveRegion = () =>
      page.evaluate(() => {
        const region = document.querySelector('[role="region"][aria-label="Signed in as"]')!;
        const LIVE = '[role="status"], [role="alert"], [role="log"], [role="timer"], [role="marquee"], [aria-live]';
        const out = { status: "", warning: "", quiet: "", liveRegions: region.querySelectorAll(LIVE).length };
        const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const live = node.parentElement!.closest(LIVE);
          const key = !live ? "quiet" : live.classList.contains("sr-only") && live.getAttribute("aria-live") === "polite" ? "warning" : "status";
          out[key] += ` ${node.textContent}`;
        }
        for (const key of ["status", "warning", "quiet"] as const) out[key] = out[key].replace(/\s+/g, " ").trim();
        return out;
      });

    await page.clock.install();
    await signInAs(page, "Ana Lopez");
    await expect(banner(page).getByRole("status")).toHaveText(intro);
    await expect(banner(page)).toContainText(`${intro} 60 min left.`);
    expect(await byLiveRegion()).toEqual({ status: intro, warning: "", quiet: "60 min left. Return to admin", liveRegions: 2 });

    for (const [forward, minutes, warning] of [
      ["50:00", 10, ""],
      ["05:00", 5, "5 min left."],
      ["01:00", 4, ""],
      ["03:00", 1, "1 min left."],
    ] as const) {
      await page.clock.fastForward(forward);
      await expect(banner(page)).toContainText(`${intro} ${minutes} min left.`);
      expect(await byLiveRegion()).toEqual({ status: intro, warning, quiet: `${minutes} min left. Return to admin`, liveRegions: 2 });
    }

    // The same sentence and button at phone width, without widening the page.
    await page.setViewportSize({ width: 320, height: 740 });
    await expect(banner(page)).toContainText(`${intro} 1 min left.`);
    expect(await banner(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expect(banner(page).getByRole("button", { name: "Return to admin" })).toBeInViewport();
  });

  test("after the hour, the app is the admin again without a reload", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to end the hour early");
    await page.clock.install();
    await signInAs(page, "Ana Lopez");
    // The server's hour is over; the browser's clock reaches it a moment later.
    const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
    try {
      await db`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute' where ended_at is null`;
    } finally {
      await db.end();
    }
    await page.clock.fastForward("01:00:30");
    await expect(banner(page)).toHaveCount(0);
    await expect(nav(page).getByRole("link", { name: "Admin" })).toBeVisible();
    await follow(page, nav(page).getByRole("link", { name: "Dashboard" }), /\/dashboard$/);
    await expect(page.locator("main h1")).toContainText("Mike");
  });

  test("an end noticed when the tab is focused again shows the admin without a reload", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to end the Sign in as outside the browser");
    await page.clock.install();
    await signInAs(page, "Ana Lopez");
    const { seen, reloaded } = await watchReturn(page);
    // Ended elsewhere, for example by the runbook's SQL; no tab of this browser announced it.
    const db = postgres(DB_URL!, { max: 1, onnotice: () => {} });
    try {
      await db`update app.impersonations set ended_at = now(), end_reason = 'invalid' where ended_at is null`;
    } finally {
      await db.end();
    }
    await returnToTab(page);
    await expect(banner(page)).toHaveCount(0);
    await expect(nav(page).getByRole("link", { name: "Admin" })).toBeVisible();
    expect(seen.checks).toBe(1);
    expect(await reloaded()).toBe(false);
  });

  test("another tab follows Sign in as and Return to admin without a reload", async ({ page, context }) => {
    await go(page, "/dashboard");
    await expect(nav(page).getByRole("link", { name: "Admin" })).toBeVisible();

    const other = await context.newPage();
    await signInAs(other, "Carla Diaz");
    await expect(banner(page)).toContainText("You're signed in as Carla Diaz (Agent).");
    await expect(nav(page).getByRole("link", { name: "Admin" })).toHaveCount(0);
    await follow(page, nav(page).getByRole("link", { name: "Bookings" }), /\/bookings$/);
    await expect(banner(page)).toContainText("You're signed in as Carla Diaz (Agent).");

    await other.getByRole("button", { name: "Return to admin" }).click();
    await other.waitForURL(/\/admin\/users$/);
    await expect(banner(page)).toHaveCount(0);
    await expect(nav(page).getByRole("link", { name: "Admin" })).toBeVisible();
    await other.close();
  });

  test("a refresh keeps keyboard focus on Return to admin and restarts the count from the server", async ({ page, context }) => {
    await page.clock.install();
    await signInAs(page, "Carla Diaz");
    // A fresh load, so that Tab starts at the top of the page.
    await go(page, "/dashboard");
    // The browser's clock runs 20 minutes ahead of the server's.
    await page.clock.fastForward("20:00");
    await expect(banner(page)).toContainText("40 min left.");

    const returnButton = page.getByRole("button", { name: "Return to admin" });
    // The sidebar (logo, navigation, account menu) comes before the banner in the tab order.
    for (let i = 0; i < 20 && !(await returnButton.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press("Tab");
    await expect(returnButton).toBeFocused();
    await returnButton.evaluate((el) => Object.assign(window, { __e2eReturnButton: el }));

    // Another document of the app announces a different state, so this tab's watcher refreshes once.
    const refreshed = page.waitForResponse((r) => r.request().headers()["rsc"] === "1" && r.url().includes("/dashboard"));
    const other = await context.newPage();
    await other.goto("/robots.txt");
    await other.evaluate(() => {
      const channel = new BroadcastChannel("btc-signed-in-as");
      channel.postMessage("someone-else|");
      channel.close();
    });
    await refreshed;
    await other.close();

    // The server measured the minutes left again; the banner was updated in place.
    await expect(banner(page)).toContainText("60 min left.");
    expect(await page.evaluate(() => document.activeElement === (window as unknown as { __e2eReturnButton: Element }).__e2eReturnButton)).toBe(true);
    await expect(returnButton).toBeFocused();
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/admin\/users$/);
    await expect(banner(page)).toHaveCount(0);
  });

  test("with four tabs open, each other tab refreshes once per Sign in as and Return to admin", async ({ page, context }) => {
    const paths = ["/admin/users", "/dashboard", "/bookings", "/admin/settings"];
    const tabs = [page, ...(await Promise.all(paths.slice(1).map(() => context.newPage())))];
    // RSC requests that are not prefetches, and the refreshes among them: requests for the page
    // the tab shows. A refresh that redirects (Admin > Settings is admin-only) adds the router's
    // requests for the new page.
    const requests = tabs.map(() => 0);
    const refreshes = tabs.map(() => 0);
    const pathOf = (url: string) => {
      const u = new URL(url);
      u.searchParams.delete("_rsc");
      return u.pathname + u.search;
    };
    tabs.forEach((tab, i) =>
      tab.on("request", (r) => {
        const h = r.headers();
        if (h["rsc"] !== "1" || h["next-router-prefetch"] || h["next-router-segment-prefetch"]) return;
        requests[i]++;
        if (pathOf(r.url()) === pathOf(tab.url())) refreshes[i]++;
      }),
    );
    const counts = () => `refreshes ${refreshes.join(",")}, requests ${requests.join(",")}`;
    for (const [i, tab] of tabs.entries()) await go(tab, paths[i]);
    /** Waits until every tab shows `who`, then for any refresh still on its way. */
    const settled = async (who: "Carla" | "admin") => {
      for (const tab of tabs) {
        if (who === "Carla") await expect(banner(tab)).toContainText("You're signed in as Carla Diaz (Agent).");
        else await expect(banner(tab)).toHaveCount(0);
        await expect(nav(tab).getByRole("link", { name: "Admin" })).toHaveCount(who === "Carla" ? 0 : 1);
      }
      await page.waitForTimeout(3_000);
    };

    requests.fill(0);
    refreshes.fill(0);
    await page.getByRole("button", { name: "Sign in as Carla Diaz" }).click();
    await page.waitForURL(/\/dashboard$/);
    await settled("Carla");
    // Before, a tab refreshed again for each other tab that announced the same change.
    expect(refreshes.slice(1), counts()).toEqual([1, 1, 1]);
    expect(requests.slice(1).every((n) => n <= 3), counts()).toBe(true);
    await expect(tabs[3]).toHaveURL(/\/dashboard\?error=forbidden$/);

    requests.fill(0);
    refreshes.fill(0);
    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await settled("admin");
    expect(refreshes.slice(1), counts()).toEqual([1, 1, 1]);
    expect(requests.slice(1).every((n) => n <= 3), counts()).toBe(true);
    for (const tab of tabs.slice(1)) await tab.close();
  });

  test("Sign out while signed in as someone returns to Admin > Users, still signed in", async ({ page }) => {
    await signInAs(page, "Mara Manager");
    // Mara's read-only Audit log stays available; admin-only pages do not.
    await expect(nav(page).getByRole("link", { name: "Audit log" })).toBeVisible();
    await expect(nav(page).getByRole("link", { name: "Admin" })).toHaveCount(0);
    await go(page, "/admin/users");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden$/);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(banner(page)).toHaveCount(0);
    await expect(nav(page).getByRole("link", { name: "Admin" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in as Ana Lopez" })).toBeVisible();
  });
});

test.describe("manager", () => {
  // The seed has no manager session; one is added for Mara Manager through the database.
  const token = `manager-e2e-${Date.now()}`;
  test.beforeAll(async () => {
    if (!DB_URL) return;
    const db = postgres(DB_URL, { max: 1, onnotice: () => {} });
    try {
      await db`insert into app.sessions (id, user_id, expires_at)
               values (encode(sha256(${token}::bytea), 'hex'), '55555555-5555-4555-8555-555555555555', now() + interval '1 hour')`;
    } finally {
      await db.end();
    }
  });
  test.afterAll(async () => {
    if (!DB_URL) return;
    const db = postgres(DB_URL, { max: 1, onnotice: () => {} });
    try {
      await db`delete from app.sessions where id = encode(sha256(${token}::bytea), 'hex')`;
    } finally {
      await db.end();
    }
  });

  test("Integrations is not offered or reachable", async ({ page }) => {
    test.skip(!DB_URL, "E2E_INTERNAL_DATABASE_URL is required to add a manager session");
    await signIn(page, token);
    await go(page, "/dashboard");
    const main = page.getByRole("navigation", { name: "Main" });
    await expect(main.getByRole("link", { name: "Audit log" })).toBeVisible();
    await expect(main.getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await page.getByRole("button", { name: /Account menu/ }).click();
    await expect(page.getByRole("menuitem", { name: "Sign out" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "API keys and apps" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.goto("/settings/integrations");
    await expect(page).toHaveURL(/\/dashboard\?error=forbidden/);
  });
});

test.describe("team member", () => {
  // Bob Smith: an active member of Funding Advisors who is not its team admin (seed session).
  const MEMBER = process.env.E2E_MEMBER_TOKEN ?? "broken-smoke-token";
  test.beforeEach(async ({ page }) => signIn(page, MEMBER));

  test("sees his team's booking page read-only and copies its link", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await go(page, "/event-types");
    const main = page.getByRole("main");
    await expect(main.getByText("Your booking pages and the pages of the teams you are on.")).toBeVisible();
    const card = main.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Funding consultation" }) });
    await expect(card).toContainText("Team: Funding Advisors");
    await expect(card).toContainText("/t/funding-advisors/consultation");
    // He can read only the bookings he hosts, so the count is his.
    await expect(card).toContainText("1 upcoming with you");
    await expect(card.getByRole("link")).toHaveText([/View page/]);
    await expect(main.getByRole("link", { name: /New (team )?booking page|Create booking page/ })).toHaveCount(0);
    // Ana's personal page is not listed for him.
    await expect(main.getByRole("heading", { name: "Intro call" })).toHaveCount(0);

    await card.getByRole("button", { name: "Copy link" }).click();
    await expect(card.getByRole("button", { name: "Copied" })).toBeVisible();
    const origin = new URL(page.url()).origin;
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${origin}/t/funding-advisors/consultation`);
    await page.screenshot({ path: path.join(SHOTS, "member-event-types-team-page.png"), fullPage: true });
  });
});

test.describe("teams an agent can see", () => {
  // The browser logs a console error for every 404 document.
  test.use({ allowedConsoleErrors: [/status of 404/] });

  const main = (page: Page) => page.getByRole("main");

  /** The paths of the seed's two teams, read from the admin's Teams page (admins see every team). */
  async function teamPaths(page: Page): Promise<{ funding: string; spanish: string }> {
    await go(page, "/teams");
    const href = async (name: string) => (await main(page).getByRole("link", { name }).getAttribute("href")) ?? "";
    const paths = { funding: await href("Funding Advisors"), spanish: await href("Spanish Desk") };
    expect(paths.funding).toMatch(/^\/teams\/[0-9a-f-]{36}$/);
    expect(paths.spanish).toMatch(/^\/teams\/[0-9a-f-]{36}$/);
    return paths;
  }

  /** Opens `url` and expects the app's not-found page, which does not name the team. */
  async function expectNotFound(page: Page, url: string) {
    const res = await page.goto(url);
    expect(res?.status(), `${url} status`).toBe(404);
    await expect(main(page).getByRole("heading", { name: "Not found" })).toBeVisible();
    await expect(main(page)).not.toContainText("Spanish Desk");
  }

  test("an agent sees only their teams and gets the not-found page for another team by URL", async ({ page }) => {
    await signIn(page, ADMIN!);
    const paths = await teamPaths(page);

    // Ana is the team admin of Funding Advisors and a paused member of Spanish Desk.
    await signIn(page, USER!);
    await go(page, "/teams");
    await expect(main(page).getByRole("link", { name: "Funding Advisors" })).toBeVisible();
    await expect(main(page).getByText("You manage")).toBeVisible();
    await expect(main(page).getByText("Spanish Desk")).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "user-teams-own-only.png"), fullPage: true });

    // The dashboard still shows her paused membership, without a link to the team page.
    await go(page, "/dashboard");
    const yourTeams = page.getByRole("region", { name: "Your teams" });
    await expect(yourTeams.getByText("Spanish Desk")).toBeVisible();
    await expect(yourTeams.getByRole("link", { name: "Spanish Desk" })).toHaveCount(0);
    await expect(yourTeams.getByRole("link", { name: "Funding Advisors" })).toBeVisible();

    await expectNotFound(page, paths.spanish);
    await expectNotFound(page, `${paths.spanish}/branding`);
    await page.screenshot({ path: path.join(SHOTS, "user-team-not-found.png"), fullPage: true });
  });

  test("an admin signed in as an agent or a manager sees what they see", async ({ page }) => {
    await signIn(page, ADMIN!);
    const paths = await teamPaths(page);

    // Bob is an active member of Funding Advisors only.
    await go(page, "/admin/users");
    await page.getByRole("button", { name: "Sign in as Bob Smith" }).click();
    await page.waitForURL(/\/dashboard$/);
    await page.waitForLoadState("networkidle");
    await go(page, "/teams");
    await expect(main(page).getByRole("link", { name: "Funding Advisors" })).toBeVisible();
    await expect(main(page).getByText("Spanish Desk")).toHaveCount(0);
    await expect(main(page).getByText("You manage")).toHaveCount(0);
    await follow(page, main(page).getByRole("link", { name: "Funding Advisors" }), /\/teams\/[0-9a-f-]{36}$/);
    await visit(page, page.url(), "user-team-member-view");
    await expect(page.getByRole("region", { name: "Your membership" })).toContainText("Active");
    await expectNotFound(page, paths.spanish);

    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");

    // Managers keep seeing every team; a team they are not on opens read-only.
    await page.getByRole("button", { name: "Sign in as Mara Manager" }).click();
    await page.waitForURL(/\/dashboard$/);
    await page.waitForLoadState("networkidle");
    await go(page, "/teams");
    await expect(main(page).getByRole("link", { name: "Funding Advisors" })).toBeVisible();
    await follow(page, main(page).getByRole("link", { name: "Spanish Desk" }), /\/teams\/[0-9a-f-]{36}$/);
    await expect(page.getByText("You are not a member of this team.")).toBeVisible();
    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
  });
});

test.describe("not found", () => {
  // The browser logs a console error for every 404 document.
  test.use({ allowedConsoleErrors: [/status of 404/] });

  test("unknown URLs show the branded page", async ({ page }) => {
    const res = await page.goto("/no/such/page/here");
    expect(res?.status()).toBe(404);
    await expect(page.getByRole("img", { name: "Big Think Capital" })).toBeVisible();
    // Staff sign in at /login; the public 404 page has no employee link.
    await expect(page.getByRole("link", { name: "Employee sign-in" })).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "not-found.png"), fullPage: true });
  });
});

test.describe("mobile @mobile", () => {
  test("navigation drawer @mobile", async ({ page }) => {
    await signIn(page, USER!);
    await go(page, "/dashboard");
    const toggle = page.getByRole("button", { name: "Open menu" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("button", { name: "Close menu" })).toBeFocused();
    await page.screenshot({ path: path.join(SHOTS, "mobile-nav-open.png"), fullPage: false });
    const main = drawer.getByRole("navigation", { name: "Main" });
    await expect(main.getByRole("link", { name: "Integrations" })).toHaveCount(0);
    await follow(page, main.getByRole("link", { name: "Availability" }), /\/availability/);
    await expect(drawer).toHaveCount(0);
    await page.screenshot({ path: path.join(SHOTS, "mobile-availability.png"), fullPage: true });
  });

  test("admin drawer: Integrations is Admin > Integrations; API keys are in the account menu @mobile", async ({ page }) => {
    await signIn(page, ADMIN!);
    await go(page, "/dashboard");
    await page.getByRole("button", { name: "Open menu" }).click();
    const drawer = page.getByRole("dialog", { name: "Menu" });
    await expect(drawer.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Integrations" })).toHaveAttribute("href", "/admin/integrations");
    await drawer.getByRole("button", { name: /Account menu/ }).click();
    await follow(page, page.getByRole("menuitem", { name: "API keys and apps" }), /\/settings\/integrations$/);
  });

  test("mobile sign-in @mobile", async ({ page }) => {
    await page.goto("/login");
    await page.waitForLoadState("networkidle");
    await page.screenshot({ path: path.join(SHOTS, "mobile-login.png"), fullPage: true });
  });
});
