import path from "node:path";
import postgres from "postgres";
import { expect, test } from "./fixtures";
import { ADMIN, DB_URL, MARA_ID, SHOTS, USER, addSession, go, removeSession, signIn } from "./internal-helpers";

/**
 * Rep no-shows on the booking page (spec 6.5 and 6.6): the notice, the Shadow record label for
 * record-mode rows (admins and managers only), the dispute line, Keep and Clear for admins, and
 * the admin-only check lines of the Salesforce card. The spec adds its own bookings of Bob Smith
 * on the Funding consultation page and removes them afterwards.
 */
test.skip(!USER || !ADMIN || !DB_URL, "E2E_USER_TOKEN, E2E_ADMIN_TOKEN and E2E_INTERNAL_DATABASE_URL are required");

const BOB = "33333333-3333-4333-8333-333333333333";
const PAGE = "e1000000-0000-4000-8000-000000000003";
const RECORD = "c9000000-0000-4000-8000-000000000001";
const NOTIFY = "c9000000-0000-4000-8000-000000000002";
const BOB_TOKEN = "rep-no-show-e2e-bob";
const MARA_TOKEN = "rep-no-show-e2e-mara";

async function db<T>(fn: (sql: postgres.Sql) => Promise<T>): Promise<T> {
  const sql = postgres(DB_URL!, { max: 1, onnotice: () => {} });
  try {
    return await fn(sql);
  } finally {
    await sql.end();
  }
}

async function cleanUp(sql: postgres.Sql) {
  await sql`delete from app.audit_log where entity_id in (select id::text from app.booking_no_shows where booking_id in (${RECORD}, ${NOTIFY}))`;
  await sql`delete from app.audit_log where entity_id in (${RECORD}, ${NOTIFY})`;
  await sql`delete from app.jobs where booking_id in (${RECORD}, ${NOTIFY})`;
  await sql`delete from app.bookings where id in (${RECORD}, ${NOTIFY})`;
}

test.beforeAll(async () => {
  await db(async (sql) => {
    await cleanUp(sql);
    for (const [id, days, mode] of [
      [RECORD, 20, "record"],
      [NOTIFY, 21, "notify"],
    ] as const) {
      await sql`
        insert into app.bookings (id, event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type,
                                  manage_token_hash, sf_lead_status, sf_lead_id, created_at)
        values (${id}, ${PAGE}, 'confirmed', date_trunc('hour', now()) - make_interval(days => ${days}),
                date_trunc('hour', now()) - make_interval(days => ${days}) + interval '30 minutes', 'Dana Merchant', 'dana@example.com',
                'America/New_York', 'teams', ${`rep-e2e-${id}`}, 'created', '00QVy00000LeaAAMAZ', now() - interval '40 days')
      `;
      await sql`
        insert into app.booking_hosts (booking_id, user_id, blocked_range, graph_event_id, assigned_at)
        select id, ${BOB}, tstzrange(start_at, end_at), 'AAMk-e2e', created_at from app.bookings where id = ${id}
      `;
      const [c] = await sql<{ id: string }[]>`
        insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, evidence)
        select id, 1, end_at + interval '30 minutes', end_at + interval '31 minutes', ${BOB}, ${mode}, 'rep_no_show',
               '{"status": "Working - Contacted", "statusDetail": "Meeting Booked", "ownerAtStartMatches": true, "changes": []}'::jsonb
        from app.bookings where id = ${id}
        returning id
      `;
      await sql`
        insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, check_id, disputed_at, disputed_by)
        values (${id}, 'rep', ${BOB}, 'system', 'system', ${mode}, ${c.id}, ${mode === "record" ? new Date() : null}, ${mode === "record" ? BOB : null})
      `;
    }
  });
  await addSession(BOB_TOKEN, BOB);
  await addSession(MARA_TOKEN, MARA_ID);
});

test.afterAll(async () => {
  await db(cleanUp);
  await removeSession(BOB_TOKEN);
  await removeSession(MARA_TOKEN);
});

const notice = (page: import("@playwright/test").Page) => page.getByRole("alert").filter({ hasText: "Rep no-show recorded for Bob Smith" });

