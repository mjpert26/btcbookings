import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { goLiveImportedPages, listImportedPages, pauseImportedPages } from "@/server/import/calendly/cutover";

/** The merge migration (20261209140100), run again after test data is inserted. */
const MERGE_SQL = readFileSync(
  path.resolve(__dirname, "../../supabase/migrations/20261209140100_merge_personal_meeting_types.sql"),
  "utf8",
);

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

async function merge() {
  await sql.unsafe(MERGE_SQL);
}

async function question(eventTypeId: string, key: string, label: string, required = false, position = 0) {
  await sql`
    insert into app.event_type_questions (event_type_id, key, type, label, required, position)
    values (${eventTypeId}, ${key}, 'text', ${sql.json({ en: label })}, ${required}, ${position})
  `;
}

async function copy(ownerId: string, over: Parameters<typeof makeEvent>[2] & { importActive?: boolean } = {}) {
  const ev = await makeEvent(sql, { userId: ownerId }, { name: "Intro Call", slug: "intro-call", locationType: "phone", isActive: false, ...over });
  await sql`
    update app.event_types set import_source = 'calendly', import_ref = ${ev.id},
      import_meta = ${sql.json({ active: over.importActive ?? true })}
    where id = ${ev.id}
  `;
  return ev;
}

async function shared() {
  return sql<{ id: string; slug: string; name: string; is_active: boolean; description: Record<string, string>; merge_key: string }[]>`
    select id, slug, name, is_active, description, merge_key from app.event_types
    where owner_user_id is null and team_id is null order by slug
  `;
}

async function assignments(eventTypeId: string) {
  return sql<{ user_id: string; is_active: boolean; import_ready: boolean }[]>`
    select user_id, is_active, import_ready from app.event_type_assignments where event_type_id = ${eventTypeId} order by user_id
  `;
}

