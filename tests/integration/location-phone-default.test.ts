import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const MIGRATION = "20261209130000_location_phone_default.sql";
const MIGRATIONS_DIR = path.resolve(__dirname, "../../supabase/migrations");
const EN = "Your advisor will contact you with the meeting details.";
const ES = "Su asesor se comunicará con usted con los detalles de la reunión.";

describe(`migration ${MIGRATION}`, () => {
  const base = new URL(process.env.DATABASE_URL!);
  const dbName = `${base.pathname.slice(1)}_loc_mig`;
  let root: postgres.Sql;
  let db: postgres.Sql;
  const migrationSql = () => readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), "utf8");

  beforeAll(async () => {
    const adminUrl = new URL(base.toString());
    adminUrl.pathname = "/postgres";
    root = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    await root.unsafe(`drop database if exists ${dbName} with (force)`);
    await root.unsafe(`create database ${dbName}`);
    const url = new URL(base.toString());
    url.pathname = `/${dbName}`;
    db = postgres(url.toString(), { max: 1, onnotice: () => {} });
    // The database as it was before this migration.
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith(".sql") && x < MIGRATION).sort()) {
      await db.unsafe(readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"));
    }
  }, 120_000);

  afterAll(async () => {
    await db?.end();
    await root?.unsafe(`drop database if exists ${dbName} with (force)`);
    await root?.end();
  });

  type Row = { slug: string; location_type: string; location_detail: string | null; updated_at: Date };
  const rows = () => db<Row[]>`select slug, location_type, location_detail, updated_at from app.event_types order by slug`;
  const audit = () => db<{ actor_user_id: string | null; action: string; entity_type: string; entity_id: string | null; before: unknown; after: Record<string, unknown>; via: string }[]>`
    select actor_user_id, action, entity_type, entity_id, before, after, via from app.audit_log order by created_at
  `;

  it("moves Teams and standard-text pages to Phone call, leaves the rest, sets the default, and runs again without changes", async () => {
    const [u] = await db<{ id: string }[]>`
      insert into app.users (email, name, slug, role, timezone) values ('owner@bigthinkcapital.com', 'Page Owner', 'page-owner', 'user', 'America/New_York') returning id
    `;
    const page = (slug: string, type: string, detail: string | null) =>
      db`insert into app.event_types (owner_user_id, slug, name, location_type, location_detail, scheduling_mode)
         values (${u.id}, ${slug}, ${slug}, ${type}::app.location_type, ${detail}, 'individual')`;
    await page("a-teams", "teams", null);
    await page("b-custom-en", "custom", EN);
    await page("c-custom-es", "custom", ES);
    await page("d-custom-other", "custom", "Zoom link: https://example.com/room");
    await page("e-phone-call-us", "phone", "Call +1 305 555 0100");
    await page("f-phone-we-call", "phone", null);
    await page("g-in-person", "in_person", "1 Main St, Miami");
    expect((await rows()).find((r) => r.slug === "a-teams")!.location_type).toBe("teams");

    // The touch trigger would reset updated_at to now(), so it is bypassed for this setup step.
    await db.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update app.event_types set updated_at = now() - interval '1 day'`;
    });
    // An existing booking on a Teams page keeps its own location.
    await db`
      insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
      select id, 'confirmed', now() + interval '2 days', now() + interval '2 days 30 minutes', 'Pat', 'pat@example.com', 'UTC', 'teams', 'hash-1'
      from app.event_types where slug = 'a-teams'
    `;
    const before = await rows();

    await db.unsafe(migrationSql());
    const after = await rows();
    expect(after.map((r) => [r.slug, r.location_type, r.location_detail])).toEqual([
      ["a-teams", "phone", null],
      ["b-custom-en", "phone", null],
      ["c-custom-es", "phone", null],
      ["d-custom-other", "custom", "Zoom link: https://example.com/room"],
      ["e-phone-call-us", "phone", "Call +1 305 555 0100"],
      ["f-phone-we-call", "phone", null],
      ["g-in-person", "in_person", "1 Main St, Miami"],
    ]);
    // Untouched rows keep updated_at; changed rows move it.
    for (const slug of ["d-custom-other", "e-phone-call-us", "f-phone-we-call", "g-in-person"]) {
      expect(after.find((r) => r.slug === slug)!.updated_at.getTime()).toBe(before.find((r) => r.slug === slug)!.updated_at.getTime());
    }
    for (const slug of ["a-teams", "b-custom-en", "c-custom-es"]) {
      expect(after.find((r) => r.slug === slug)!.updated_at.getTime()).toBeGreaterThan(before.find((r) => r.slug === slug)!.updated_at.getTime());
    }

    // New rows default to a phone call.
    const [fresh] = await db<{ location_type: string }[]>`
      insert into app.event_types (owner_user_id, slug, name, scheduling_mode) values (${u.id}, 'h-new', 'h-new', 'individual') returning location_type
    `;
    expect(fresh.location_type).toBe("phone");
    await db`delete from app.event_types where slug = 'h-new'`;

    // One summary audit entry, written by the system, with counts only.
    const entries = await audit();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      actor_user_id: null,
      action: "event_type.update_location_bulk",
      entity_type: "event_type",
      entity_id: null,
      before: { locationTypeDefault: "teams" },
      after: { locationTypeDefault: "phone", pagesUpdated: 3, migration: MIGRATION.replace(/\.sql$/, "") },
      via: "system",
    });
    expect(JSON.stringify(entries[0])).not.toMatch(/owner@|Page Owner|page-owner/);

    const [kept] = await db<{ location_type: string }[]>`select location_type from app.bookings`;
    expect(kept.location_type).toBe("teams");

    // A second run changes nothing and writes no audit entry.
    const settled = await rows();
    await db.unsafe(migrationSql());
    expect(await rows()).toEqual(settled);
    expect(await audit()).toHaveLength(1);
  });
});
