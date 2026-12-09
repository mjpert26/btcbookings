import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The team page's Distribution card (spec 6.6): bookings per current primary host, with merchant
 * and rep no-show counts read under the viewer's row-level security. Team admins count only
 * notify-mode rep rows; admins and managers count record-mode rows too.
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
const { default: TeamPage } = await import("@/app/(app)/teams/[id]/page");
const { loadTeamDistribution } = await import("@/server/teams/distribution");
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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set("btc_session", token);
}

const renderTeam = async (teamId: string) => renderToStaticMarkup(await TeamPage({ params: Promise.resolve({ id: teamId }), searchParams: Promise.resolve({}) }));

async function teamPageAs(userId: string, teamId: string): Promise<string> {
  jar.values.clear();
  await signIn(userId);
  return renderTeam(teamId);
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

/** The Distribution table rows as [host, bookings, share, cancelled, merchant no-shows, rep no-shows]. */
function distribution(html: string): string[][] {
  const table = html.match(/<caption class="sr-only">Bookings per host\.[\s\S]*?<\/table>/);
  if (!table) throw new Error("no Distribution table");
  return [...table[0].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => text(c[1])));
}

/**
 * Funding Advisors: members Ana and Bob; Tia is its team admin (not a member); Max is a manager
 * and a team admin; Mara a manager. Bookings in the last days: Ana has a merchant no-show, a
 * record-mode rep no-show and a notify-mode one; a booking swapped from Ana to Bob; Bob has a
 * cancellation, a cleared rep no-show and an undone merchant mark.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const mara = await makeUser(sql, { role: "manager", name: "Mara Manager" });
  const ana = await makeHost(sql, { name: "Ana Lopez" });
  const bob = await makeHost(sql, { name: "Bob Smith" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin" });
  const max = await makeHost(sql, { name: "Max Manager" });
  await sql`update app.users set role = 'manager' where id = ${max.id}`;
  const team = await makeTeam(sql, [ana.id, bob.id], { name: "Funding Advisors" });
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${tia.id}), (${team.id}, ${max.id})`;
  const page = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation" });

  let n = 0;
  const booking = async (host: string, status?: "cancelled") => {
    const start = new Date(Date.now() - 4 * DAY + n++ * HOUR);
    return makeBooking(sql, { eventTypeId: page.id, hosts: [{ userId: host }], start, end: new Date(start.getTime() + HOUR / 2), status });
  };
  const rep = (bookingId: string, userId: string, mode: "record" | "notify", cleared = false) => sql`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by_role)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}, ${cleared ? new Date() : null}, ${cleared ? "admin" : null})
  `;
  const merchant = (bookingId: string, undone = false) => sql`
    insert into app.booking_no_shows (booking_id, kind, marked_by_role, source, undone_at, undone_by_role)
    values (${bookingId}, 'merchant', 'admin', 'web', ${undone ? new Date() : null}, ${undone ? "admin" : null})
  `;

  await merchant(await booking(ana.id));
  await rep(await booking(ana.id), ana.id, "record");
  await rep(await booking(ana.id), ana.id, "notify");
  const swapped = await booking(ana.id);
  const [range] = await sql<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${swapped}`;
  await sql`update app.booking_hosts set reassigned_at = now(), active = false where booking_id = ${swapped}`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assignment)
    values (${swapped}, ${bob.id}, 'primary', tstzrange(${range.start_at}, ${range.end_at}), true, 'swap')
  `;
  await booking(bob.id, "cancelled");
  await rep(await booking(bob.id), bob.id, "notify", true);
  await merchant(await booking(bob.id), true);

  return { admin, mara, ana, bob, tia, max, team };
}

async function countsAs(userId: string, teamId: string) {
  return withUser(userId, (tx) => loadTeamDistribution(tx, { teamId, fromAt: new Date(Date.now() - 30 * DAY), toAt: new Date(Date.now() + DAY) }));
}

const ALL = [
  { user_id: "ana", name: "Ana Lopez", booked: 3, cancelled: 0, merchant_no_shows: 1, rep_no_shows: 2 },
  { user_id: "bob", name: "Bob Smith", booked: 3, cancelled: 1, merchant_no_shows: 0, rep_no_shows: 0 },
];

describe("loadTeamDistribution", () => {
  it("counts a swapped booking once, for its current primary host, and every active no-show for admins and managers", async () => {
    const w = await world();
    const named = (rows: Awaited<ReturnType<typeof countsAs>>) => rows.map((r) => ({ ...r, user_id: r.user_id === w.ana.id ? "ana" : r.user_id === w.bob.id ? "bob" : r.user_id }));
    expect(named(await countsAs(w.admin.id, w.team.id))).toEqual(ALL);
    expect(named(await countsAs(w.mara.id, w.team.id))).toEqual(ALL);
    // A manager who is also a team admin sees every row.
    expect(named(await countsAs(w.max.id, w.team.id))).toEqual(ALL);
  });

  it("counts only notify-mode rep no-shows for a team admin", async () => {
    const w = await world();
    const rows = await countsAs(w.tia.id, w.team.id);
    expect(rows.map((r) => [r.name, r.booked, r.cancelled, r.merchant_no_shows, r.rep_no_shows])).toEqual([
      ["Ana Lopez", 3, 0, 1, 1],
      ["Bob Smith", 3, 1, 0, 0],
    ]);
  });

  it("counts only the date range and the team's pages", async () => {
    const w = await world();
    const other = await makeTeam(sql, [w.ana.id], { name: "Spanish Desk" });
    const otherPage = await makeEvent(sql, { teamId: other.id }, { name: "Consulta" });
    const start = new Date(Date.now() - 2 * DAY);
    await makeBooking(sql, { eventTypeId: otherPage.id, hosts: [{ userId: w.ana.id }], start, end: new Date(start.getTime() + HOUR / 2) });
    const old = new Date(Date.now() - 40 * DAY);
    const [page] = await sql<{ id: string }[]>`select id from app.event_types where name = 'Funding consultation'`;
    await makeBooking(sql, { eventTypeId: page.id, hosts: [{ userId: w.ana.id }], start: old, end: new Date(old.getTime() + HOUR / 2) });
    expect((await countsAs(w.admin.id, w.team.id)).map((r) => r.booked)).toEqual([3, 3]);
  });
});

describe("Team page Distribution card", () => {
  it("shows the no-show columns to team admins, under their row-level security", async () => {
    const w = await world();
    expect(distribution(await teamPageAs(w.admin.id, w.team.id))).toEqual([
      ["Host", "Bookings", "Share", "Cancelled", "Merchant no-shows", "Rep no-shows"],
      ["Ana Lopez", "3", "50%", "0", "1", "2"],
      ["Bob Smith", "3", "50%", "1", "0", "0"],
    ]);
    expect(distribution(await teamPageAs(w.tia.id, w.team.id)).slice(1)).toEqual([
      ["Ana Lopez", "3", "50%", "0", "1", "1"],
      ["Bob Smith", "3", "50%", "1", "0", "0"],
    ]);
    expect(distribution(await teamPageAs(w.max.id, w.team.id))[1]).toEqual(["Ana Lopez", "3", "50%", "0", "1", "2"]);
  });

  it("gives an admin signed in as the team admin the team admin's counts", async () => {
    const w = await world();
    jar.values.clear();
    await signIn(w.admin.id);
    expect((await startImpersonation((await getSessionUser())!, w.tia.id)).ok).toBe(true);
    expect(distribution(await renderTeam(w.team.id))[1]).toEqual(["Ana Lopez", "3", "50%", "0", "1", "1"]);
  });

  it("shows the Distribution card read only to a manager who is not a team admin (spec section 1)", async () => {
    const w = await world();
    const html = await teamPageAs(w.mara.id, w.team.id);
    expect(distribution(html).slice(1)).toEqual([
      ["Ana Lopez", "3", "50%", "0", "1", "2"],
      ["Bob Smith", "3", "50%", "1", "0", "0"],
    ]);
    // The limited view stays: no roster, team admin list or membership log.
    expect(html).toContain("Your membership");
    expect(html).not.toContain("Membership log");
    expect(html).not.toContain(`id="admins-h"`);
  });

  it("shows no Distribution card to a member who is not a team admin", async () => {
    const w = await world();
    const html = await teamPageAs(w.ana.id, w.team.id);
    expect(html).not.toContain("Distribution");
    expect(html).not.toContain("Rep no-shows");
  });
});
