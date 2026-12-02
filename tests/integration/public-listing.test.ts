import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { listPublicEventTypes } from "@/server/booking/load";

/** Public listing pages (/{user}, /t/{team}): only owners with something listed have one. */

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

async function userSlug(id: string): Promise<string> {
  const [u] = await sql<{ slug: string }[]>`select slug from app.users where id = ${id}`;
  return u.slug;
}

describe("listPublicEventTypes", () => {
  it("lists a user's active, listed event types", async () => {
    const user = await makeUser(sql);
    await sql`insert into app.event_types (owner_user_id, slug, name) values (${user.id}, 'intro', 'Intro')`;
    const listing = await listPublicEventTypes(sql, { kind: "user", slug: await userSlug(user.id) }, "en");
    expect(listing?.events.map((e) => e.name)).toEqual(["Intro"]);
  });

  it("returns null for an active user with nothing listed, like an unknown user", async () => {
    const user = await makeUser(sql);
    const slug = await userSlug(user.id);
    expect(await listPublicEventTypes(sql, { kind: "user", slug }, "en")).toBeNull();

    // Unlisted (secret) and inactive event types do not count.
    await sql`insert into app.event_types (owner_user_id, slug, name, is_listed) values (${user.id}, 'secret', 'Secret', false)`;
    await sql`insert into app.event_types (owner_user_id, slug, name, is_active) values (${user.id}, 'paused', 'Paused', false)`;
    expect(await listPublicEventTypes(sql, { kind: "user", slug }, "en")).toBeNull();
    expect(await listPublicEventTypes(sql, { kind: "user", slug }, "es")).toBeNull();
    expect(await listPublicEventTypes(sql, { kind: "user", slug: "nobody-here" }, "en")).toBeNull();
  });

  it("returns null for a team with nothing listed, and lists it once an event type is listed", async () => {
    const [team] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Imported', 'imported') returning id`;
    expect(await listPublicEventTypes(sql, { kind: "team", slug: "imported" }, "en")).toBeNull();

    await sql`insert into app.event_types (team_id, slug, name, scheduling_mode) values (${team.id}, 'call', 'Call', 'round_robin')`;
    const listing = await listPublicEventTypes(sql, { kind: "team", slug: "imported" }, "en");
    expect(listing?.owner).toMatchObject({ kind: "team", slug: "imported" });
    expect(listing?.events.map((e) => e.path)).toEqual(["/t/imported/call"]);
  });
});
