import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

/** Picks the first date with availability and its first time. Advances months if needed. */
async function pickFirstSlot(page: Page, timesRegion: RegExp) {
  const available = page.getByRole("button", { name: /\d{4}, (times available|con horarios disponibles)$/ });
  await expect(page.getByText(/Loading available times|Cargando horarios/)).toHaveCount(0, { timeout: 30_000 });
  await expect(available.first()).toBeVisible({ timeout: 30_000 });
  await available.first().click();
  const times = page.getByRole("region", { name: timesRegion });
  await times.getByRole("button").first().click();
}

test("books an individual event and shows the confirmation", async ({ page }) => {
  await page.goto("/dana-rivera");
  await expect(page.getByRole("heading", { level: 1, name: "Dana Rivera" })).toBeVisible();
  await page.getByRole("link", { name: /Intro call/ }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Intro call" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Español" })).toBeVisible();

  await page.getByText("60 minutes").click();
  await pickFirstSlot(page, /^Times for /);
  // Focus follows each view change: the form heading, then the picker after "Change time".
  await expect(page.getByRole("heading", { name: "Enter your details" })).toBeFocused();
  await page.getByRole("button", { name: "Change time", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Select a date" })).toBeFocused();
  // The time zone panel returns focus to its button when it closes.
  await page.getByRole("button", { name: "Change time zone", exact: true }).click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "Change time zone", exact: true })).toBeFocused();
  await pickFirstSlot(page, /^Times for /);
  await expect(page.getByRole("heading", { name: "Enter your details" })).toBeFocused();

  // A required custom question blocks submission (the server validates again).
  await page.getByLabel("Full name").fill("Pat Example");
  await page.getByLabel("Email").fill("pat.example@example.com");
  await page.getByRole("button", { name: "Schedule meeting" }).click();
  await expect(page.getByText("Please correct the highlighted fields.")).toBeVisible();

  await page.getByLabel("Company name").fill("Example Bakery LLC");
  await page.getByLabel(/Funding needed/).selectOption("50k_250k");
  // Phone call pages need the number the host will call.
  await page.getByLabel(/^Phone number/).fill("+1 212 555 0100");
  await page.getByRole("button", { name: "Schedule meeting" }).click();

  await expect(page).toHaveURL(/\/b\/[A-Za-z0-9_-]{43}\?new=1$/);
  await expect(page.getByRole("heading", { name: "You are scheduled" })).toBeVisible();
  await expect(page.getByText("Dana Rivera")).toBeVisible();
  await expect(page.getByText("Intro call")).toBeVisible();
  await expect(page.getByText(/America\/Chicago|Central/).first()).toBeVisible();
  // Booking pages are Phone call by default (migration 20261209130000): the host calls the invitee.
  await expect(page.getByText("Phone call", { exact: true })).toBeVisible();
  // Outlook sends the calendar invitation, so the page offers no calendar file or add-to-calendar links (UX-02).
  await expect(page.getByText("A confirmation email and a calendar invitation from your host are on the way.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Add to calendar" })).toHaveCount(0);
  await expect(page.locator('a[href$="/ics"], a[href*="calendar.google.com"], a[href*="outlook.live.com"]')).toHaveCount(0);
  const meta = await page.locator('meta[name="robots"]').getAttribute("content");
  expect(meta).toContain("noindex");

  // Invitee opens the cancel view, keeps the meeting, then cancels. Focus moves to the view
  // heading, back to the trigger, and finally to the updated status heading.
  const cancelTrigger = page.getByRole("button", { name: "Cancel meeting", exact: true });
  await cancelTrigger.click();
  await expect(page.getByRole("heading", { name: "Cancel this meeting" })).toBeFocused();
  await page.getByRole("button", { name: "Keep meeting", exact: true }).click();
  await expect(cancelTrigger).toBeFocused();
  await cancelTrigger.click();
  await page.getByLabel(/Reason for cancelling/).fill("Testing");
  await page.getByRole("button", { name: "Yes, cancel meeting" }).click();
  await expect(page.getByRole("heading", { name: "This meeting was cancelled" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "This meeting was cancelled" })).toBeFocused();
});

