import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { parseEvent } from "@/server/graph/busy";
import { resolveAllDay } from "@/server/scheduling/slots";

/**
 * FB-04 migration: all-day rows already in app.busy_blocks (stored at UTC midnight, or for
 * older rows at another zone's midnight) are re-anchored to local midnight in the owner's
 * zone, with the same rule the Graph sync now applies (parseEvent).
 */

const MIGRATION = path.resolve(__dirname, "../../supabase/migrations/20261203170000_busy_blocks_all_day_local_midnight.sql");
const LA = "America/Los_Angeles";
const NY = "America/New_York";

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

type Row = { graph_event_id: string; start_at: Date; end_at: Date; is_all_day: boolean; updated_at: Date };

async function rows(): Promise<Row[]> {
  return sql<Row[]>`select graph_event_id, start_at, end_at, is_all_day, updated_at from app.busy_blocks order by graph_event_id`;
}

async function runMigration(): Promise<void> {
  await sql.unsafe(readFileSync(MIGRATION, "utf8"));
}

/** The same boundaries as the Graph sync computes them now, for an event returned in UTC. */
function asSyncStoresIt(start: string, end: string, zone: string): [string, string] {
  const utc = (iso: string) => ({ dateTime: iso.replace("Z", ""), timeZone: "UTC" });
  const parsed = parseEvent({ id: "e", isAllDay: true, showAs: "oof", start: utc(start), end: utc(end) }, zone);
  if (!parsed) throw new Error("event did not parse");
  return [parsed.startAt.toISOString(), parsed.endAt.toISOString()];
}

describe("busy_blocks all-day migration", () => {
  it("re-anchors all-day rows to local midnight in the owner's zone, like the sync, and is idempotent", async () => {
    const zones = {
      la: LA,
      ny: NY,
      akl: "Pacific/Auckland",
      hav: "America/Havana",
      bad: "Not/AZone",
      cet: "CET",
      met: "MET",
      eet: "EET",
      wet: "WET",
    } as const;
    const users = Object.fromEntries(
      await Promise.all(Object.entries(zones).map(async ([k, timezone]) => [k, (await makeUser(sql, { timezone, calendar: null })).id])),
    ) as Record<keyof typeof zones, string>;

    // [owner, id, stored start, stored end, expected start, expected end]
    const cases: [keyof typeof zones, string, string, string, string, string][] = [
      // Out of office on Thursday Dec 24, cached at UTC midnight.
      ["la", "la-dec24", "2026-12-24T00:00:00Z", "2026-12-25T00:00:00Z", "2026-12-24T08:00:00Z", "2026-12-25T08:00:00Z"],
      ["la", "la-dec23-25", "2026-12-23T00:00:00Z", "2026-12-26T00:00:00Z", "2026-12-23T08:00:00Z", "2026-12-26T08:00:00Z"],
      // A row cached before the UTC-midnight normalization: New York midnight converted to UTC.
      ["la", "la-ny-made", "2026-12-24T05:00:00Z", "2026-12-25T05:00:00Z", "2026-12-24T08:00:00Z", "2026-12-25T08:00:00Z"],
      ["ny", "ny-dec24", "2026-12-24T00:00:00Z", "2026-12-25T00:00:00Z", "2026-12-24T05:00:00Z", "2026-12-25T05:00:00Z"],
      // The day of the fall-back change lasts 25 hours.
      ["ny", "ny-fall-back", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
      // East of UTC+12: midnight on Dec 24 in Auckland is 11:00 UTC on Dec 23.
      ["akl", "akl-dec24", "2026-12-24T00:00:00Z", "2026-12-25T00:00:00Z", "2026-12-23T11:00:00Z", "2026-12-24T11:00:00Z"],
      // Havana: midnight occurs twice on Nov 1 (the earlier instant counts) and not at all on Mar 8.
      ["hav", "hav-fall-back", "2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z"],
      ["hav", "hav-spring", "2026-03-08T00:00:00Z", "2026-03-09T00:00:00Z", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z"],
      // An unknown zone falls back to UTC midnight.
      ["bad", "bad-zone", "2026-12-24T08:00:00Z", "2026-12-25T08:00:00Z", "2026-12-24T00:00:00Z", "2026-12-25T00:00:00Z"],
      // CET, MET, EET and WET observe summer time, as Luxon reads them, although PostgreSQL
      // reads these names as fixed-offset abbreviations. Midnight on Jul 1 in CET is 22:00 UTC.
      ["cet", "cet-jul1", "2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z", "2026-06-30T22:00:00Z", "2026-07-01T22:00:00Z"],
      ["cet", "cet-dec24", "2026-12-24T00:00:00Z", "2026-12-25T00:00:00Z", "2026-12-23T23:00:00Z", "2026-12-24T23:00:00Z"],
      // A summer row the sync already stored at local midnight stays where it is.
      ["cet", "cet-synced", "2026-07-09T22:00:00Z", "2026-07-10T22:00:00Z", "2026-07-09T22:00:00Z", "2026-07-10T22:00:00Z"],
      ["met", "met-jul1", "2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z", "2026-06-30T22:00:00Z", "2026-07-01T22:00:00Z"],
      ["eet", "eet-jul1", "2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z", "2026-06-30T21:00:00Z", "2026-07-01T21:00:00Z"],
      ["wet", "wet-jul1", "2026-07-01T00:00:00Z", "2026-07-02T00:00:00Z", "2026-06-30T23:00:00Z", "2026-07-01T23:00:00Z"],
    ];
    // Cuba's daylight-saving dates differ between tz database releases. The Havana case is only
    // meaningful when this database's tz data agrees with the expectation (production's does);
    // otherwise it is left out rather than asserting a release-specific answer.
    const [{ havana }] = await sql<{ havana: Date }[]>`
      select ('2026-11-02 00:00'::timestamp at time zone 'America/Havana') as havana`;
    if (havana.toISOString() !== "2026-11-02T05:00:00.000Z") {
      const at = cases.findIndex((c) => c[1] === "hav-fall-back");
      if (at >= 0) cases.splice(at, 1);
    }
    for (const [owner, id, start, end] of cases) {
      await sql`
        insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as, is_all_day)
        values (${users[owner]}, ${id}, ${start}, ${end}, 'oof', true)
      `;
    }
    // Timed events are not touched, even at UTC midnight.
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as, is_all_day)
      values (${users.la}, 'la-timed', '2026-12-24T00:00:00Z', '2026-12-25T00:00:00Z', 'busy', false)
    `;
    const timedBefore = (await rows()).find((r) => r.graph_event_id === "la-timed");

    await runMigration();
    const after = await rows();
    const byId = new Map(after.map((r) => [r.graph_event_id, r]));
    for (const [owner, id, start, end, expStart, expEnd] of cases) {
      const r = byId.get(id)!;
      const got: [string, string] = [r.start_at.toISOString(), r.end_at.toISOString()];
      const expected: [string, string] = [new Date(expStart).toISOString(), new Date(expEnd).toISOString()];
      expect([id, ...got]).toEqual([id, ...expected]);
      // The sync stores a newly read event the same way, and the slot engine leaves the row as it is.
      expect([id, ...asSyncStoresIt(start, end, zones[owner])]).toEqual([id, ...expected]);
      const range = { start: r.start_at.getTime(), end: r.end_at.getTime() };
      expect(resolveAllDay(range, zones[owner])).toEqual(range);
    }
    expect(timedBefore).toBeDefined();
    expect(byId.get("la-timed")).toEqual(timedBefore);

    // Running it again changes nothing, not even updated_at.
    await runMigration();
    expect(await rows()).toEqual(after);
  });
});
