import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The Event type filter on /bookings. RLS lets every team member read the team's pages,
 * whatever their membership status, so the page applies the Teams visibility rule itself:
 * agents get their own pages, the pages of teams they see on /teams (an active membership or a
 * team admin row) and the pages of bookings they can read. Managers and admins get every page.
 */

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
const { default: BookingsPage } = await import("@/app/(app)/bookings/page");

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

async function bookingsAs(userId: string, params: Record<string, string> = {}): Promise<string> {
  jar.values.clear();
  await signIn(userId);
  return renderToStaticMarkup(await BookingsPage({ searchParams: Promise.resolve(params) }));
}

/** The labels of the Event type filter options, without the "All event types" placeholder. */
function filterOptions(html: string): string[] {
  const select = html.match(/<select[^>]*name="eventType"[^>]*>([\s\S]*?)<\/select>/);
  if (!select) throw new Error("no event type filter");
  return [...select[1].matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)]
    .filter((m) => m[1] !== "")
    .map((m) => m[2].replace(/&#x27;/g, "'"))
    .sort();
}

const DAY = 86_400_000;
const ALL = [
  "Ana intro",
  "Carla call",
  "Consulta de financiamiento (ES)",
  "Funding consultation",
  "Funding renewal",
  "Paul call",
  "Spanish desk call",
];

/**
 * Funding Advisors: Ana (active member and team admin), Bob (active member), Paul (paused; he
 * hosted an upcoming booking on Funding consultation while he was active) and Carla (pending
 * onboarding). Spanish Desk: Ana is paused there and Tia is its team admin, not a member.
 * Mara is a manager.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const ana = await makeHost(sql, { name: "Ana Lopez", slug: "ana-lopez" });
  const bob = await makeHost(sql, { name: "Bob Smith", slug: "bob-smith" });
  const paul = await makeHost(sql, { name: "Paul Paused", slug: "paul-paused" });
  const carla = await makeHost(sql, { name: "Carla Pending", slug: "carla-pending" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin", slug: "tia-teamadmin" });
  const mara = await makeHost(sql, { name: "Mara Manager", slug: "mara-manager" });
  await sql`update app.users set role = 'manager' where id = ${mara.id}`;

  const funding = await makeTeam(sql, [ana.id, bob.id, paul.id], { name: "Funding Advisors", slug: "funding-advisors" });
  await sql`insert into app.team_members (team_id, user_id, email, status) values (${funding.id}, ${carla.id}, ${carla.email}, 'pending_onboarding')`;
  await sql`insert into app.team_admins (team_id, user_id) values (${funding.id}, ${ana.id})`;
  const spanish = await makeTeam(sql, [], { name: "Spanish Desk", slug: "spanish-desk" });
  await sql`insert into app.team_members (team_id, user_id, email, status) values (${spanish.id}, ${ana.id}, ${ana.email}, 'paused')`;
  await sql`insert into app.team_admins (team_id, user_id) values (${spanish.id}, ${tia.id})`;

  await makeEvent(sql, { userId: ana.id }, { slug: "intro", name: "Ana intro" });
  await makeEvent(sql, { userId: paul.id }, { slug: "paul-call", name: "Paul call" });
  await makeEvent(sql, { userId: carla.id }, { slug: "carla-call", name: "Carla call" });
  const consultation = await makeEvent(sql, { teamId: funding.id }, { slug: "consultation", name: "Funding consultation" });
  await makeEvent(sql, { teamId: funding.id }, { slug: "consultation", name: "Consulta de financiamiento", language: "es", parentId: consultation.id });
  await makeEvent(sql, { teamId: funding.id }, { slug: "renewal", name: "Funding renewal" });
  await makeEvent(sql, { teamId: spanish.id }, { slug: "llamada", name: "Spanish desk call" });

  const soon = Date.now() + 2 * DAY;
  await makeBooking(sql, {
    eventTypeId: consultation.id,
    hosts: [{ userId: paul.id }],
    start: new Date(soon),
    end: new Date(soon + 1_800_000),
    inviteeName: "Pat Merchant",
  });
  await sql`update app.team_members set status = 'paused' where team_id = ${funding.id} and user_id = ${paul.id}`;

  return { users: { admin, ana, bob, paul, carla, tia, mara }, pages: { consultation } };
}

describe("Bookings event type filter", () => {
  it("lists an active member's team pages, and not the pages of teams they are not on", async () => {
    const w = await world();
    expect(filterOptions(await bookingsAs(w.users.bob.id))).toEqual(["Consulta de financiamiento (ES)", "Funding consultation", "Funding renewal"]);
  });

  it("does not list the pages of a team where the agent is only pending onboarding", async () => {
    const w = await world();
    expect(filterOptions(await bookingsAs(w.users.carla.id))).toEqual(["Carla call"]);
  });

  it("lists only the pages of their own bookings on a team where the agent is paused", async () => {
    const w = await world();
    const html = await bookingsAs(w.users.paul.id);
    expect(filterOptions(html)).toEqual(["Funding consultation", "Paul call"]);
    expect(html).toContain("Pat Merchant");

    // The filter still finds his booking.
    const filtered = await bookingsAs(w.users.paul.id, { eventType: w.pages.consultation.id });
    expect(filtered).toContain("Pat Merchant");
  });

  it("does not list the page of a booking the paused agent was reassigned away from", async () => {
    const w = await world();
    const [renewal] = await sql<{ id: string }[]>`select id from app.event_types where name = 'Funding renewal'`;
    const start = Date.now() + 3 * DAY;
    const bookingId = await makeBooking(sql, {
      eventTypeId: renewal.id,
      hosts: [{ userId: w.users.paul.id }],
      start: new Date(start),
      end: new Date(start + 1_800_000),
      inviteeName: "Riley Reassigned",
    });
    await sql`update app.booking_hosts set reassigned_at = now(), active = false where booking_id = ${bookingId}`;
    await sql`insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active) values (${bookingId}, ${w.users.bob.id}, 'primary', tstzrange(${new Date(start)}, ${new Date(start + 1_800_000)}), true)`;

    const html = await bookingsAs(w.users.paul.id);
    expect(filterOptions(html)).toEqual(["Funding consultation", "Paul call"]);
    expect(html).not.toContain("Riley Reassigned");
  });

  it("follows the Teams rule for team admins and paused memberships", async () => {
    const w = await world();
    // Ana: her page and Funding Advisors (member and team admin), not Spanish Desk (paused).
    expect(filterOptions(await bookingsAs(w.users.ana.id))).toEqual(["Ana intro", "Consulta de financiamiento (ES)", "Funding consultation", "Funding renewal"]);
    // A team admin who is not a member gets the team's pages.
    expect(filterOptions(await bookingsAs(w.users.tia.id))).toEqual(["Spanish desk call"]);
  });

  it("lists every page for managers and admins", async () => {
    const w = await world();
    expect(filterOptions(await bookingsAs(w.users.mara.id))).toEqual(ALL);
    expect(filterOptions(await bookingsAs(w.users.admin.id))).toEqual(ALL);
  });
});
