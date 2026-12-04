import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { SearchResponse } from "@/lib/search";

/**
 * GET /api/search: quick search for the signed-in user. The real session, impersonation and RLS
 * code runs against the test database; only the request's cookies and headers are stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => {
      jar.values.set(name, value);
    },
    delete: (arg: string | { name: string }) => {
      jar.values.delete(typeof arg === "string" ? arg : arg.name);
    },
  }),
}));

const { GET, dynamic } = await import("@/app/api/search/route");
const { startImpersonation } = await import("@/server/auth/impersonation");
const { getSessionUser } = await import("@/server/auth/session");

/** Development cookie name (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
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
  jar.values.set(SESSION, token);
}

/** Calls the route; `q` null leaves the parameter out. */
async function search(q: string | null) {
  const url = q === null ? "http://localhost/api/search" : `http://localhost/api/search?q=${encodeURIComponent(q)}`;
  const res = await GET(new Request(url));
  return { status: res.status, cacheControl: res.headers.get("cache-control"), body: (await res.json()) as SearchResponse };
}

const names = (r: { body: SearchResponse }) => r.body.pages.map((p) => p.name).sort();

async function slugOf(userId: string): Promise<string> {
  const [u] = await sql<{ slug: string }[]>`select slug from app.users where id = ${userId}`;
  return u.slug;
}

async function team(name: string): Promise<{ id: string; slug: string }> {
  const slug = `${name.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const [row] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values (${name}, ${slug}) returning id`;
  return { id: row.id, slug };
}

async function member(teamId: string, user: { id: string; email: string }, status: "active" | "paused" | "pending_onboarding", sfUserId: string | null = null): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.team_members (team_id, user_id, email, status, source, weight, sf_user_id)
    values (${teamId}, ${user.id}, ${user.email}, ${status}, 'manual', 7, ${sfUserId}) returning id
  `;
  return row.id;
}

async function page(p: { name: string; slug: string; owner?: string; team?: string; parent?: string; language?: string }): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into app.event_types (id, owner_user_id, team_id, slug, language, parent_event_type_id, name, scheduling_mode, durations, default_duration)
    values (${id}, ${p.owner ?? null}, ${p.team ?? null}, ${p.slug}, ${p.language ?? "en"}, ${p.parent ?? null}, ${p.name},
            ${p.team ? "round_robin" : "individual"}, '{30}', 30)
  `;
  return id;
}

