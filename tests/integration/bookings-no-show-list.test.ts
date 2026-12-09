import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The bookings list (/bookings) and no-shows (spec 6.6): the Host column, the noShow filter, the
 * No-show badge and the primary host and team filters. The page runs its real session and RLS
 * code against the test database; only the request is stood in.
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

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The text of each cell of the list row that shows this invitee. */
function rowCells(html: string, invitee: string): string[] {
  const row = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]).find((r) => r.includes(invitee));
  if (!row) throw new Error(`no row for ${invitee}`);
  return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => text(m[1]));
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("Host column", () => {
  it("shows only the current host after a swap, and every current host of a collective booking", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const ana = await makeHost(sql, { name: "Ana Lopez" });
    const bob = await makeHost(sql, { name: "Bob Smith" });
    const team = await makeTeam(sql, [ana.id, bob.id], { name: "Funding Advisors" });
    const page = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation" });
    const start = new Date(Date.now() + 2 * DAY);
    const end = new Date(start.getTime() + HOUR / 2);

    const swapped = await makeBooking(sql, { eventTypeId: page.id, hosts: [{ userId: ana.id }], start, end, inviteeName: "Sam Swapped" });
    await sql`update app.booking_hosts set reassigned_at = now(), active = false where booking_id = ${swapped}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assignment)
      values (${swapped}, ${bob.id}, 'primary', tstzrange(${start}, ${end}), true, 'swap')
    `;
    const later = new Date(start.getTime() + 2 * HOUR);
    await makeBooking(sql, {
      eventTypeId: page.id,
      hosts: [{ userId: ana.id }, { userId: bob.id, role: "collective" }],
      start: later,
      end: new Date(later.getTime() + HOUR / 2),
      inviteeName: "Cole Collective",
    });

    const html = await bookingsAs(admin.id);
    expect(rowCells(html, "Sam Swapped")[3]).toBe("Bob Smith");
    expect(rowCells(html, "Cole Collective")[3]).toBe("Ana Lopez, Bob Smith");
  });
});

const { getSessionUser } = await import("@/server/auth/session");
const { startImpersonation } = await import("@/server/auth/impersonation");

/** Signs the admin in and starts signing them in as the target, then renders the list. */
async function bookingsAsImpersonated(adminId: string, targetId: string, params: Record<string, string> = {}): Promise<string> {
  jar.values.clear();
  await signIn(adminId);
  const res = await startImpersonation((await getSessionUser())!, targetId);
  expect(res.ok).toBe(true);
  return renderToStaticMarkup(await BookingsPage({ searchParams: Promise.resolve(params) }));
}

/** Invitee names of the list rows, sorted. */
function invitees(html: string): string[] {
  return [...html.matchAll(/<div class="font-medium text-navy">([^<]*)<\/div>/g)].map((m) => m[1]).sort();
}

/** Option values of the noShow select, without the placeholder. */
function noShowOptions(html: string): string[] {
  const select = html.match(/<select[^>]*name="noShow"[^>]*>([\s\S]*?)<\/select>/);
  if (!select) throw new Error("no noShow filter");
  return [...select[1].matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]).filter(Boolean);
}

/**
 * Past bookings. On the Funding Advisors page (team admin Tia, not a member), hosted by Ana: Mia
 * (merchant no-show), Rita (rep no-show, record mode), Nora (rep, notify, open dispute), Carl
 * (none), Cleo (rep, notify, cleared) and Una (merchant, undone). On Olivia's own page, hosted by
 * Olivia: Otto (rep, record) and Pia (rep, notify). Mara is a manager and Uma an unrelated agent.
 */
