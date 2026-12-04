import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import type { Role } from "@/lib/permissions";
import { canViewTeam, listTeamsForViewer, type TeamListItem } from "@/server/teams/access";

/**
 * Which teams an employee sees on the internal Teams pages. Agents see only teams where they
 * have an active membership or are a team admin; managers and admins see every team.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

type Person = { id: string; role: Role };

type Fixture = {
  teams: { active: string; paused: string; managed: string; pending: string; other: string };
  agent: Person;
  manager: Person;
  admin: Person;
};

async function team(name: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.teams (name, slug) values (${name}, ${`${name.toLowerCase()}-${randomUUID().slice(0, 8)}`}) returning id
  `;
  return row.id;
}

async function member(teamId: string, user: { id: string; email: string }, status: "active" | "paused" | "pending_onboarding"): Promise<void> {
  await sql`insert into app.team_members (team_id, user_id, email, status, source) values (${teamId}, ${user.id}, ${user.email}, ${status}, 'manual')`;
}

/**
 * The agent is an active member of Alpha, a paused member of Bravo, a team admin (not a member)
 * of Charlie and a pending member of Delta. Echo has nothing to do with the agent. Another agent
 * fills the rosters so the counts include rows that are not the agent's.
 */
async function setup(): Promise<Fixture> {
  const teams = {
    active: await team("Alpha"),
    paused: await team("Bravo"),
    managed: await team("Charlie"),
    pending: await team("Delta"),
    other: await team("Echo"),
  };
  const agent = await makeUser(sql);
  const colleague = await makeUser(sql);
  const manager = await makeUser(sql, { role: "manager" });
  const admin = await makeUser(sql, { role: "admin" });

  await member(teams.active, agent, "active");
  await member(teams.paused, agent, "paused");
  await member(teams.pending, agent, "pending_onboarding");
  await sql`insert into app.team_admins (team_id, user_id) values (${teams.managed}, ${agent.id})`;

  await member(teams.active, colleague, "active");
  await member(teams.managed, colleague, "active");
  await member(teams.paused, colleague, "paused");
  await member(teams.other, colleague, "active");
  await sql`insert into app.team_members (team_id, email, status, source) values (${teams.active}, 'new.hire@bigthinkcapital.com', 'pending_onboarding', 'manual')`;

  return {
    teams,
    agent: { id: agent.id, role: "user" },
    manager: { id: manager.id, role: "manager" },
    admin: { id: admin.id, role: "admin" },
  };
}

function list(viewer: Person, impersonator?: Person): Promise<TeamListItem[]> {
  return withUser({ id: viewer.id, impersonator: impersonator ? { id: impersonator.id } : null }, (tx) => listTeamsForViewer(tx, viewer));
}

function canView(viewer: Person, teamId: string): Promise<boolean> {
  return withUser(viewer.id, (tx) => canViewTeam(tx, viewer, teamId));
}

describe("team list", () => {
  it("shows an agent only the teams they are an active member or team admin of, with counts for those teams", async () => {
    const f = await setup();
    const rows = await list(f.agent);
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Charlie"]);

    const alpha = rows.find((r) => r.id === f.teams.active)!;
    expect(alpha).toMatchObject({ my_status: "active", is_team_admin: false, active_members: 2, total_members: 3 });
    const charlie = rows.find((r) => r.id === f.teams.managed)!;
    expect(charlie).toMatchObject({ my_status: null, is_team_admin: true, active_members: 1, total_members: 1 });
  });

  it("follows the agent's membership: a paused agent loses the team, an unpaused one gets it back", async () => {
    const f = await setup();
    await sql`update app.team_members set status = 'paused' where team_id = ${f.teams.active} and user_id = ${f.agent.id}`;
    await sql`update app.team_members set status = 'active' where team_id = ${f.teams.paused} and user_id = ${f.agent.id}`;
    expect((await list(f.agent)).map((r) => r.name)).toEqual(["Bravo", "Charlie"]);
  });

  it("shows an agent no teams when they belong to none", async () => {
    await setup();
    const loner = await makeUser(sql);
    expect(await list({ id: loner.id, role: "user" })).toEqual([]);
  });

  it("shows a manager every team with its member counts", async () => {
    const f = await setup();
    const rows = await list(f.manager);
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
    expect(rows.map((r) => [r.name, r.active_members, r.total_members])).toEqual([
      ["Alpha", 2, 3],
      ["Bravo", 0, 2],
      ["Charlie", 1, 1],
      ["Delta", 0, 1],
      ["Echo", 1, 1],
    ]);
    expect(rows.every((r) => !r.is_team_admin && r.my_status === null)).toBe(true);
  });

  it("shows an admin every team, each one managed by them", async () => {
    const f = await setup();
    const rows = await list(f.admin);
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Bravo", "Charlie", "Delta", "Echo"]);
    expect(rows.every((r) => r.is_team_admin)).toBe(true);
    expect(rows.find((r) => r.name === "Echo")).toMatchObject({ active_members: 1, total_members: 1 });
  });

  it("shows an admin signed in as the agent the agent's teams only", async () => {
    const f = await setup();
    const rows = await list(f.agent, f.admin);
    expect(rows.map((r) => r.name)).toEqual(["Alpha", "Charlie"]);
    expect(rows.find((r) => r.name === "Alpha")?.is_team_admin).toBe(false);
  });
});

describe("team page access", () => {
  it("lets an agent open only the teams they are an active member or team admin of", async () => {
    const f = await setup();
    expect(await canView(f.agent, f.teams.active)).toBe(true);
    expect(await canView(f.agent, f.teams.managed)).toBe(true);
    expect(await canView(f.agent, f.teams.paused)).toBe(false);
    expect(await canView(f.agent, f.teams.pending)).toBe(false);
    expect(await canView(f.agent, f.teams.other)).toBe(false);
  });

  it("lets managers and admins open every team", async () => {
    const f = await setup();
    for (const viewer of [f.manager, f.admin]) {
      for (const teamId of Object.values(f.teams)) expect(await canView(viewer, teamId)).toBe(true);
    }
  });

  it("answers false for unknown teams and malformed ids, for every role", async () => {
    const f = await setup();
    for (const viewer of [f.agent, f.manager, f.admin]) {
      expect(await canView(viewer, randomUUID())).toBe(false);
      expect(await canView(viewer, "not-a-uuid")).toBe(false);
    }
  });
});