/**
 * Quinn (agent) owns "Planning call" (with a Spanish variant), is an active member of Alpha, a
 * paused member of Bravo who hosts one Bravo page, a pending member of Echo who hosts one Echo
 * page, and a team admin of Charlie. Delta has nothing to do with Quinn; Mona (manager) is an
 * active member of Delta. Olive (agent) owns a page.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const manager = await makeUser(sql, { role: "manager", name: "Mona Manager" });
  const agent = await makeUser(sql, { name: "Quinn Agent" });
  const olive = await makeUser(sql, { name: "Olive Other", email: `olive.other-${randomUUID().slice(0, 6)}@bigthinkcapital.com` });
  const [alpha, bravo, charlie, delta, echo] = [await team("Alpha"), await team("Bravo"), await team("Charlie"), await team("Delta"), await team("Echo")];
  await member(alpha.id, agent, "active", "005000000000001AAA");
  const bravoMember = await member(bravo.id, agent, "paused");
  const echoMember = await member(echo.id, agent, "pending_onboarding");
  await sql`insert into app.team_admins (team_id, user_id) values (${charlie.id}, ${agent.id})`;
  await member(delta.id, manager, "active");

  const own = await page({ name: "Planning call", slug: "planning-call", owner: agent.id });
  await page({ name: "Llamada de planificación", slug: "planning-call", owner: agent.id, parent: own, language: "es" });
  const alphaPage = await page({ name: "Planning Alpha", slug: "planning-alpha", team: alpha.id });
  const hosted = await page({ name: "Planning Bravo hosted", slug: "planning-bravo-hosted", team: bravo.id });
  await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${hosted}, ${bravoMember})`;
  await page({ name: "Planning Bravo other", slug: "planning-bravo-other", team: bravo.id });
  const echoHosted = await page({ name: "Planning Echo hosted", slug: "planning-echo-hosted", team: echo.id });
  await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${echoHosted}, ${echoMember})`;
  await page({ name: "Planning Charlie", slug: "planning-charlie", team: charlie.id });
  await page({ name: "Planning Delta", slug: "planning-delta", team: delta.id });
  await page({ name: "Planning Olive", slug: "planning-olive", owner: olive.id });
  await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead, static_values)
            values (${alphaPage}, true, '{"csbs__ISO__c": "0015e00000AbCdEAAV"}')`;
  return { admin, manager, agent, olive, alpha, own };
}

describe("GET /api/search", () => {
  it("is rendered per request", () => {
    expect(dynamic).toBe("force-dynamic");
  });

  it("refuses requests without a session, uncached", async () => {
    const res = await GET(new Request("http://localhost/api/search?q=planning"));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "unauthorized" });
  });

  it("returns an empty result for a missing, short, blank or long q", async () => {
    const { agent } = await world();
    await signIn(agent.id);
    // Control characters: Postgres refuses U+0000 in a text parameter, which used to answer 500.
    for (const q of [null, "", "p", " p ", "     ", "x".repeat(101), "ab\u0000cd", "\u0000\u0000", "plan\u0000ning", "pl\u0007an"]) {
      expect(await search(q), String(q)).toEqual({ status: 200, cacheControl: "no-store", body: { people: [], pages: [] } });
    }
    // The text is trimmed before it is used.
    expect(names(await search("  planning call  "))).toEqual(["Planning call"]);
  });

  it("gives an agent the pages on their Booking pages list: their own, and those of teams they are a team admin of", async () => {
    const { agent, own } = await world();
    await signIn(agent.id);
    const res = await search("planning");
    expect(res.status).toBe(200);
    expect(res.cacheControl).toBe("no-store");
    expect(res.body.people).toEqual([]);
    // Not: Alpha (an active member only), Bravo and Echo (paused or pending, even as a host),
    // Delta (not on it), Olive's page, the Spanish variant.
    expect(names(res)).toEqual(["Planning Charlie", "Planning call"]);
    const byName = new Map(res.body.pages.map((p) => [p.name, p]));
    // Opening a page from quick search goes to the list: only admins open the editor.
    expect(byName.get("Planning call")).toMatchObject({ id: own, publicPath: `/${await slugOf(agent.id)}/planning-call`, teamName: null, href: "/event-types" });
    expect(byName.get("Planning Charlie")).toMatchObject({ teamName: "Charlie", href: "/event-types" });
  });

  it("never gives an agent people, even when names and emails match", async () => {
    const { agent, olive } = await world();
    await signIn(agent.id);
    for (const q of ["olive", "quinn", "agent", "mona", "ada admin", olive.email, "bigthinkcapital.com"]) {
      expect((await search(q)).body.people, q).toEqual([]);
    }
  });

  it("never gives an agent pages that are not on their list: other teams, teams they only belong to or host for, or other people's", async () => {
    const { agent } = await world();
    await signIn(agent.id);
    // Delta: no membership. Alpha: an active member, not a team admin. Bravo: paused, a host of
    // one page. Echo: pending onboarding, a host. Olive's: someone else's.
    for (const q of ["planning delta", "planning-delta", "planning alpha", "bravo hosted", "bravo other", "echo hosted", "planning olive"]) {
      expect((await search(q)).body.pages, q).toEqual([]);
    }
  });

  it("never returns a page that is not on the user's Booking pages list", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { default: EventTypesPage } = await import("@/app/(app)/event-types/page");
    const { admin, manager, agent, olive } = await world();
    let listed = 0;
    for (const [who, label] of [[admin, "admin"], [manager, "manager"], [agent, "agent"], [olive, "Olive"]] as const) {
      jar.values.clear();
      await signIn(who.id);
      // The real list page, rendered for the same user: every result must be one of its pages.
      const list = renderToStaticMarkup(await EventTypesPage({ searchParams: Promise.resolve({}) } as never));
      for (const p of (await search("planning")).body.pages) {
        expect(list, `${label}: ${p.name}`).toContain(`${p.publicPath}<`);
        listed++;
      }
    }
    expect(listed, "the fixture gives the admin, the agent and Olive results").toBeGreaterThanOrEqual(8);
  });

  it("matches the slug as well as the name", async () => {
    const { agent } = await world();
    await signIn(agent.id);
    expect(names(await search("planning-charlie"))).toEqual(["Planning Charlie"]);
  });

  it("gives a manager no pages of a team they are only a member of, and no people", async () => {
    const { manager } = await world();
    await signIn(manager.id);
    expect(names(await search("planning"))).toEqual([]);
    expect((await search("quinn")).body.people).toEqual([]);
  });

  it("gives an admin their own pages and every team page, opened in the editor", async () => {
    const { admin } = await world();
    await signIn(admin.id);
    const res = await search("planning");
    expect(names(res)).toEqual(
      ["Planning Alpha", "Planning Bravo hosted", "Planning Bravo other", "Planning Charlie", "Planning Delta", "Planning Echo hosted"].sort(),
    );
    for (const p of res.body.pages) expect(p.href).toBe(`/event-types/${p.id}`);
  });

  it("gives admins up to 5 people by name or email, with role and active state only", async () => {
    const { admin, olive } = await world();
    for (const n of ["A", "B", "C", "D", "E", "F"]) await makeUser(sql, { name: `Planner ${n}` });
    const z = await makeUser(sql, { name: "Planner Z", role: "manager" });
    await sql`update app.users set is_active = false where id = ${z.id}`;
    await signIn(admin.id);

    const res = await search("planner");
    expect(res.body.people.map((p) => p.name)).toEqual(["Planner A", "Planner B", "Planner C", "Planner D", "Planner E"]);
    for (const p of res.body.people) expect(Object.keys(p).sort()).toEqual(["active", "email", "id", "name", "role"]);

    expect((await search("planner z")).body.people).toEqual([{ id: z.id, name: "Planner Z", email: z.email, role: "manager", active: false }]);
    expect((await search(olive.email.slice(0, 11))).body.people.map((p) => p.id)).toEqual([olive.id]);
  });

  it("returns only what the dialog shows: no Salesforce ids, weights or flags", async () => {
    const { admin } = await world();
    await signIn(admin.id);
    const res = await search("planning");
    for (const p of res.body.pages) expect(Object.keys(p).sort()).toEqual(["href", "id", "name", "publicPath", "teamName"]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("0015e00000AbCdEAAV");
    expect(text).not.toContain("005000000000001AAA");
    expect(text).not.toMatch(/weight|is_active|is_listed|sf_|csbs/i);
  });

  it("returns the person's results while an admin is signed in as them", async () => {
    const { admin, agent } = await world();
    await signIn(agent.id);
    const own = await search("planning");
    jar.values.clear();

    await signIn(admin.id);
    const started = await startImpersonation((await getSessionUser())!, agent.id);
    if (!started.ok) throw new Error(started.reason);
    const res = await search("planning");
    expect(res.body).toEqual(own.body);
    expect((await search("quinn")).body.people).toEqual([]);
  });

  it("escapes LIKE wildcards", async () => {
    const { admin, agent } = await world();
    await page({ name: "50% off call", slug: "fifty-off", owner: agent.id });
    await page({ name: "500 call", slug: "five-hundred", owner: agent.id });
    await page({ name: "a_b review", slug: "a-b-review", owner: agent.id });
    await page({ name: "axb review", slug: "axb-review", owner: agent.id });
    await signIn(agent.id);
    expect(names(await search("50%"))).toEqual(["50% off call"]);
    expect(names(await search("a_b"))).toEqual(["a_b review"]);
    expect(names(await search("%%"))).toEqual([]);
    expect(names(await search("\\\\"))).toEqual([]);
    jar.values.clear();
    await signIn(admin.id);
    expect((await search("%%")).body.people).toEqual([]);
    expect((await search("__")).body.people).toEqual([]);
  });
});
