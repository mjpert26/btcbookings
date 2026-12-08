import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { createTimeOff, listTimeOff } from "@/server/time-off";
import { TIME_OFF_MAX_FUTURE, type TimeOffInput } from "@/lib/time-off";

/**
 * The parts of src/server/time-off that the time off API (spec 5) adds: listTimeOff gains an
 * offset, and a refused createTimeOff says why with a code (not_found, invalid, limit).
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

const NY = "America/New_York";

/** A New York date `days` from today. */
function nyDay(days: number): string {
  return DateTime.now().setZone(NY).plus({ days }).toISODate()!;
}

async function create(actorId: string, userId: string, input: TimeOffInput) {
  return withUser(actorId, (tx) => createTimeOff(tx, { actorUserId: actorId, userId, input }));
}

describe("listTimeOff offset", () => {
  it("pages blocks that have not ended, soonest first", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    for (const d of [5, 3, 4]) {
      const res = await create(admin.id, host.id, { allDay: true, startDate: nyDay(d) });
      expect(res.ok).toBe(true);
    }
    const all = await withUser(admin.id, (tx) => listTimeOff(tx, { userId: host.id }));
    expect(all.map((b) => DateTime.fromJSDate(b.startsAt, { zone: NY }).toISODate())).toEqual([nyDay(3), nyDay(4), nyDay(5)]);

    const first = await withUser(admin.id, (tx) => listTimeOff(tx, { userId: host.id, limit: 2, offset: 0 }));
    const second = await withUser(admin.id, (tx) => listTimeOff(tx, { userId: host.id, limit: 2, offset: 2 }));
    expect(first.map((b) => b.id)).toEqual(all.slice(0, 2).map((b) => b.id));
    expect(second.map((b) => b.id)).toEqual(all.slice(2).map((b) => b.id));
  });
});

describe("createTimeOff failure codes", () => {
  it("answers not_found for a missing or inactive user", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const gone = await makeUser(sql);
    await sql`update app.users set is_active = false where id = ${gone.id}`;
    for (const userId of [randomUUID(), gone.id]) {
      const res = await create(admin.id, userId, { allDay: true, startDate: nyDay(3) });
      expect(res).toMatchObject({ ok: false, code: "not_found" });
    }
  });

  it("answers invalid with the field errors", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const res = await create(admin.id, host.id, { allDay: false, startDate: nyDay(3), startTime: "25:00", endTime: "10:00" });
    expect(res).toMatchObject({ ok: false, code: "invalid", errors: { startTime: expect.any(String) } });
  });

  it("answers limit when the person already has the maximum of upcoming blocks", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    await sql`
      insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone, created_by)
      select ${host.id}, now() + make_interval(days => 1, hours => g), now() + make_interval(days => 1, hours => g, mins => 30),
             false, ${NY}, ${admin.id}
      from generate_series(1, ${TIME_OFF_MAX_FUTURE}) g
    `;
    const res = await create(admin.id, host.id, { allDay: true, startDate: nyDay(40) });
    expect(res).toMatchObject({ ok: false, code: "limit" });
  });
});
