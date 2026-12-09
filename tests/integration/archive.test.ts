import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * Archiving booking pages and teams (migration 20261209150000_archive.sql). Admins archive and
 * restore from the editor and the team page; the actions run under the admin's RLS and write
 * the audit entry in the same transaction. Archived pages are never bookable or listed
 * publicly, an archived team's public pages are not found, and existing bookings still load.
 * The internal lists hide archived rows unless ?archived=1.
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
const { default: EventTypesPage } = await import("@/app/(app)/event-types/page");
const { default: TeamsPage } = await import("@/app/(app)/teams/page");
const { archiveEventTypeAction, restoreEventTypeAction, createSpanishVariantAction } = await import("@/app/(app)/event-types/_actions");
const { archiveTeamAction, restoreTeamAction } = await import("@/app/(app)/teams/_actions");
const { bookable, findOwner, listPublicEventTypes, loadEventTypeById, loadEventTypeForBooking, loadPublicEventType } = await import("@/server/booking/load");
const { eventTypePath } = await import("@/server/home/destination");
const { updateEventType } = await import("@/server/api/services/eventTypes");
const { loadActiveUser } = await import("@/server/auth/session");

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
  jar.values.clear();
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set("btc_session", token);
}

const DAY = 86_400_000;

async function audit(action: string) {
  return sql<{ actor_user_id: string; entity_id: string; before: Record<string, unknown>; after: Record<string, unknown> }[]>`
    select actor_user_id, entity_id, before, after from app.audit_log where action = ${action}
  `;
}

async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const ana = await makeHost(sql, { name: "Ana Lopez", slug: "ana-lopez" });
  const team = await makeTeam(sql, [ana.id], { name: "Funding Advisors", slug: "funding-advisors" });
  const intro = await makeEvent(sql, { userId: ana.id }, { slug: "intro-call", name: "Intro call" });
  const introEs = await makeEvent(sql, { userId: ana.id }, { slug: "intro-call", name: "Llamada", language: "es", parentId: intro.id });
  const other = await makeEvent(sql, { userId: ana.id }, { slug: "follow-up", name: "Follow up" });
  const teamPage = await makeEvent(sql, { teamId: team.id }, { slug: "consultation", name: "Funding consultation" });
  return { admin, ana, team, intro, introEs, other, teamPage };
}