async function noShowWorld() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const mara = await makeUser(sql, { role: "manager", name: "Mara Manager" });
  const ana = await makeHost(sql, { name: "Ana Lopez" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin" });
  const olivia = await makeHost(sql, { name: "Olivia Owner" });
  const uma = await makeHost(sql, { name: "Uma Unrelated" });
  const team = await makeTeam(sql, [ana.id], { name: "Funding Advisors" });
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${tia.id})`;
  const teamPage = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation" });
  const ownPage = await makeEvent(sql, { userId: olivia.id }, { name: "Olivia intro" });

  let n = 0;
  const booking = async (eventTypeId: string, inviteeName: string, hostId = ana.id) => {
    const start = new Date(Date.now() - 3 * DAY + n++ * HOUR);
    return makeBooking(sql, { eventTypeId, hosts: [{ userId: hostId }], start, end: new Date(start.getTime() + HOUR / 2), inviteeName });
  };
  const merchant = (bookingId: string, undone = false) =>
    undone
      ? sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, undone_at, undone_by, undone_by_role, undo_reason)
            values (${bookingId}, 'merchant', ${ana.id}, 'host', 'web', now(), ${ana.id}, 'host', 'Marked by mistake')`
      : sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note)
            values (${bookingId}, 'merchant', ${ana.id}, 'host', 'web', 'Merchant did not join')`;
  const rep = (bookingId: string, mode: "record" | "notify", extra: { disputed?: boolean; cleared?: boolean; userId?: string } = {}) => sql`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by,
                                      undone_at, undone_by, undone_by_role, undo_reason)
    values (${bookingId}, 'rep', ${extra.userId ?? ana.id}, 'system', 'system', ${mode},
            ${extra.disputed ? new Date() : null}, ${extra.disputed ? ana.id : null},
            ${extra.cleared ? new Date() : null}, ${extra.cleared ? admin.id : null}, ${extra.cleared ? "admin" : null},
            ${extra.cleared ? "Rep was on the call" : null})
  `;

  await merchant(await booking(teamPage.id, "Mia Merchant"));
  await rep(await booking(teamPage.id, "Rita Record"), "record");
  await rep(await booking(teamPage.id, "Nora Notify"), "notify", { disputed: true });
  await booking(teamPage.id, "Carl Clean");
  await rep(await booking(teamPage.id, "Cleo Cleared"), "notify", { cleared: true });
  await merchant(await booking(teamPage.id, "Una Undone"), true);
  await rep(await booking(ownPage.id, "Otto Owner", olivia.id), "record", { userId: olivia.id });
  await rep(await booking(ownPage.id, "Pia Paged", olivia.id), "notify", { userId: olivia.id });

  return { admin, mara, ana, tia, olivia, uma, team, teamPage };
}

const past = (noShow?: string): Record<string, string> => (noShow ? { tab: "past", noShow } : { tab: "past" });
const ALL_PAST = ["Carl Clean", "Cleo Cleared", "Mia Merchant", "Nora Notify", "Otto Owner", "Pia Paged", "Rita Record", "Una Undone"];
const TEAM_PAST = ["Carl Clean", "Cleo Cleared", "Mia Merchant", "Nora Notify", "Rita Record", "Una Undone"];

describe("noShow filter", () => {
  it("matches record and notify rep rows for admins and managers", async () => {
    const w = await noShowWorld();
    for (const viewer of [w.admin.id, w.mara.id]) {
      expect(invitees(await bookingsAs(viewer, past("merchant")))).toEqual(["Mia Merchant"]);
      expect(invitees(await bookingsAs(viewer, past("rep")))).toEqual(["Nora Notify", "Otto Owner", "Pia Paged", "Rita Record"]);
      expect(invitees(await bookingsAs(viewer, past("rep_disputed")))).toEqual(["Nora Notify"]);
      expect(invitees(await bookingsAs(viewer, past("any")))).toEqual(["Mia Merchant", "Nora Notify", "Otto Owner", "Pia Paged", "Rita Record"]);
      expect(invitees(await bookingsAs(viewer, past("none")))).toEqual(["Carl Clean", "Cleo Cleared", "Una Undone"]);
      expect(invitees(await bookingsAs(viewer, past()))).toEqual(ALL_PAST);
    }
  });

  it("matches only notify rep rows for the charged host; record rows count as none", async () => {
    const w = await noShowWorld();
    expect(invitees(await bookingsAs(w.ana.id, past("merchant")))).toEqual(["Mia Merchant"]);
    expect(invitees(await bookingsAs(w.ana.id, past("rep")))).toEqual(["Nora Notify"]);
    expect(invitees(await bookingsAs(w.ana.id, past("any")))).toEqual(["Mia Merchant", "Nora Notify"]);
    expect(invitees(await bookingsAs(w.ana.id, past("none")))).toEqual(["Carl Clean", "Cleo Cleared", "Rita Record", "Una Undone"]);
  });

  it("matches only notify rep rows for the team admin and the page owner and host, within what they can read", async () => {
    const w = await noShowWorld();
    expect(invitees(await bookingsAs(w.tia.id, past("rep")))).toEqual(["Nora Notify"]);
    expect(invitees(await bookingsAs(w.tia.id, past("any")))).toEqual(["Mia Merchant", "Nora Notify"]);
    expect(invitees(await bookingsAs(w.tia.id, past("none")))).toEqual(["Carl Clean", "Cleo Cleared", "Rita Record", "Una Undone"]);
    expect(invitees(await bookingsAs(w.olivia.id, past("rep")))).toEqual(["Pia Paged"]);
    expect(invitees(await bookingsAs(w.olivia.id, past("none")))).toEqual(["Otto Owner"]);
  });

  it("shows an unrelated agent nothing", async () => {
    const w = await noShowWorld();
    for (const f of ["merchant", "rep", "any", "none"]) {
      const html = await bookingsAs(w.uma.id, past(f));
      expect(invitees(html)).toEqual([]);
      expect(html).toContain("No past bookings");
    }
  });

  it("offers the disputed filter to admins and managers only, and ignores it from anyone else", async () => {
    const w = await noShowWorld();
    for (const viewer of [w.admin.id, w.mara.id]) {
      expect(noShowOptions(await bookingsAs(viewer, past()))).toEqual(["any", "merchant", "rep", "rep_disputed", "none"]);
    }
    for (const viewer of [w.ana.id, w.tia.id, w.olivia.id, w.uma.id]) {
      expect(noShowOptions(await bookingsAs(viewer, past()))).toEqual(["any", "merchant", "rep", "none"]);
    }
    // The host's own notify row is disputed, but the filter is not theirs: the value is dropped.
    expect(invitees(await bookingsAs(w.ana.id, past("rep_disputed")))).toEqual(TEAM_PAST);
  });

  it("gives an admin signed in as the host the host's result", async () => {
    const w = await noShowWorld();
    expect(invitees(await bookingsAsImpersonated(w.admin.id, w.ana.id, past("rep")))).toEqual(["Nora Notify"]);
    expect(invitees(await bookingsAsImpersonated(w.admin.id, w.ana.id, past("none")))).toEqual(["Carl Clean", "Cleo Cleared", "Rita Record", "Una Undone"]);
    const html = await bookingsAsImpersonated(w.admin.id, w.ana.id, past("rep_disputed"));
    expect(noShowOptions(html)).not.toContain("rep_disputed");
    expect(invitees(html)).toEqual(TEAM_PAST);
  });

  it("narrows rep no-shows to one mode for admins and managers, and ignores the mode from anyone else", async () => {
    const w = await noShowWorld();
    for (const viewer of [w.admin.id, w.mara.id]) {
      expect(invitees(await bookingsAs(viewer, { ...past("rep"), repMode: "notify" }))).toEqual(["Nora Notify", "Pia Paged"]);
      expect(invitees(await bookingsAs(viewer, { ...past("rep"), repMode: "record" }))).toEqual(["Otto Owner", "Rita Record"]);
      // Without a rep no-show filter the mode does nothing.
      expect(invitees(await bookingsAs(viewer, { ...past(), repMode: "record" }))).toEqual(ALL_PAST);
      expect(invitees(await bookingsAs(viewer, { ...past("rep"), repMode: "other" }))).toEqual(["Nora Notify", "Otto Owner", "Pia Paged", "Rita Record"]);
    }
    const html = await bookingsAs(w.admin.id, { ...past("rep"), repMode: "record" });
    expect(text(html)).toContain("Rep no-show mode: Shadow record");
    expect(html).toContain('href="/bookings?tab=past&amp;noShow=rep"');
    expect(html).toContain('<input type="hidden" name="repMode" value="record"/>');
    expect(html).toContain('href="/bookings?tab=upcoming&amp;noShow=rep&amp;repMode=record"');
    for (const viewer of [w.ana.id, w.tia.id]) {
      const own = await bookingsAs(viewer, { ...past("rep"), repMode: "record" });
      expect(invitees(own)).toEqual(["Nora Notify"]);
      expect(own).not.toContain('name="repMode"');
    }
  });

  it("keeps the filter in the tab and page links, selects it, and ignores unknown values", async () => {
    const w = await noShowWorld();
    const html = await bookingsAs(w.admin.id, past("rep"));
    expect(html).toContain('href="/bookings?tab=upcoming&amp;noShow=rep"');
    expect(html).toMatch(/<option value="rep" selected="">Rep no-show<\/option>/);
    expect(invitees(await bookingsAs(w.admin.id, past("everything")))).toEqual(ALL_PAST);
  });
});

describe("No-show badge", () => {
  const status = (html: string, invitee: string) => rowCells(html, invitee)[4];

  it("marks merchant, notify and shadow rows for admins and managers, and nothing undone or cleared", async () => {
    const w = await noShowWorld();
    for (const viewer of [w.admin.id, w.mara.id]) {
      const html = await bookingsAs(viewer, past());
      expect(status(html, "Mia Merchant")).toBe("Confirmed No-show : Merchant no-show");
      expect(status(html, "Nora Notify")).toBe("Confirmed No-show : Rep no-show");
      expect(status(html, "Rita Record")).toBe("Confirmed No-show : Rep no-show (shadow record)");
      expect(status(html, "Otto Owner")).toBe("Confirmed No-show : Rep no-show (shadow record)");
      for (const name of ["Carl Clean", "Cleo Cleared", "Una Undone"]) expect(status(html, name)).toBe("Confirmed");
    }
  });

  it("names both kinds when a booking has a merchant mark and a rep record", async () => {
    const w = await noShowWorld();
    const [nora] = await sql<{ id: string }[]>`select id from app.bookings where invitee_name = 'Nora Notify'`;
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${nora.id}, 'merchant', ${w.ana.id}, 'host', 'web')`;
    expect(status(await bookingsAs(w.admin.id, past()), "Nora Notify")).toBe("Confirmed No-show : Merchant no-show, Rep no-show");
    expect(status(await bookingsAs(w.ana.id, past()), "Nora Notify")).toBe("Confirmed No-show : Merchant no-show, Rep no-show");
  });

  it("never shows a record-mode row to the charged host, the team admin or the page owner", async () => {
    const w = await noShowWorld();
    const host = await bookingsAs(w.ana.id, past());
    expect(status(host, "Rita Record")).toBe("Confirmed");
    expect(status(host, "Nora Notify")).toBe("Confirmed No-show : Rep no-show");
    expect(status(host, "Mia Merchant")).toBe("Confirmed No-show : Merchant no-show");
    const teamAdmin = await bookingsAs(w.tia.id, past());
    expect(status(teamAdmin, "Rita Record")).toBe("Confirmed");
    expect(status(teamAdmin, "Nora Notify")).toBe("Confirmed No-show : Rep no-show");
    const owner = await bookingsAs(w.olivia.id, past());
    expect(status(owner, "Otto Owner")).toBe("Confirmed");
    expect(status(owner, "Pia Paged")).toBe("Confirmed No-show : Rep no-show");
    for (const html of [host, teamAdmin, owner, await bookingsAsImpersonated(w.admin.id, w.ana.id, past())]) {
      expect(text(html)).not.toMatch(/shadow/i);
      expect(html).not.toContain("shadow record");
      expect(html).not.toContain("Rep no-show disputed");
    }
  });

  it("only reads: rendering the list enqueues no job and writes no audit entry", async () => {
    const w = await noShowWorld();
    for (const viewer of [w.admin.id, w.mara.id, w.ana.id, w.tia.id]) {
      for (const f of [undefined, "merchant", "rep", "any", "none"]) await bookingsAs(viewer, past(f));
    }
    expect(await sql`select id from app.jobs`).toEqual([]);
    expect(await sql`select id from app.audit_log where action not like 'user.impersonate%'`).toEqual([]);
  });
});

