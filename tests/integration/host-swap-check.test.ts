import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { checkHostAvailability, swapBookingHost, SwapError } from "@/server/booking/swap";
import { actorOf, addTimeOff, busyAt, HOUR, insertBooking, live, notLive, sessionUser, swapWorld } from "./host-swap-world";

/**
 * The host availability check (spec 1, 2.1 item 1, 2.2 and 2.3; A2, A3, A10, A23, A26): who may
 * ask, the hard blocks, the soft conflicts with the target's own rules, and what each caller
 * sees and may force.
 */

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

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SwapError) return { code: err.code, message: err.message };
    throw err;
  }
  throw new Error("expected a SwapError");
}

describe("checkHostAvailability for an admin", () => {
  it("answers free for a free target", async () => {
    const w = await swapWorld(sql);
    const check = await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() });
    expect(check).toEqual({ free: true, checkedLive: true, canForce: false, hardBlocks: [], conflicts: [] });
  });

  it("shows busy time, time off and out of office with times, and may force them", async () => {
    const w = await swapWorld(sql);
    await addTimeOff(sql, w.mia.id, new Date(w.start.getTime() - HOUR), w.end);
    const check = await checkHostAvailability(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id },
      { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end, "tentative"), busyAt(w.start, w.end, "oof")] }) },
    );
    expect(check).toMatchObject({ free: false, checkedLive: true, canForce: true, hardBlocks: [] });
    expect(check.conflicts.map((c) => c.code).sort()).toEqual(["out_of_office", "outlook_busy", "time_off"]);
    expect(check.conflicts.find((c) => c.code === "time_off")).toEqual({
      code: "time_off",
      start: new Date(w.start.getTime() - HOUR).toISOString(),
      end: w.end.toISOString(),
    });
  });

  it("reports outlook_not_verified when Outlook is not answered live, and still reads the cache", async () => {
    const w = await swapWorld(sql);
    await sql`insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as) values (${w.mia.id}, 'cached-1', ${w.start}, ${w.end}, 'busy')`;
    const check = await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: notLive() });
    expect(check).toMatchObject({ free: false, checkedLive: false, canForce: true });
    expect(check.conflicts.map((c) => c.code)).toEqual(["outlook_busy", "outlook_not_verified"]);
    const failing = await checkHostAvailability(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id },
      { liveBusy: async () => Promise.reject(new Error("graph down")) },
    );
    expect(failing.checkedLive).toBe(false);
  });

  it("checks the target's own working hours, also on an individual page", async () => {
    const w = await swapWorld(sql, { mode: "individual" });
    await sql`update app.availability_schedules set weekly_rules = ${sql.json({ mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } as never)} where owner_user_id = ${w.oz.id}`;
    const check = await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() });
    expect(check.conflicts).toEqual([{ code: "outside_working_hours" }]);
  });

  it("checks busy time over the page's buffers", async () => {
    const w = await swapWorld(sql, { bufferAfter: 15 });
    const check = await checkHostAvailability(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id },
      { liveBusy: live({ [w.mia.id]: [busyAt(new Date(w.end.getTime() + 10 * 60_000), new Date(w.end.getTime() + HOUR))] }) },
    );
    expect(check.conflicts.map((c) => c.code)).toEqual(["outlook_busy"]);
  });

  it("ignores a former primary's own Outlook event of the booking only until its delete has run", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    await swapBookingHost(admin, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() });
    const backToAnn = () => checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: w.ann.id }, { liveBusy: live({ [w.ann.id]: [busyAt(w.start, w.end)] }) });
    // Ann's event of the booking is still on her calendar: its delete waits a minute.
    expect((await backToAnn()).free).toBe(true);
    // Once it is deleted, a block at the booking's exact time is another meeting.
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_delete' and booking_id = ${w.bookingId}`;
    expect((await backToAnn()).conflicts).toEqual([{ code: "outlook_busy", start: w.start.toISOString(), end: w.end.toISOString(), showAs: "busy" }]);
    // A delete that failed for good leaves the event in place.
    await sql`update app.jobs set status = 'dead' where kind = 'graph_event_delete' and booking_id = ${w.bookingId}`;
    expect((await backToAnn()).free).toBe(true);
  });

  it("ignores a former co-host's copy of the booking only until the primary's event drops them", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const admin = await actorOf(sql, w.admin.id);
    await swapBookingHost(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.cal.id }, { liveBusy: live() });
    const backToCal = () =>
      checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: w.cal.id, fromUserId: w.mia.id }, { liveBusy: live({ [w.cal.id]: [busyAt(w.start, w.end, "tentative")] }) });
    expect((await backToCal()).free).toBe(true);
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert' and booking_id = ${w.bookingId}`;
    expect((await backToCal()).conflicts.map((c) => c.code)).toEqual(["outlook_busy"]);
  });

  it("counts a block at the booking's exact time for a former host with no removal pending", async () => {
    const w = await swapWorld(sql);
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, reassigned_at)
      values (${w.bookingId}, ${w.mia.id}, 'primary', tstzrange(${w.start}, ${w.end}, '[)'), false, now() - interval '2 days')
    `;
    const check = await checkHostAvailability(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id },
      { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end)] }) },
    );
    expect(check.conflicts.map((c) => c.code)).toEqual(["outlook_busy"]);
  });

  it("reports a BTC double booking as a hard block that cannot be forced", async () => {
    const w = await swapWorld(sql);
    await insertBooking(sql, { eventTypeId: w.eventTypeId, start: w.start, end: w.end, hosts: [{ userId: w.mia.id, role: "primary" }] });
    const check = await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() });
    expect(check).toMatchObject({ free: false, canForce: false, hardBlocks: ["host_double_booked"] });
  });

  it("lets an admin pick anyone active, also outside the team", async () => {
    const w = await swapWorld(sql);
    expect((await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() })).free).toBe(true);
  });
});

describe("checkHostAvailability for a team admin", () => {
  it("shows time off and out of office as unavailable without times, and cannot force them", async () => {
    const w = await swapWorld(sql);
    await addTimeOff(sql, w.mia.id, w.start, w.end);
    const check = await checkHostAvailability(
      await actorOf(sql, w.teamAdmin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id },
      { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end, "oof"), busyAt(w.start, w.end, "busy")] }) },
    );
    expect(check).toMatchObject({ free: false, canForce: false });
    expect(check.conflicts).toEqual([{ code: "unavailable" }, { code: "outlook_busy", start: w.start.toISOString(), end: w.end.toISOString(), showAs: "busy" }]);
    expect(JSON.stringify(check)).not.toMatch(/time_off|out_of_office/);
  });

  it("may force busy time, and picks only active members of the page's team", async () => {
    const w = await swapWorld(sql);
    const actor = await actorOf(sql, w.teamAdmin.id);
    const check = await checkHostAvailability(actor, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end)] }) });
    expect(check).toMatchObject({ canForce: true });
    expect((await refusal(checkHostAvailability(actor, { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() }))).code).toBe("forbidden");
    await sql`update app.team_members set status = 'paused' where user_id = ${w.mia.id}`;
    expect((await refusal(checkHostAvailability(actor, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() }))).code).toBe("forbidden");
  });

  it("may not swap on another team's pages or on individual pages", async () => {
    const w = await swapWorld(sql);
    const other = await actorOf(sql, w.otherTeamAdmin.id);
    // Another team's team admin cannot read the booking at all.
    expect((await refusal(checkHostAvailability(other, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() }))).code).toMatch(/not_found|forbidden/);
    const solo = await swapWorld(sql, { mode: "individual" });
    expect((await refusal(checkHostAvailability(await actorOf(sql, solo.teamAdmin.id), { bookingId: solo.bookingId, toUserId: solo.mia.id }, { liveBusy: live() }))).code).toMatch(
      /not_found|forbidden/,
    );
  });
});

describe("checkHostAvailability refusals", () => {
  it("refuses agents, managers, page owners and the booking's own hosts", async () => {
    const w = await swapWorld(sql, { mode: "individual" });
    for (const who of [w.manager.id, w.ann.id, w.mia.id]) {
      expect((await refusal(checkHostAvailability(await actorOf(sql, who), { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() }))).code, who).toMatch(
        /not_found|forbidden/,
      );
    }
    // The manager can read the booking, so the answer is forbidden rather than not_found.
    expect((await refusal(checkHostAvailability(await actorOf(sql, w.manager.id), { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() }))).code).toBe("forbidden");
    expect((await refusal(checkHostAvailability(await actorOf(sql, w.ann.id), { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() }))).code).toBe("forbidden");
  });

  it("refuses an admin signed in as someone", async () => {
    const w = await swapWorld(sql);
    const user = await sessionUser(sql, w.admin.id);
    const err = await refusal(
      checkHostAvailability({ user: { ...user, impersonator: { id: w.manager.id, name: "Max", expiresAt: new Date(Date.now() + HOUR) } }, surface: "web" }, { bookingId: w.bookingId, toUserId: w.mia.id }),
    );
    expect(err.code).toBe("forbidden");
    expect(err.message).toMatch(/signed in as/i);
  });

  it("answers not_found for unknown bookings and targets", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    expect((await refusal(checkHostAvailability(admin, { bookingId: "00000000-0000-4000-8000-000000000001", toUserId: w.mia.id }))).code).toBe("not_found");
    expect((await refusal(checkHostAvailability(admin, { bookingId: "not-a-uuid", toUserId: w.mia.id }))).code).toBe("not_found");
    expect((await refusal(checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: "00000000-0000-4000-8000-000000000002" }))).code).toBe("not_found");
    expect((await refusal(checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: "nope" }))).code).toBe("invalid_request");
  });

  it("requires fromUserId on a booking with more than one active host", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const admin = await actorOf(sql, w.admin.id);
    expect((await refusal(checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live() }))).code).toBe("from_required");
    const check = await checkHostAvailability(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.cal.id }, { liveBusy: live() });
    expect(check.free).toBe(true);
  });

  it("reads ids in upper case as the same ids", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const check = await checkHostAvailability(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId.toUpperCase(), toUserId: w.mia.id.toUpperCase(), fromUserId: w.cal.id.toUpperCase() },
      { liveBusy: live() },
    );
    expect(check).toEqual({ free: true, checkedLive: true, canForce: false, hardBlocks: [], conflicts: [] });
  });
});

describe("checkHostAvailability hard blocks", () => {
  const blocksOf = async (w: Awaited<ReturnType<typeof swapWorld>>, toUserId: string, fromUserId?: string) =>
    (await checkHostAvailability(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId, fromUserId }, { liveBusy: live() })).hardBlocks;

  it("reports the booking's state", async () => {
    const imported = await swapWorld(sql);
    await sql`update app.bookings set import_source = 'calendly' where id = ${imported.bookingId}`;
    expect(await blocksOf(imported, imported.mia.id)).toEqual(["imported"]);

    const cancelled = await swapWorld(sql, { status: "cancelled" });
    expect(await blocksOf(cancelled, cancelled.mia.id)).toEqual(["not_live"]);

    const moved = await swapWorld(sql);
    await sql`update app.bookings set status = 'rescheduled' where id = ${moved.bookingId}`;
    expect(await blocksOf(moved, moved.mia.id)).toEqual(["not_live"]);

    const started = await swapWorld(sql, { startInHours: -0.25 });
    expect(await blocksOf(started, started.mia.id)).toEqual(["already_started"]);

    const ended = await swapWorld(sql, { startInHours: -3 });
    expect(await blocksOf(ended, ended.mia.id)).toEqual(["already_started"]);
  });

  it("checks a flagged booking like a confirmed one", async () => {
    const w = await swapWorld(sql);
    await sql`update app.bookings set status = 'flagged', flagged_reason = 'Reassignment needed' where id = ${w.bookingId}`;
    expect(await blocksOf(w, w.mia.id)).toEqual([]);
  });

  it("reports the target's and the hosts' state", async () => {
    const w = await swapWorld(sql);
    expect(await blocksOf(w, w.ann.id)).toEqual(["target_already_host"]);
    expect(await blocksOf(w, w.mia.id, w.oz.id)).toEqual(["host_not_on_booking"]);
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${w.mia.id}`;
    expect(await blocksOf(w, w.mia.id)).toEqual(["target_no_calendar"]);
    await sql`update app.users set is_active = false where id = ${w.oz.id}`;
    expect(await blocksOf(w, w.oz.id)).toEqual(["target_inactive"]);
  });
});