describe("archiving a booking page", () => {
  it("turns off the page and its variants, hides it publicly, audits, and restore leaves it off", async () => {
    const w = await world();
    const soon = Date.now() + 2 * DAY;
    const bookingId = await makeBooking(sql, { eventTypeId: w.intro.id, hosts: [{ userId: w.ana.id }], start: new Date(soon), end: new Date(soon + 1_800_000) });

    await signIn(w.admin.id);
    const res = await archiveEventTypeAction(w.intro.id);
    expect(res.status).toBe("success");

    const rows = await sql<{ id: string; is_active: boolean; archived_at: Date | null; archived_by: string | null }[]>`
      select id, is_active, archived_at, archived_by from app.event_types where id in (${w.intro.id}, ${w.introEs.id})
    `;
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.is_active).toBe(false);
      expect(r.archived_at).not.toBeNull();
      expect(r.archived_by).toBe(w.admin.id);
    }

    // Not bookable or listed publicly, in either language; the other page still is.
    expect(await loadPublicEventType(sql, { kind: "user", slug: "ana-lopez" }, "intro-call", "en")).toBeNull();
    expect(await loadPublicEventType(sql, { kind: "user", slug: "ana-lopez" }, "intro-call", "es")).toBeNull();
    const listing = await listPublicEventTypes(sql, { kind: "user", slug: "ana-lopez" }, "en");
    expect(listing?.events.map((e) => e.name)).toEqual(["Follow up"]);
    expect(await eventTypePath(sql, w.intro.id, "en")).toBeNull();

    // The existing booking still loads its page (reminders, cancel link).
    const loaded = await loadEventTypeForBooking(sql, { id: bookingId, event_type_id: w.intro.id });
    expect(loaded?.resolved.eventType.id).toBe(w.intro.id);
    expect(loaded?.active).toBe(false);

    const [entry] = await audit("event_type.archive");
    expect(entry).toMatchObject({ actor_user_id: w.admin.id, entity_id: w.intro.id });
    expect(entry.before).toMatchObject({ name: "Intro call", archived: false, active: { en: true, es: true } });
    expect(entry.after).toMatchObject({ archived: true, active: { en: false, es: false } });

    // The database keeps an archived page off, and the REST API says why.
    await expect(withUser(w.admin.id, (tx) => tx`update app.event_types set is_active = true where id = ${w.intro.id}`)).rejects.toThrow(
      /event_types_archived_check/,
    );
    const caller = { user: (await loadActiveUser(sql, w.admin.id))!, via: "api" as const, tokenId: null, clientId: null };
    await expect(updateEventType(caller, w.intro.id, { isActive: true })).rejects.toMatchObject({ status: 400 });

    // Restore clears the archive but leaves the page off.
    expect((await restoreEventTypeAction(w.intro.id)).status).toBe("success");
    const [after] = await sql<{ is_active: boolean; archived_at: Date | null }[]>`select is_active, archived_at from app.event_types where id = ${w.intro.id}`;
    expect(after).toEqual({ is_active: false, archived_at: null });
    const [restored] = await audit("event_type.restore");
    expect(restored).toMatchObject({ actor_user_id: w.admin.id, entity_id: w.intro.id });
    expect(restored.after).toMatchObject({ archived: false });

    // Once turned on again, it is bookable.
    await sql`update app.event_types set is_active = true where id = ${w.intro.id}`;
    expect(await loadPublicEventType(sql, { kind: "user", slug: "ana-lopez" }, "intro-call", "en")).not.toBeNull();
  });

  it("archives only from the English page, and a variant added later starts archived", async () => {
    const w = await world();
    await signIn(w.admin.id);
    const res = await archiveEventTypeAction(w.introEs.id);
    expect(res).toMatchObject({ status: "error" });
    expect(await audit("event_type.archive")).toHaveLength(0);

    expect((await archiveEventTypeAction(w.other.id)).status).toBe("success");
    await expect(createSpanishVariantAction(w.other.id)).rejects.toThrow(/redirect:/);
    const [child] = await sql<{ is_active: boolean; archived_at: Date | null }[]>`
      select is_active, archived_at from app.event_types where parent_event_type_id = ${w.other.id}
    `;
    expect(child.is_active).toBe(false);
    expect(child.archived_at).not.toBeNull();
  });

  it("is refused for anyone but an admin", async () => {
    const w = await world();
    await signIn(w.ana.id);
    expect((await archiveEventTypeAction(w.intro.id)).status).toBe("error");
    const [row] = await sql<{ archived_at: Date | null; is_active: boolean }[]>`select archived_at, is_active from app.event_types where id = ${w.intro.id}`;
    expect(row).toEqual({ archived_at: null, is_active: true });
    expect(await audit("event_type.archive")).toHaveLength(0);
  });
});