describe("merge migration", () => {
  it("merges identical copies into one shared type and assigns every owner", async () => {
    const [a, b, c] = await Promise.all([makeHost(sql), makeHost(sql), makeHost(sql)]);
    const ea = await copy(a.id, { isActive: true });
    const eb = await copy(b.id, { name: "  intro   call " });
    const ec = await copy(c.id, { importActive: false });
    for (const e of [ea, eb, ec]) await question(e.id, "business_name", "Business Name", true);

    await merge();

    const types = await shared();
    expect(types).toHaveLength(1);
    expect(types[0]).toMatchObject({ slug: "intro-call", name: "Intro Call", is_active: true });
    const assigned = await assignments(types[0].id);
    expect(assigned).toEqual(
      [
        { user_id: a.id, is_active: true, import_ready: true },
        { user_id: b.id, is_active: false, import_ready: true },
        { user_id: c.id, is_active: false, import_ready: false },
      ].sort((x, y) => x.user_id.localeCompare(y.user_id)),
    );
    const old = await sql<{ id: string; is_active: boolean; merged_into_event_type_id: string }[]>`
      select id, is_active, merged_into_event_type_id from app.event_types where owner_user_id is not null
    `;
    expect(old.every((r) => !r.is_active && r.merged_into_event_type_id === types[0].id)).toBe(true);
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.event_type_questions where event_type_id = ${types[0].id}`;
    expect(n).toBe(1);
    const log = await sql<{ old_event_type_id: string; was_active: boolean }[]>`select old_event_type_id, was_active from app.event_type_merges`;
    expect(log.find((l) => l.old_event_type_id === ea.id)?.was_active).toBe(true);
    expect(log).toHaveLength(3);
  });

  it("splits copies whose questions differ and gives the smaller group a suffixed slug", async () => {
    const hosts = await Promise.all([makeHost(sql), makeHost(sql), makeHost(sql)]);
    const evs = await Promise.all(hosts.map((h) => copy(h.id)));
    await question(evs[0].id, "business_name", "Business Name", true);
    await question(evs[1].id, "business_name", "business name ", true);
    await question(evs[2].id, "phone", "Phone number", true);

    await merge();

    const types = await shared();
    expect(types.map((t) => t.slug)).toEqual(["intro-call", "intro-call-2"]);
    expect((await assignments(types[0].id)).map((a) => a.user_id).sort()).toEqual([hosts[0].id, hosts[1].id].sort());
    expect((await assignments(types[1].id)).map((a) => a.user_id)).toEqual([hosts[2].id]);
    const [q] = await sql<{ key: string }[]>`select key from app.event_type_questions where event_type_id = ${types[1].id}`;
    expect(q.key).toBe("phone");
  });

  it("splits copies whose location or reminders differ", async () => {
    const [a, b, c] = await Promise.all([makeHost(sql), makeHost(sql), makeHost(sql)]);
    await copy(a.id);
    await copy(b.id, { locationDetail: "We call you" });
    const ec = await copy(c.id);
    await sql`update app.event_types set reminder_offsets_min = '{60}' where id = ${ec.id}`;
    await merge();
    expect(await shared()).toHaveLength(3);
  });

  it("takes settings from the active copy, then the one with most bookings", async () => {
    const [a, b] = await Promise.all([makeHost(sql), makeHost(sql)]);
    const busy = await copy(a.id, { description: { en: "busy copy" } });
    await copy(b.id, { description: { en: "quiet copy" } });
    const start = new Date(Date.now() + 86_400_000);
    await makeBooking(sql, { eventTypeId: busy.id, hosts: [{ userId: a.id }], start, end: new Date(start.getTime() + 1_800_000) });
    await merge();
    expect((await shared())[0].description).toEqual({ en: "busy copy" });

    await truncateAll(sql);
    const [c, d] = await Promise.all([makeHost(sql), makeHost(sql)]);
    const withBookings = await copy(c.id, { description: { en: "inactive" } });
    await copy(d.id, { description: { en: "active" }, isActive: true });
    await makeBooking(sql, { eventTypeId: withBookings.id, hosts: [{ userId: c.id }], start, end: new Date(start.getTime() + 1_800_000) });
    await merge();
    expect((await shared())[0].description).toEqual({ en: "active" });
  });

  it("keeps the slug most copies use and redirect targets for the others", async () => {
    const hosts = await Promise.all([makeHost(sql), makeHost(sql), makeHost(sql)]);
    await copy(hosts[0].id, { slug: "intro" });
    await copy(hosts[1].id, { slug: "intro-call" });
    await copy(hosts[2].id, { slug: "intro-call" });
    await merge();
    expect((await shared()).map((t) => t.slug)).toEqual(["intro-call"]);
    const logs = await sql<{ old_slug: string }[]>`select old_slug from app.event_type_merges order by old_slug`;
    expect(logs.map((l) => l.old_slug)).toEqual(["intro", "intro-call", "intro-call"]);
  });

  it("is idempotent, never touches bookings, and reuses the shared type for later copies", async () => {
    const [a, b, c] = await Promise.all([makeHost(sql), makeHost(sql), makeHost(sql)]);
    const ea = await copy(a.id);
    await copy(b.id);
    const start = new Date(Date.now() + 86_400_000);
    await makeBooking(sql, { eventTypeId: ea.id, hosts: [{ userId: a.id }], start, end: new Date(start.getTime() + 1_800_000) });
    const before = await sql`select to_jsonb(b) as row from app.bookings b order by id`;

    await merge();
    await merge();
    const types = await shared();
    expect(types).toHaveLength(1);
    expect(await sql`select to_jsonb(b) as row from app.bookings b order by id`).toEqual(before);

    await copy(c.id);
    await merge();
    expect(await shared()).toHaveLength(1);
    expect((await assignments(types[0].id)).map((x) => x.user_id).sort()).toEqual([a.id, b.id, c.id].sort());
  });

  it("leaves personal language families alone", async () => {
    const a = await makeHost(sql);
    const parent = await makeEvent(sql, { userId: a.id }, { slug: "intro-call" });
    await makeEvent(sql, { userId: a.id }, { slug: "intro-call", language: "es", parentId: parent.id });
    await merge();
    expect(await shared()).toHaveLength(0);
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.event_types where merged_into_event_type_id is not null`;
    expect(n).toBe(0);
  });

  it("hands the Calendly cutover to the assignments of merged pages", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const [a, b] = await Promise.all([makeHost(sql), makeHost(sql, { calendar: "broken" })]);
    await copy(a.id);
    await copy(b.id);
    await merge();
    const [type] = await shared();

    const rows = await listImportedPages(admin);
    expect(rows.find((r) => r.id === a.id)).toMatchObject({ kind: "user", ready: 1, live: 0, readyNotConnected: 0 });
    expect(rows.find((r) => r.id === b.id)).toMatchObject({ kind: "user", ready: 1, live: 0, readyNotConnected: 1 });

    // Everyone: only people with a connected Outlook; merged rows themselves stay off.
    expect(await goLiveImportedPages(admin, { kind: "all" })).toEqual({ live: 1, skipped: { personal: 1, team: 0 }, liveWithoutCalendar: 0 });
    expect((await assignments(type.id)).filter((x) => x.is_active).map((x) => x.user_id)).toEqual([a.id]);
    expect(await sql`select 1 from app.event_types where owner_user_id is not null and is_active`).toHaveLength(0);
    // One rep: goes live without Outlook, with a warning.
    expect(await goLiveImportedPages(admin, { kind: "user", userId: b.id })).toEqual({ live: 1, skipped: { personal: 0, team: 0 }, liveWithoutCalendar: 1 });
    expect(await pauseImportedPages(admin, { kind: "user", userId: a.id })).toBe(1);
    expect((await assignments(type.id)).filter((x) => x.is_active).map((x) => x.user_id)).toEqual([b.id]);
  });
});
