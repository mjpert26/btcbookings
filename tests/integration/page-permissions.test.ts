import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { Caller } from "@/server/api/context";

/*
 * Only admins create, edit, turn on or off and delete booking pages, personal and team pages
 * alike. Agents, managers and team admins can only view their pages and copy links.
 */

// Server actions read the signed-in user, request headers and the cache; stand those in.
const current = vi.hoisted(() => ({ user: null as SessionUser | null }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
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
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  requireUser: async () => current.user,
}));

const { createEventTypeAction, updateEventTypeAction, deleteEventTypeAction, createSpanishVariantAction, toggleOverrideAction } = await import(
  "@/app/(app)/event-types/_actions"
);
const { createEventType, updateEventType, deleteEventType, changeQuestions } = await import("@/server/api/services/eventTypes");
const { toolsFor } = await import("@/server/mcp/tools");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const IDLE = { status: "idle" } as never;
const ADMINS_ONLY = /only admins/i;
const PAGE_WRITE_TOOLS = ["create_booking_page", "update_booking_page", "delete_booking_page", "add_question", "update_question", "remove_question", "set_questions"];

function session(u: { id: string; email: string }, role: SessionUser["role"], impersonator: SessionUser["impersonator"] = null): SessionUser {
  return { id: u.id, email: u.email, name: "Signed In", slug: `slug-${u.id.slice(0, 8)}`, role, timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: "healthy", impersonator };
}

const caller = (user: SessionUser): Caller => ({ user, via: "api", tokenId: null, clientId: null });

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const item of Array.isArray(v) ? v : [v]) fd.append(k, item);
  return fd;
}

function eventForm(over: Record<string, string | string[]> = {}) {
  return form({
    owner: "me",
    language: "en",
    name: "Intro call",
    slug: "intro",
    descriptionEn: "A short intro call.",
    descriptionEs: "",
    durations: ["30"],
    defaultDuration: "30",
    locationType: "teams",
    locationDetail: "",
    scheduleId: "",
    bufferBefore: "0",
    bufferAfter: "0",
    minNotice: "0",
    maxPerDay: "",
    bookingWindowDays: "30",
    slotInterval: "",
    reminders: ["1440", "60"],
    isActive: "on",
    isListed: "on",
    brandAccent: "",
    questions: "[]",
    hosts: "[]",
    ...over,
  });
}