test("admins see the shadow record, its dispute, Keep and Clear, and the check lines", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await signIn(page, ADMIN!);
  await go(page, `/bookings/${RECORD}`);
  await expect(notice(page)).toBeVisible();
  await expect(notice(page).getByText("Shadow record")).toBeVisible();
  await expect(notice(page).getByText(/^Disputed: the host marked the merchant as a no-show on/)).toBeVisible();
  await expect(notice(page).getByRole("button", { name: "Keep", exact: true })).toBeVisible();
  await expect(notice(page).getByRole("button", { name: "Clear", exact: true })).toBeVisible();
  const card = page.getByRole("region", { name: "Rep no-show check" });
  await expect(card).toBeVisible();
  await expect(card.getByText("The rep owned the Lead at the start")).toBeVisible();
  await page.screenshot({ path: path.join(SHOTS, "rep-no-show-admin.png"), fullPage: true });
  expect(errors, "client errors").toEqual([]);
});

test("an admin keeps the disputed record, then clears it with a required reason", async ({ page }) => {
  await signIn(page, ADMIN!);
  await go(page, `/bookings/${RECORD}`);
  await notice(page).getByRole("button", { name: "Keep", exact: true }).click();
  const keep = page.getByRole("dialog", { name: "Keep this rep no-show?" });
  await expect(keep).toBeVisible();
  await keep.getByLabel("Note (optional)").fill("Checked the call log");
  await keep.getByRole("button", { name: "Keep rep no-show" }).click();
  await expect(page.getByText("Rep no-show kept. The dispute is closed.")).toBeVisible();

  await go(page, `/bookings/${RECORD}`);
  await expect(notice(page).getByText(/^The dispute raised on .+ was closed on/)).toBeVisible();
  await expect(notice(page).getByRole("button", { name: "Keep", exact: true })).toHaveCount(0);

  await notice(page).getByRole("button", { name: "Clear", exact: true }).click();
  const clear = page.getByRole("dialog", { name: "Clear this rep no-show?" });
  const reason = clear.getByLabel("Reason");
  await expect(reason).toHaveAttribute("required", "");
  await clear.getByRole("button", { name: "Clear rep no-show" }).click();
  await expect(clear).toBeVisible();
  await reason.fill("Meeting took place by phone");
  await clear.getByRole("button", { name: "Clear rep no-show" }).click();
  await expect(page.getByText("Rep no-show cleared. The record stays visible with your reason.")).toBeVisible();

  await go(page, `/bookings/${RECORD}`);
  await expect(page.getByText("Rep no-show recorded for Bob Smith (cleared)")).toBeVisible();
  await expect(page.getByText(/Reason: Meeting took place by phone/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Clear", exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOTS, "rep-no-show-cleared.png"), fullPage: true });
});

test("the rep sees a notify record without actions and never a shadow record", async ({ page }) => {
  await signIn(page, BOB_TOKEN);
  await go(page, `/bookings/${NOTIFY}`);
  await expect(notice(page)).toBeVisible();
  await expect(notice(page).getByText("Shadow record")).toHaveCount(0);
  await expect(notice(page).getByRole("button")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Rep no-show check" })).toHaveCount(0);
  await expect(page.locator("body")).not.toContainText("00QVy00000LeaAAMAZ");
  await page.screenshot({ path: path.join(SHOTS, "rep-no-show-rep.png"), fullPage: true });

  await go(page, `/bookings/${RECORD}`);
  await expect(page.getByText(/Rep no-show recorded/)).toHaveCount(0);
});

test("the team admin sees notify records only; the manager sees shadow records read only", async ({ page }) => {
  await signIn(page, USER!);
  await go(page, `/bookings/${NOTIFY}`);
  await expect(notice(page)).toBeVisible();
  await expect(notice(page).getByRole("button")).toHaveCount(0);
  await go(page, `/bookings/${RECORD}`);
  await expect(page.getByText(/Rep no-show recorded/)).toHaveCount(0);

  await page.context().clearCookies();
  await signIn(page, MARA_TOKEN);
  await go(page, `/bookings/${RECORD}`);
  await expect(page.getByText(/Rep no-show recorded for Bob Smith/)).toBeVisible();
  await expect(page.getByText("Shadow record")).toBeVisible();
  await expect(page.getByRole("button", { name: "Clear", exact: true })).toHaveCount(0);
});