describe("Primary host and team filters", () => {
  it("lists the bookings whose current primary host is the given user, not co-hosted or reassigned-away ones", async () => {
    const w = await noShowWorld();
    const start = new Date(Date.now() - 2 * DAY);
    const end = new Date(start.getTime() + HOUR / 2);
    await makeBooking(sql, {
      eventTypeId: w.teamPage.id,
      hosts: [{ userId: w.tia.id }, { userId: w.ana.id, role: "collective" }],
      start,
      end,
      inviteeName: "Cora Cohost",
    });
    const later = new Date(start.getTime() + 2 * HOUR);
    const moved = await makeBooking(sql, { eventTypeId: w.teamPage.id, hosts: [{ userId: w.ana.id }], start: later, end: new Date(later.getTime() + HOUR / 2), inviteeName: "Rex Reassigned" });
    await sql`update app.booking_hosts set reassigned_at = now(), active = false where booking_id = ${moved}`;
    await sql`insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active) values (${moved}, ${w.tia.id}, 'primary', tstzrange(${later}, ${new Date(later.getTime() + HOUR / 2)}), true)`;

    expect(invitees(await bookingsAs(w.admin.id, { tab: "past", host: w.ana.id }))).toEqual(TEAM_PAST);
    expect(invitees(await bookingsAs(w.admin.id, { tab: "past", host: w.tia.id }))).toEqual(["Cora Cohost", "Rex Reassigned"]);
    expect(invitees(await bookingsAs(w.mara.id, { tab: "past", host: w.ana.id, noShow: "rep" }))).toEqual(["Nora Notify", "Rita Record"]);
    expect(invitees(await bookingsAs(w.admin.id, { tab: "past", team: w.team.id }))).toEqual([...TEAM_PAST, "Cora Cohost", "Rex Reassigned"].sort());
    expect(invitees(await bookingsAs(w.admin.id, { tab: "past", team: w.team.id, host: w.olivia.id }))).toEqual([]);
  });

  it("still applies row-level security: other people's bookings stay hidden", async () => {
    const w = await noShowWorld();
    expect(invitees(await bookingsAs(w.olivia.id, { tab: "past", host: w.ana.id }))).toEqual([]);
    expect(invitees(await bookingsAs(w.olivia.id, { tab: "past", team: w.team.id }))).toEqual([]);
    expect(invitees(await bookingsAs(w.ana.id, { tab: "past", host: w.olivia.id }))).toEqual([]);
    expect(invitees(await bookingsAs(w.uma.id, { tab: "past", host: w.ana.id }))).toEqual([]);
  });

  it("shows each filter as a chip with a link that removes it, and keeps it in the form and links", async () => {
    const w = await noShowWorld();
    const html = await bookingsAs(w.admin.id, { tab: "past", host: w.ana.id, team: w.team.id, noShow: "rep" });
    const chips = html.match(/<ul[^>]*aria-label="More filters"[^>]*>([\s\S]*?)<\/ul>/);
    expect(chips).not.toBeNull();
    expect(text(chips![1])).toBe("Primary host: Ana Lopez Remove filter Primary host Team: Funding Advisors Remove filter Team");
    expect(chips![1]).toContain(`href="/bookings?tab=past&amp;noShow=rep&amp;team=${w.team.id}"`);
    expect(chips![1]).toContain(`href="/bookings?tab=past&amp;noShow=rep&amp;host=${w.ana.id}"`);
    expect(html).toContain(`<input type="hidden" name="host" value="${w.ana.id}"/>`);
    expect(html).toContain(`<input type="hidden" name="team" value="${w.team.id}"/>`);
    expect(html).toContain(`href="/bookings?tab=upcoming&amp;noShow=rep&amp;host=${w.ana.id}&amp;team=${w.team.id}"`);
  });

  it("ignores values that are not ids, and shows no chips without these filters", async () => {
    const w = await noShowWorld();
    const html = await bookingsAs(w.admin.id, { tab: "past", host: "ana", team: "1; drop table x" });
    expect(invitees(html)).toEqual(ALL_PAST);
    expect(html).not.toContain('aria-label="More filters"');
    expect(html).not.toContain('name="host"');
  });
});