describe("archiving a team", () => {
  it("makes its public pages not found, keeps existing bookings, audits, and restores", async () => {
    const w = await world();
    const soon = Date.now() + 2 * DAY;
    const bookingId = await makeBooking(sql, { eventTypeId: w.teamPage.id, hosts: [{ userId: w.ana.id }], start: new Date(soon), end: new Date(soon + 1_800_000) });

    await signIn(w.admin.id);
    expect((await archiveTeamAction(w.team.id)).status).toBe("success");

    expect(await findOwner(sql, { kind: "team", slug: "funding-advisors" })).toBeNull();
    expect(await loadPublicEventType(sql, { kind: "team", slug: "funding-advisors" }, "consultation", "en")).toBeNull();
    expect(await listPublicEventTypes(sql, { kind: "team", slug: "funding-advisors" }, "en")).toBeNull();
    expect(await eventTypePath(sql, w.teamPage.id, "en")).toBeNull();
    // By id (REST API, home routing): loads, but takes no new bookings.
    const byId = await loadEventTypeById(sql, w.teamPage.id);
    expect(byId?.active).toBe(true);
    expect(bookable(byId!)).toBe(false);
    // The page itself is not changed, and the existing booking keeps working.
    const [page] = await sql<{ is_active: boolean; archived_at: Date | null }[]>`select is_active, archived_at from app.event_types where id = ${w.teamPage.id}`;
    expect(page).toEqual({ is_active: true, archived_at: null });
    const forBooking = await loadEventTypeForBooking(sql, { id: bookingId, event_type_id: w.teamPage.id });
    expect(forBooking?.active).toBe(true);

    const [entry] = await audit("team.archive");
    expect(entry).toMatchObject({ actor_user_id: w.admin.id, entity_id: w.team.id });
    expect(entry.after).toMatchObject({ archived: true });

    expect((await restoreTeamAction(w.team.id)).status).toBe("success");
    expect(await loadPublicEventType(sql, { kind: "team", slug: "funding-advisors" }, "consultation", "en")).not.toBeNull();
    expect(bookable((await loadEventTypeById(sql, w.teamPage.id))!)).toBe(true);
    expect(await audit("team.restore")).toHaveLength(1);
  });

  it("is admin-only, in the action and in the database", async () => {
    const w = await world();
    await sql`insert into app.team_admins (team_id, user_id) values (${w.team.id}, ${w.ana.id})`;
    await signIn(w.ana.id);
    expect((await archiveTeamAction(w.team.id)).status).toBe("error");
    await expect(withUser(w.ana.id, (tx) => tx`update app.teams set archived_at = now() where id = ${w.team.id}`)).rejects.toThrow(/only admins/);
    const [t] = await sql<{ archived_at: Date | null }[]>`select archived_at from app.teams where id = ${w.team.id}`;
    expect(t.archived_at).toBeNull();
    expect(await audit("team.archive")).toHaveLength(0);
  });
});

describe("internal lists", () => {
  it("Booking pages hides archived pages and lists only them with ?archived=1", async () => {
    const w = await world();
    await signIn(w.admin.id);
    await archiveEventTypeAction(w.intro.id);

    const html = renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain(">Intro call<");
    expect(html).toContain(">Follow up<");
    expect(html).toContain("Show archived (1)");
    expect(html).toContain('href="/event-types?archived=1"');

    const archived = renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({ archived: "1" }) }));
    expect(archived).toContain(">Intro call<");
    expect(archived).toContain(">Archived<");
    expect(archived).not.toContain(">Follow up<");
    expect(archived).not.toContain(">Funding consultation<");
  });

  it("Teams hides archived teams and lists only them with ?archived=1", async () => {
    const w = await world();
    await makeTeam(sql, [], { name: "Spanish Desk", slug: "spanish-desk" });
    await signIn(w.admin.id);
    await archiveTeamAction(w.team.id);

    const html = renderToStaticMarkup(await TeamsPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain(">Funding Advisors<");
    expect(html).toContain(">Spanish Desk<");
    expect(html).toContain("Show archived (1)");

    const archived = renderToStaticMarkup(await TeamsPage({ searchParams: Promise.resolve({ archived: "1" }) }));
    expect(archived).toContain(">Funding Advisors<");
    expect(archived).toContain(">Archived<");
    expect(archived).not.toContain(">Spanish Desk<");
  });

  it("shows no archived link when nothing is archived", async () => {
    const w = await world();
    await signIn(w.admin.id);
    const html = renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain("Show archived");
    const teams = renderToStaticMarkup(await TeamsPage({ searchParams: Promise.resolve({}) }));
    expect(teams).not.toContain("Show archived");
  });
});