test("books a round-robin team event with one assigned host", async ({ page }) => {
  // Former team addresses move permanently to the top level.
  await page.goto("/t/sales/consultation?utm_source=e2e");
  await expect(page).toHaveURL(/\/sales\/consultation\?utm_source=e2e$/);
  await expect(page.getByRole("heading", { level: 1, name: "Funding consultation" })).toBeVisible();
  // Team pages never list members.
  await expect(page.getByText(/Alex Morgan|Bea Santos|Carlos Mendez/)).toHaveCount(0);
  await pickFirstSlot(page, /^Times for /);
  await page.getByLabel("Full name").fill("Robin Example");
  await page.getByLabel("Email").fill("robin.example@example.com");
  await page.getByLabel(/^Phone number/).fill("+1 212 555 0101");
  await page.getByRole("button", { name: "Schedule meeting" }).click();
  await expect(page.getByRole("heading", { name: "You are scheduled" })).toBeVisible();
  const hosts = page.getByRole("listitem").filter({ hasText: /Alex Morgan|Bea Santos|Carlos Mendez/ });
  await expect(hosts).toHaveCount(1);
  await expect(hosts).toHaveText(/Alex Morgan|Bea Santos/);
  const firstUrl = page.url();

  // Invitee reschedules: a new link replaces the old one, and the old one says so.
  const rescheduleTrigger = page.getByRole("button", { name: "Reschedule", exact: true });
  await rescheduleTrigger.click();
  await expect(page.getByRole("heading", { name: "Pick a new time" })).toBeFocused();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(rescheduleTrigger).toBeFocused();
  await rescheduleTrigger.click();
  const available = page.getByRole("button", { name: /\d{4}, times available$/ });
  await expect(available.nth(1)).toBeVisible({ timeout: 30_000 });
  await available.nth(1).click();
  await page.getByRole("region", { name: /^Times for / }).getByRole("button").first().click();
  await expect(page.getByText(/^New time: /)).toBeFocused();
  await page.getByRole("button", { name: "Change time", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Select a date" })).toBeFocused();
  await expect(available.nth(1)).toBeVisible({ timeout: 30_000 });
  await available.nth(1).click();
  await page.getByRole("region", { name: /^Times for / }).getByRole("button").first().click();
  await page.getByRole("button", { name: "Confirm new time" }).click();
  await expect(page).toHaveURL(/\/b\/[A-Za-z0-9_-]{43}\?updated=1$/);
  await expect(page.getByText("Your meeting has been moved.", { exact: false })).toBeVisible();
  await page.goto(firstUrl.replace("?new=1", ""));
  await expect(page.getByRole("heading", { name: "This booking was rescheduled" })).toBeVisible();
});

test("the Spanish variant renders in Spanish and routes to its own pool", async ({ page }) => {
  const html = page.locator("html");
  const skipLink = page.locator('a[href="#main"]');
  await page.goto("/sales/consultation");
  await expect(html).toHaveAttribute("lang", "en");
  await expect(skipLink).toHaveText("Skip to content");
  // The language switcher is a client navigation; the document language follows it.
  await page.getByRole("link", { name: "Español" }).click();
  await expect(page).toHaveURL(/\/sales\/consultation\/es$/);
  await expect(page.getByRole("heading", { level: 1, name: "Consulta de financiamiento" })).toBeVisible();
  await expect(html).toHaveAttribute("lang", "es");
  await expect(skipLink).toHaveText("Saltar al contenido");
  await pickFirstSlot(page, /^Horarios para el /);
  await page.getByLabel("Nombre completo").fill("Ana Ejemplo");
  await page.getByLabel("Correo electrónico").fill("ana.ejemplo@example.com");
  await page.getByLabel(/^Número de teléfono/).fill("+1 212 555 0102");
  await page.getByRole("button", { name: "Agendar reunión" }).click();
  await expect(page.getByRole("heading", { name: "Su reunión está agendada" })).toBeVisible();
  await expect(page.getByText("Carlos Mendez")).toBeVisible();
  await expect(html).toHaveAttribute("lang", "es");
  await expect(page).toHaveTitle(/^Cita · /);

  // Server-rendered pages already carry the language before any script runs.
  const manage = await page.request.get(page.url());
  expect(await manage.text()).toMatch(/<html[^>]* lang="es"/);
  const event = await page.request.get("/dana-rivera/intro-call/es");
  expect(await event.text()).toMatch(/<html[^>]* lang="es"/);
  const listing = await page.request.get("/dana-rivera?lang=es");
  expect(await listing.text()).toMatch(/<html[^>]* lang="es"/);
  const home = await page.request.get("/", { headers: { cookie: "btc_locale=es" } });
  expect(await home.text()).toMatch(/<html[^>]* lang="es"/);
});

test("mixed-case and Calendly-style addresses move to the booking page", async ({ page }) => {
  await page.goto("/Dana-Rivera/Intro-Call?month=2026-12");
  await expect(page).toHaveURL(/\/dana-rivera\/intro-call\?month=2026-12$/);
  await expect(page.getByRole("heading", { level: 1, name: "Intro call" })).toBeVisible();

  await page.goto("/Dana-Rivera-bigthinkcapital/intro-call/es?utm_source=sf");
  await expect(page).toHaveURL(/\/dana-rivera\/intro-call\/es\?utm_source=sf$/);
  await expect(page.getByRole("heading", { level: 1, name: "Llamada inicial" })).toBeVisible();

  await page.goto("/dana-rivera-bigthinkcapital");
  await expect(page).toHaveURL(/\/dana-rivera$/);
  await expect(page.getByRole("heading", { level: 1, name: "Dana Rivera" })).toBeVisible();

  // The Calendly importer also strips the suffix without a hyphen.
  await page.goto("/dana-riverabigthinkcapital/intro-call?utm_source=sf");
  await expect(page).toHaveURL(/\/dana-rivera\/intro-call\?utm_source=sf$/);
  await expect(page.getByRole("heading", { level: 1, name: "Intro call" })).toBeVisible();
});

test.describe("not found", () => {
  // The browser logs a console error for every 404 document.
  test.use({ allowedConsoleErrors: [/status of 404/] });

  test("unknown pages share one 404", async ({ page }) => {
    const res = await page.goto("/nobody-here/intro-call");
    expect(res?.status()).toBe(404);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    const res2 = await page.goto("/b/" + "x".repeat(43));
    expect(res2?.status()).toBe(404);
    // An active user with nothing listed has no listing page.
    const res3 = await page.goto("/alex-morgan");
    expect(res3?.status()).toBe(404);
    await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
    // A meeting type has no address for someone it is not assigned to; a team page has none
    // for someone outside its host pool.
    expect((await page.goto("/alex-morgan/quick-chat"))?.status()).toBe(404);
    expect((await page.goto("/sales/dana-rivera"))?.status()).toBe(404);
  });
});

test("books a meeting type with the person whose address it is, and moves old addresses", async ({ page }) => {
  await page.goto("/bea-santos");
  await expect(page.getByRole("heading", { level: 1, name: "Bea Santos" })).toBeVisible();
  await expect(page.getByRole("link", { name: /Quick chat/ })).toHaveAttribute("href", "/bea-santos/quick-chat");

  // Bea's old personal address moves to the meeting type it was merged into.
  await page.goto("/bea-santos/old-chat");
  await expect(page).toHaveURL(/\/bea-santos\/quick-chat$/);
  await expect(page.getByRole("heading", { level: 1, name: "Quick chat" })).toBeVisible();
  await expect(page.getByText("Bea Santos").first()).toBeVisible();
  await pickFirstSlot(page, /^Times for /);
  await page.getByLabel("Full name").fill("Sam Example");
  await page.getByLabel("Email").fill("sam.example@example.com");
  await page.getByLabel(/^Phone number/).fill("+1 212 555 0103");
  await page.getByRole("button", { name: "Schedule meeting" }).click();
  await expect(page.getByRole("heading", { name: "You are scheduled" })).toBeVisible();
  const hosts = page.getByRole("listitem").filter({ hasText: /Alex Morgan|Bea Santos|Carlos Mendez/ });
  await expect(hosts).toHaveCount(1);
  await expect(hosts).toHaveText(/Bea Santos/);
});

test("books a team page with one chosen member", async ({ page }) => {
  // The team has one round-robin page Alex hosts, so its booking page opens directly.
  await page.goto("/sales/alex-morgan");
  await expect(page.getByRole("heading", { level: 1, name: "Funding consultation" })).toBeVisible();
  await expect(page.getByText("Alex Morgan").first()).toBeVisible();
  await pickFirstSlot(page, /^Times for /);
  await page.getByLabel("Full name").fill("Lee Example");
  await page.getByLabel("Email").fill("lee.example@example.com");
  await page.getByLabel(/^Phone number/).fill("+1 212 555 0104");
  await page.getByRole("button", { name: "Schedule meeting" }).click();
  await expect(page.getByRole("heading", { name: "You are scheduled" })).toBeVisible();
  const hosts = page.getByRole("listitem").filter({ hasText: /Alex Morgan|Bea Santos|Carlos Mendez/ });
  await expect(hosts).toHaveCount(1);
  await expect(hosts).toHaveText(/Alex Morgan/);

  // The full address works too.
  await page.goto("/sales/alex-morgan/consultation");
  await expect(page.getByRole("heading", { level: 1, name: "Funding consultation" })).toBeVisible();
});