/**
 * An admin, an agent, a manager and a team admin (an agent who administers a team), each with a
 * page they could edit before this change, and an English page with a Spanish variant each.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const agent = await makeHost(sql, { name: "Ana Agent" });
  const manager = await makeHost(sql, { name: "Max Manager" });
  await sql`update app.users set role = 'manager' where id = ${manager.id}`;
  const teamAdmin = await makeHost(sql, { name: "Tia Teamadmin" });
  const team = await makeTeam(sql, [teamAdmin.id, agent.id], { name: "Funding Advisors" });
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${teamAdmin.id})`;

  const agentPage = await makeEvent(sql, { userId: agent.id }, { slug: "agent-intro", name: "Agent intro" });
  const agentVariant = await makeEvent(sql, { userId: agent.id }, { slug: "agent-intro", name: "Agent intro", language: "es", parentId: agentPage.id });
  const managerPage = await makeEvent(sql, { userId: manager.id }, { slug: "manager-intro", name: "Manager intro" });
  const managerVariant = await makeEvent(sql, { userId: manager.id }, { slug: "manager-intro", name: "Manager intro", language: "es", parentId: managerPage.id });
  const teamPage = await makeEvent(sql, { teamId: team.id }, { slug: "team-intro", name: "Team intro" });
  const teamVariant = await makeEvent(sql, { teamId: team.id }, { slug: "team-intro", name: "Team intro", language: "es", parentId: teamPage.id });

  return {
    admin: session(admin, "admin"),
    team,
    agent,
    nonAdmins: [
      { label: "agent", user: session(agent, "user"), page: agentPage, variant: agentVariant, owner: "me" },
      { label: "manager", user: session(manager, "manager"), page: managerPage, variant: managerVariant, owner: "me" },
      { label: "team admin", user: session(teamAdmin, "user"), page: teamPage, variant: teamVariant, owner: team.id },
      // While an admin is signed in as an agent, the agent's role applies.
      { label: "admin signed in as an agent", user: session(agent, "user", { id: admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + 3600_000) }), page: agentPage, variant: agentVariant, owner: "me" },
    ],
    pages: { agentPage, managerPage, teamPage },
  };
}

type PageRow = { id: string; name: string; is_active: boolean; overrides: string[] };
const snapshotPages = () => sql<PageRow[]>`select id, name, is_active, overrides from app.event_types order by id`;
const questionCount = async () => (await sql<{ n: number }[]>`select count(*)::int as n from app.event_type_questions`)[0].n;

describe("booking page web actions", () => {
  it("refuse agents, managers, team admins and an admin signed in as an agent, and change nothing", async () => {
    const w = await world();
    const before = await snapshotPages();

    for (const who of w.nonAdmins) {
      current.user = who.user;
      const create = await createEventTypeAction(IDLE, eventForm({ owner: who.owner, slug: `new-${who.user.role}` }));
      expect(create, `${who.label}: create`).toMatchObject({ status: "error", message: expect.stringMatching(ADMINS_ONLY) });

      const update = await updateEventTypeAction(who.page.id, IDLE, eventForm({ name: "Changed", slug: "changed", isActive: [] }));
      expect(update, `${who.label}: update`).toMatchObject({ status: "error", message: expect.stringMatching(ADMINS_ONLY) });

      const del = await deleteEventTypeAction(who.page.id);
      expect(del, `${who.label}: delete`).toMatchObject({ status: "error", message: expect.stringMatching(ADMINS_ONLY) });

      const variant = await createSpanishVariantAction(who.page.id);
      expect(variant, `${who.label}: Spanish variant`).toMatchObject({ status: "error", message: expect.stringMatching(ADMINS_ONLY) });

      const toggle = await toggleOverrideAction(who.variant.id, IDLE, form({ group: "location", override: "1" }));
      expect(toggle, `${who.label}: variant override`).toMatchObject({ status: "error", message: expect.stringMatching(ADMINS_ONLY) });
    }

    expect(await snapshotPages()).toEqual(before);
    expect(await sql`select 1 from app.audit_log where entity_type = 'event_type'`).toHaveLength(0);
  });

  it("let an admin create a page for another user or a team, and edit, extend and delete any page", async () => {
    const w = await world();
    current.user = w.admin;

    // For another active user, chosen in the Owner picker.
    await expect(createEventTypeAction(IDLE, eventForm({ owner: `user:${w.agent.id}`, slug: "for-ana" }))).rejects.toThrow(/^redirect:\/event-types\/[0-9a-f-]{36}\?created=1$/);
    const [forAgent] = await sql<{ id: string; owner_user_id: string | null; team_id: string | null }[]>`
      select id, owner_user_id, team_id from app.event_types where slug = 'for-ana'`;
    expect(forAgent).toMatchObject({ owner_user_id: w.agent.id, team_id: null });
    const [created] = await sql<{ actor_user_id: string; after: Record<string, unknown> }[]>`
      select actor_user_id, after from app.audit_log where action = 'event_type.create' and entity_id = ${forAgent.id}`;
    expect(created).toMatchObject({ actor_user_id: w.admin.id, after: { name: "Intro call", slug: "for-ana", teamId: null, ownerUserId: w.agent.id } });

    // For a team, and for the admin.
    await expect(createEventTypeAction(IDLE, eventForm({ owner: w.team.id, slug: "team-new" }))).rejects.toThrow(/^redirect:/);
    expect(await sql`select 1 from app.event_types where slug = 'team-new' and team_id = ${w.team.id}`).toHaveLength(1);
    await expect(createEventTypeAction(IDLE, eventForm({ owner: "me", slug: "mine" }))).rejects.toThrow(/^redirect:/);
    expect(await sql`select 1 from app.event_types where slug = 'mine' and owner_user_id = ${w.admin.id}`).toHaveLength(1);

    // Not for a deactivated user, an unknown user or an unknown team.
    const gone = await makeHost(sql, { name: "Gone" });
    await sql`update app.users set is_active = false where id = ${gone.id}`;
    for (const owner of [`user:${gone.id}`, "user:00000000-0000-4000-8000-000000000000", "00000000-0000-4000-8000-000000000000", "user:nope"]) {
      expect(await createEventTypeAction(IDLE, eventForm({ owner, slug: "nobody" })), owner).toMatchObject({ status: "error", fieldErrors: { owner: expect.any(String) } });
    }
    // A schedule of someone other than the chosen owner is refused.
    const other = await makeHost(sql, { name: "Other" });
    expect(await createEventTypeAction(IDLE, eventForm({ owner: `user:${w.agent.id}`, slug: "wrong-schedule", scheduleId: other.scheduleId }))).toMatchObject({
      status: "error",
      fieldErrors: { scheduleId: expect.any(String) },
    });
    expect(await sql`select 1 from app.event_types where slug in ('nobody', 'wrong-schedule')`).toHaveLength(0);

    // Edits, turns off, adds a variant, overrides a group and deletes on other people's pages.
    expect(await updateEventTypeAction(w.pages.agentPage.id, IDLE, eventForm({ name: "Renamed by admin", slug: "agent-intro", isActive: [] }))).toMatchObject({ status: "success" });
    expect(await updateEventTypeAction(w.pages.teamPage.id, IDLE, eventForm({ name: "Team renamed", slug: "team-intro" }))).toMatchObject({ status: "success" });
    const [renamed] = await sql<{ name: string; is_active: boolean }[]>`select name, is_active from app.event_types where id = ${w.pages.agentPage.id}`;
    expect(renamed).toEqual({ name: "Renamed by admin", is_active: false });
    expect(await toggleOverrideAction(w.nonAdmins[0].variant.id, IDLE, form({ group: "location", override: "1" }))).toMatchObject({ status: "success" });
    await expect(createSpanishVariantAction(forAgent.id)).rejects.toThrow(/^redirect:\/event-types\/[0-9a-f-]{36}\/variants\?created=1$/);
    await expect(deleteEventTypeAction(forAgent.id)).rejects.toThrow(/^redirect:\/event-types\?deleted=1$/);
    expect(await sql`select 1 from app.event_types where slug = 'for-ana'`).toHaveLength(0);
  });
});

describe("booking page API and MCP services", () => {
  it("refuse agents, managers and team admins, and change nothing", async () => {
    const w = await world();
    const before = await snapshotPages();
    const questionsBefore = await questionCount();

    for (const who of w.nonAdmins) {
      const c = caller(who.user);
      const forbidden = { status: 403, message: expect.stringMatching(ADMINS_ONLY) };
      await expect(createEventType(c, { name: "New", slug: "brand-new" }), `${who.label}: create`).rejects.toMatchObject(forbidden);
      await expect(createEventType(c, { name: "New", slug: "brand-new", teamId: w.team.id }), `${who.label}: create for team`).rejects.toMatchObject(forbidden);
      await expect(updateEventType(c, who.page.id, { name: "Changed" }), `${who.label}: update`).rejects.toMatchObject(forbidden);
      await expect(updateEventType(c, who.page.id, { isActive: false }), `${who.label}: deactivate`).rejects.toMatchObject(forbidden);
      await expect(
        changeQuestions(c, who.page.id, { kind: "add", question: { key: "company", type: "text", label: { en: "Company" } } }),
        `${who.label}: questions`,
      ).rejects.toMatchObject(forbidden);
      await expect(deleteEventType(c, who.page.id), `${who.label}: delete`).rejects.toMatchObject(forbidden);

      const callable = toolsFor(c).map((t) => t.name);
      for (const name of PAGE_WRITE_TOOLS) expect(callable, `${who.label}: ${name}`).not.toContain(name);
      expect(callable).toContain("list_booking_pages");
    }

    expect(await snapshotPages()).toEqual(before);
    expect(await questionCount()).toBe(questionsBefore);
    expect(await sql`select 1 from app.audit_log where entity_type = 'event_type'`).toHaveLength(0);
  });

  it("let an admin create a page for another user, edit it and delete it", async () => {
    const w = await world();
    const c = caller(w.admin);
    expect(toolsFor(c).map((t) => t.name)).toEqual(expect.arrayContaining(PAGE_WRITE_TOOLS));

    const page = await createEventType(c, { name: "Ana's intro", slug: "ana-intro", ownerUserId: w.agent.id });
    expect(page.owner).toMatchObject({ kind: "user", id: w.agent.id });
    const [audit] = await sql<{ actor_user_id: string; after: Record<string, unknown> }[]>`
      select actor_user_id, after from app.audit_log where action = 'event_type.create' and entity_id = ${page.id}`;
    expect(audit).toMatchObject({ actor_user_id: w.admin.id, after: { ownerUserId: w.agent.id, teamId: null } });

    const gone = await makeHost(sql, { name: "Gone" });
    await sql`update app.users set is_active = false where id = ${gone.id}`;
    await expect(createEventType(c, { name: "Gone", slug: "gone", ownerUserId: gone.id })).rejects.toMatchObject({ status: 400 });

    expect((await updateEventType(c, w.pages.teamPage.id, { name: "Team renamed", isActive: false })).isActive).toBe(false);
    expect(await changeQuestions(c, page.id, { kind: "add", question: { key: "company", type: "text", label: { en: "Company" } } })).toHaveLength(1);
    await deleteEventType(c, page.id);
    expect(await sql`select 1 from app.event_types where id = ${page.id}`).toHaveLength(0);
  });
});
