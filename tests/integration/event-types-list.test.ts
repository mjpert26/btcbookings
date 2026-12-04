import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The Booking pages list (/event-types). Admins manage every page. Managers see every page,
 * grouped by team and owner, read-only. Agents and team admins see their own pages and the
 * pages of the teams they can see on /teams (an active membership or a team admin row),
 * read-only. Read-only cards have Copy link, View page (the public page) and no link into the
 * editor. The page reads under
 * the signed-in user's RLS (withSessionUser), so these tests also show that RLS admits the rows.
 */

// The real session code runs against the test database; only the request is stood in.
const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (arg: string | { name: string }) => void jar.values.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));

const { renderToStaticMarkup } = await import("react-dom/server");
const { default: EventTypesPage } = await import("@/app/(app)/event-types/page");
const { getSessionUser } = await import("@/server/auth/session");
const { startImpersonation } = await import("@/server/auth/impersonation");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set("btc_session", token);
}

async function listAs(userId: string): Promise<string> {
  jar.values.clear();
  await signIn(userId);
  return renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({}) }));
}

const DAY = 86_400_000;
const PAGE_NAMES = ["Intro call", "Funding consultation", "Spanish desk call", "Carla call", "Mara review"];

/**
 * Funding Advisors: Ana (active member and team admin), Bob (active member), Carla (pending
 * onboarding) and Paul (paused). Spanish Desk: Ana is paused there; Tia is its team admin and
 * not a member. Mara is a manager. Each has a personal page or a team page; the Funding
 * Advisors page has a Spanish variant and two upcoming bookings, one hosted by Bob.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const ana = await makeHost(sql, { name: "Ana Lopez", slug: "ana-lopez" });
  const bob = await makeHost(sql, { name: "Bob Smith", slug: "bob-smith" });
  const carla = await makeHost(sql, { name: "Carla Diaz", slug: "carla-diaz" });
  const paul = await makeHost(sql, { name: "Paul Paused", slug: "paul-paused" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin", slug: "tia-teamadmin" });
  const mara = await makeHost(sql, { name: "Mara Manager", slug: "mara-manager" });
  await sql`update app.users set role = 'manager' where id = ${mara.id}`;

  const funding = await makeTeam(sql, [ana.id, bob.id], { name: "Funding Advisors", slug: "funding-advisors" });
  await sql`insert into app.team_members (team_id, user_id, email, status) values (${funding.id}, ${carla.id}, ${carla.email}, 'pending_onboarding')`;
  await sql`insert into app.team_members (team_id, user_id, email, status) values (${funding.id}, ${paul.id}, ${paul.email}, 'paused')`;
  await sql`insert into app.team_admins (team_id, user_id) values (${funding.id}, ${ana.id})`;
  const spanish = await makeTeam(sql, [], { name: "Spanish Desk", slug: "spanish-desk" });
  await sql`insert into app.team_members (team_id, user_id, email, status) values (${spanish.id}, ${ana.id}, ${ana.email}, 'paused')`;
  await sql`insert into app.team_admins (team_id, user_id) values (${spanish.id}, ${tia.id})`;

  const anaPage = await makeEvent(sql, { userId: ana.id }, { slug: "intro-call", name: "Intro call" });
  await makeEvent(sql, { userId: ana.id }, { slug: "intro-call", name: "Llamada de introducción", language: "es", parentId: anaPage.id });
  const fundingPage = await makeEvent(sql, { teamId: funding.id }, { slug: "consultation", name: "Funding consultation" });
  await makeEvent(sql, { teamId: funding.id }, { slug: "consultation", name: "Consulta de financiamiento", language: "es", parentId: fundingPage.id });
  const spanishPage = await makeEvent(sql, { teamId: spanish.id }, { slug: "llamada", name: "Spanish desk call" });
  const carlaPage = await makeEvent(sql, { userId: carla.id }, { slug: "carla-call", name: "Carla call" });
  const maraPage = await makeEvent(sql, { userId: mara.id }, { slug: "mara-review", name: "Mara review" });

  const soon = Date.now() + 2 * DAY;
  await makeBooking(sql, { eventTypeId: fundingPage.id, hosts: [{ userId: bob.id }], start: new Date(soon), end: new Date(soon + 1_800_000) });
  await makeBooking(sql, { eventTypeId: fundingPage.id, hosts: [{ userId: ana.id }], start: new Date(soon + DAY), end: new Date(soon + DAY + 1_800_000) });
  await makeBooking(sql, { eventTypeId: fundingPage.id, hosts: [{ userId: bob.id }], start: new Date(Date.now() - DAY), end: new Date(Date.now() - DAY + 1_800_000) });

  return {
    users: { admin, ana, bob, carla, paul, tia, mara },
    pages: { anaPage, fundingPage, spanishPage, carlaPage, maraPage },
  };
}

const shown = (html: string) => PAGE_NAMES.filter((name) => html.includes(`>${name}<`));

/** No link into the editor or to New booking page: every link to /event-types/... is an editor link. */
function expectReadOnly(html: string, who: string) {
  expect(html, who).not.toMatch(/href="\/event-types\//);
  expect(html, who).not.toContain("New booking page");
  expect(html, who).not.toContain("New team booking page");
  expect(html, who).not.toContain("Create booking page");
  expect(html, who).not.toContain(">Variants<");
  // One Copy link and one View page per card.
  expect(html.match(/>Copy link</g)?.length ?? 0, who).toBe(shown(html).length);
  expect(html.match(/>View page</g)?.length ?? 0, who).toBe(shown(html).length);
}

describe("Booking pages list for agents", () => {
  it("shows a plain team member their team's pages read-only, with copy links", async () => {
    const w = await world();
    const html = await listAs(w.users.bob.id);

    expect(shown(html)).toEqual(["Funding consultation"]);
    expect(html).toContain("/t/funding-advisors/consultation");
    expect(html).toContain("Copy Spanish link");
    expectReadOnly(html, "Bob");
    // Bob can read only the bookings he hosts, so the count says so.
    expect(html).toContain("1 upcoming with you");
    expect(html).toContain("Your booking pages and the pages of the teams you are on.");
  });

  it("hides the pages of teams the agent is not on, or is only pending or paused on", async () => {
    const w = await world();
    expect(shown(await listAs(w.users.carla.id)), "Carla, pending").toEqual(["Carla call"]);
    const paul = await listAs(w.users.paul.id);
    expect(shown(paul), "Paul, paused").toEqual([]);
    expect(paul).toContain("No booking pages yet");

    // Ana: her own page and Funding Advisors (member and team admin), not Spanish Desk (paused).
    const ana = await listAs(w.users.ana.id);
    expect(shown(ana)).toEqual(["Intro call", "Funding consultation"]);
    expect(ana).toContain("2 upcoming");
    expect(ana).not.toContain("upcoming with you");
    expectReadOnly(ana, "Ana");

    // A team admin who is not a member sees that team's pages.
    const tia = await listAs(w.users.tia.id);
    expect(shown(tia)).toEqual(["Spanish desk call"]);
    expectReadOnly(tia, "Tia");
  });

  it("offers the Spanish link only while the Spanish variant is on, and marks a variant that is off", async () => {
    const w = await world();
    await sql`update app.event_types set is_active = false where parent_event_type_id = ${w.pages.fundingPage.id}`;

    // The Spanish page is not found while it is off, so there is no link to copy.
    const bob = await listAs(w.users.bob.id);
    expect(shown(bob)).toEqual(["Funding consultation"]);
    expect(bob).not.toContain("Copy Spanish link");
    expect(bob).toContain(">ES off<");
    // The English page stays on.
    expect(bob).not.toContain(">Off<");
    expectReadOnly(bob, "Bob");

    // Ana's own page keeps its Spanish link: its variant is on.
    const ana = await listAs(w.users.ana.id);
    expect(shown(ana)).toEqual(["Intro call", "Funding consultation"]);
    expect(ana.match(/>Copy Spanish link</g)).toHaveLength(1);
    expect(ana.match(/>ES off</g)).toHaveLength(1);
    expect(ana.match(/>ES</g)).toHaveLength(1);

    // Admins see the same mark next to the variant.
    expect(await listAs(w.users.admin.id)).toContain(">ES off<");
  });

  it("shows each page as a card with its public link, View page, and Text reminders on while merchant texts are on", async () => {
    const w = await world();
    const base = process.env.APP_BASE_URL!.replace(/\/$/, "");
    await sql`update app.event_types set merchant_reminder_channels = '{email}' where id = ${w.pages.anaPage.id}`;
    await sql`update app.event_types set merchant_reminder_channels = '{email,sms}' where id = ${w.pages.fundingPage.id}`;
    const html = await listAs(w.users.ana.id);

    /** The markup of one card, found by the id quick search links to (/event-types#page-<id>). */
    const cardOf = (id: string) => {
      const start = html.indexOf(`id="page-${id}"`);
      expect(start, id).toBeGreaterThan(-1);
      return html.slice(html.lastIndexOf("<article", start), html.indexOf("</article>", start));
    };
    const intro = cardOf(w.pages.anaPage.id);
    expect(intro).toContain('tabindex="-1"');
    expect(intro).toContain(">Personal<");
    expect(intro).toContain(`href="${base}/ana-lopez/intro-call" target="_blank"`);
    expect(intro).not.toContain("Text reminders on");
    const funding = cardOf(w.pages.fundingPage.id);
    expect(funding).toContain(">Team: Funding Advisors<");
    expect(funding.replace(/<[^>]+>/g, "")).toContain("Round-robin · Text reminders on");
    expect(funding).toContain(`href="${base}/t/funding-advisors/consultation" target="_blank"`);
  });

  it("follows membership changes: an unpaused member sees the pages again", async () => {
    const w = await world();
    await sql`update app.team_members set status = 'active' where user_id = ${w.users.paul.id}`;
    expect(shown(await listAs(w.users.paul.id))).toEqual(["Funding consultation"]);
    await sql`update app.team_members set status = 'paused' where user_id = ${w.users.bob.id}`;
    expect(shown(await listAs(w.users.bob.id))).toEqual([]);
  });

  it("shows an admin signed in as Bob what Bob sees, read-only", async () => {
    const w = await world();
    jar.values.clear();
    await signIn(w.users.admin.id);
    expect((await startImpersonation((await getSessionUser())!, w.users.bob.id)).ok).toBe(true);
    const html = renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({}) }));
    expect(shown(html)).toEqual(["Funding consultation"]);
    expectReadOnly(html, "admin as Bob");
  });
});

