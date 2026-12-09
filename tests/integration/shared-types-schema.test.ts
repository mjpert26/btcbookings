import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";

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

async function sharedType(slug = "intro-call", language = "en") {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (slug, language, name, scheduling_mode) values (${slug}, ${language}, 'Intro Call', 'individual')
    returning id
  `;
  return et.id;
}

describe("shared meeting types: schema", () => {
  it("allows rows without an owner or team but never with both", async () => {
    const user = await makeUser(sql);
    const [team] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Sales', 'sales-x') returning id`;
    await sharedType();
    await expect(
      sql`insert into app.event_types (owner_user_id, team_id, slug, name, scheduling_mode) values (${user.id}, ${team.id}, 'x', 'X', 'round_robin')`,
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("keeps shared slugs unique per language", async () => {
    await sharedType("intro-call", "en");
    await sharedType("intro-call", "es");
    await expect(sharedType("intro-call", "en")).rejects.toMatchObject({ code: "23505" });
  });

  it("assigns only shared types", async () => {
    const user = await makeUser(sql);
    const [personal] = await sql<{ id: string }[]>`
      insert into app.event_types (owner_user_id, slug, name) values (${user.id}, 'mine', 'Mine') returning id
    `;
    await expect(sql`insert into app.event_type_assignments (event_type_id, user_id) values (${personal.id}, ${user.id})`).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("refuses a merged row that is still active", async () => {
    const user = await makeUser(sql);
    const target = await sharedType();
    await expect(
      sql`insert into app.event_types (owner_user_id, slug, name, merged_into_event_type_id) values (${user.id}, 'old', 'Old', ${target})`,
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("shared meeting types: RLS", () => {
  it("lets people read their own assignments and assigned types; only admins write", async () => {
    const rep = await makeUser(sql);
    const other = await makeUser(sql);
    const manager = await makeUser(sql, { role: "manager" });
    const admin = await makeUser(sql, { role: "admin" });
    const assigned = await sharedType("a");
    const unassigned = await sharedType("b");
    await sql`insert into app.event_type_assignments (event_type_id, user_id) values (${assigned}, ${rep.id}), (${assigned}, ${other.id})`;

    const mine = await withUser(rep.id, (tx) => tx<{ user_id: string }[]>`select user_id from app.event_type_assignments`);
    expect(mine.map((r) => r.user_id)).toEqual([rep.id]);
    const types = await withUser(rep.id, (tx) => tx<{ id: string }[]>`select id from app.event_types`);
    expect(types.map((t) => t.id)).toEqual([assigned]);
    const [{ ok }] = await withUser(rep.id, (tx) => tx<{ ok: boolean }[]>`select app.can_read_event_type(${unassigned}) as ok`);
    expect(ok).toBe(false);

    expect(await withUser(manager.id, (tx) => tx`select 1 from app.event_type_assignments`)).toHaveLength(2);

    await expect(
      withUser(rep.id, (tx) => tx`insert into app.event_type_assignments (event_type_id, user_id) values (${unassigned}, ${rep.id})`),
    ).rejects.toMatchObject({ code: "42501" });
    const updated = await withUser(rep.id, (tx) => tx`update app.event_type_assignments set is_active = false where user_id = ${rep.id} returning user_id`);
    expect(updated).toHaveLength(0);
    const renamed = await withUser(rep.id, (tx) => tx`update app.event_types set name = 'Mine now' where id = ${assigned} returning id`);
    expect(renamed).toHaveLength(0);

    await withUser(admin.id, (tx) => tx`insert into app.event_type_assignments (event_type_id, user_id) values (${unassigned}, ${rep.id})`);
    await withUser(admin.id, (tx) => tx`update app.event_type_assignments set is_active = false where event_type_id = ${unassigned}`);
    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.event_type_assignments where event_type_id = ${unassigned}`;
    expect(row.is_active).toBe(false);
  });

  it("shows the merge log to managers only", async () => {
    const rep = await makeUser(sql);
    const manager = await makeUser(sql, { role: "manager" });
    const target = await sharedType();
    const [old] = await sql<{ id: string }[]>`
      insert into app.event_types (owner_user_id, slug, name, is_active, merged_into_event_type_id) values (${rep.id}, 'old', 'Old', false, ${target}) returning id
    `;
    await sql`
      insert into app.event_type_merges (old_event_type_id, shared_event_type_id, owner_user_id, was_active, old_slug, merge_key)
      values (${old.id}, ${target}, ${rep.id}, false, 'old', 'k')
    `;
    expect(await withUser(rep.id, (tx) => tx`select 1 from app.event_type_merges`)).toHaveLength(0);
    expect(await withUser(manager.id, (tx) => tx`select 1 from app.event_type_merges`)).toHaveLength(1);
    await expect(withUser(manager.id, (tx) => tx`delete from app.event_type_merges`)).rejects.toMatchObject({ code: "42501" });
  });
});

describe("one slug namespace for people and teams", () => {
  it("refuses a team slug a person uses and a person slug a team uses", async () => {
    const user = await makeUser(sql);
    const [{ slug }] = await sql<{ slug: string }[]>`select slug from app.users where id = ${user.id}`;
    await expect(sql`insert into app.teams (name, slug) values ('Clash', ${slug})`).rejects.toMatchObject({ code: "23505" });
    await sql`insert into app.teams (name, slug) values ('Sales', 'sales')`;
    await expect(sql`update app.users set slug = 'sales' where id = ${user.id}`).rejects.toMatchObject({ code: "23505" });
    await expect(
      sql`insert into app.users (email, name, slug) values ('x@bigthinkcapital.com', 'X', 'sales')`,
    ).rejects.toThrow(/slug_taken/);
  });

  it("refuses reserved words for people and teams", async () => {
    for (const reserved of ["admin", "t", "b", "event-types", "es"]) {
      await expect(sql`insert into app.teams (name, slug) values ('R', ${reserved})`).rejects.toThrow(/slug_reserved/);
    }
    await expect(sql`insert into app.users (email, name, slug) values ('y@bigthinkcapital.com', 'Y', 'dashboard')`).rejects.toThrow(/slug_reserved/);
  });

  it("does not re-check rows whose slug does not change", async () => {
    const user = await makeUser(sql);
    await sql`alter table app.teams disable trigger teams_slug_namespace`;
    const [{ slug }] = await sql<{ slug: string }[]>`select slug from app.users where id = ${user.id}`;
    const [team] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Legacy', ${slug}) returning id`;
    await sql`alter table app.teams enable trigger teams_slug_namespace`;
    await sql`update app.teams set name = 'Legacy team' where id = ${team.id}`;
    await sql`update app.users set name = 'Renamed' where id = ${user.id}`;
  });
});