describe("Booking pages list for managers", () => {
  it("shows every page read-only, grouped by team and owner", async () => {
    const w = await world();
    const html = await listAs(w.users.mara.id);

    expect(shown(html).sort()).toEqual([...PAGE_NAMES].sort());
    expectReadOnly(html, "Mara");
    // Her own page under "Your booking pages", then teams, then other people's personal pages.
    const order = ["Your booking pages", "Mara review", "Funding Advisors", "Funding consultation", "Spanish Desk", "Spanish desk call", "Ana Lopez", "Intro call", "Carla Diaz", "Carla call"];
    const at = order.map((text) => html.indexOf(text));
    expect(at.every((i) => i >= 0), JSON.stringify(Object.fromEntries(order.map((t, i) => [t, at[i]])))).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(html.match(/\(personal pages\)/g)).toHaveLength(2);
    expect(html).toContain("/ana-lopez/intro-call");
    expect(html).toContain("/carla-diaz/carla-call");
    expect(html).toContain("/t/spanish-desk/llamada");
    expect(html).toContain("2 upcoming");
    expect(html).not.toContain("upcoming with you");
    expect(html).toContain("Every booking page, by team and owner.");
  });
});

describe("Booking pages list for admins", () => {
  it("is the management view: every page, with editor links and New buttons", async () => {
    const w = await world();
    const html = await listAs(w.users.admin.id);

    expect(shown(html).sort()).toEqual([...PAGE_NAMES].sort());
    for (const page of Object.values(w.pages)) expect(html).toContain(`href="/event-types/${page.id}"`);
    expect(html).toContain('href="/event-types/new"');
    expect(html).toContain("New team booking page");
    expect(html).toContain(`href="/event-types/${w.pages.fundingPage.id}/variants"`);
    expect(html).toContain("Your booking pages, team pages and other users&#x27; pages.");
    expect(html).not.toContain("upcoming with you");
  });
});
