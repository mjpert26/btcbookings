import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { withAuditContext } from "@/server/audit";
import { swapBookingHost, SwapError, type SwapActor, type SwapRequest, type SwapOptions } from "@/server/booking/swap";
import { actorOf, activeHosts, addTimeOff, busyAt, HOUR, insertBooking, live, sessionUser, swapWorld, type SwapWorld } from "./host-swap-world";

/**
 * The swap transaction (spec 2.1 and 2.4; A2 to A6, A10, A23): who may swap, what refuses,
 * what forcing overrides, and the rows and audit entries a swap writes.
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

async function refusal(p: Promise<unknown>): Promise<SwapError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SwapError) return err;
    throw err;
  }
  throw new Error("expected a SwapError");
}

async function swap(actor: SwapActor, req: SwapRequest, opts: SwapOptions = {}) {
  return swapBookingHost(actor, req, { liveBusy: live(), ...opts });
}

async function rows(bookingId: string) {
  return sql<{ user_id: string; role: string; active: boolean; reassigned_at: Date | null; assignment: string | null; team_member_id: string | null; recent: boolean }[]>`
    select user_id, role, active, reassigned_at, assignment, team_member_id, assigned_at > now() - interval '1 minute' as recent
    from app.booking_hosts where booking_id = ${bookingId}
  `;
}

/** Waits until a session of this database waits for an advisory lock. */
async function waitForLockWaiter(): Promise<void> {
  for (let i = 0; i < 300; i++) {
    const [{ waiting }] = await sql<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_locks l join pg_database d on d.oid = l.database
      where d.datname = current_database() and l.locktype = 'advisory' and not l.granted
    `;
    if (waiting > 0) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the swap never waited for the assignment lock");
}

async function rrCount(memberId: string): Promise<number> {
  const [r] = await sql<{ n: number }[]>`select rr_assignment_count::int as n from app.team_members where id = ${memberId}`;
  return r.n;
}

async function reassignEntries(bookingId: string) {
  return sql<{ actor_user_id: string | null; via: string | null; before: Record<string, unknown>; after: Record<string, unknown> }[]>`
    select actor_user_id, via, before, after from app.audit_log where entity_type = 'booking' and entity_id = ${bookingId} and action = 'booking.reassign'
    order by created_at
  `;
}

describe("swapBookingHost on each kind of page", () => {
  it("swaps a round-robin booking's host, credits the new member once and records the swap", async () => {
    const w = await swapWorld(sql);
    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/b', ${["booking.reassigned"]}, 'x', 'whsec_x')`;
    const before = await rrCount(w.memberIds[w.mia.id]);
    const r = await swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { swapId: "5f0b8f43-8e44-4c7e-9a8e-3f1f1b2b9c01" });
    expect(r).toEqual({
      id: "5f0b8f43-8e44-4c7e-9a8e-3f1f1b2b9c01",
      changed: true,
      replayed: false,
      appliedSwap: null,
      fromUserId: w.ann.id,
      toUserId: w.mia.id,
      role: "primary",
      forced: false,
      checkedLive: true,
      overriddenConflicts: [],
      repNoShowCheckExempt: false,
      salesforceOwner: { status: "not_applicable", reason: "disabled" },
    });
    const all = await rows(w.bookingId);
    expect(all.find((h) => h.user_id === w.ann.id)).toMatchObject({ active: false, reassigned_at: expect.any(Date) });
    expect(all.find((h) => h.user_id === w.mia.id)).toMatchObject({
      active: true,
      role: "primary",
      assignment: "swap",
      recent: true,
      team_member_id: w.memberIds[w.mia.id],
      reassigned_at: null,
    });
    expect(await rrCount(w.memberIds[w.mia.id])).toBe(before + 1);
    // One booking.reassigned webhook per swap, fired by reassigned_at.
    expect(await sql`select 1 from app.jobs where kind = 'webhook_dispatch' and booking_id = ${w.bookingId} and payload ->> 'event' = 'booking.reassigned'`).toHaveLength(1);
  });

  it("swaps the host of an individual page to anyone active, without round-robin credit", async () => {
    const w = await swapWorld(sql, { mode: "individual" });
    const r = await swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.oz.id });
    expect(r).toMatchObject({ changed: true, fromUserId: w.ann.id, toUserId: w.oz.id, role: "primary" });
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.oz.id}:primary`]);
    expect((await rows(w.bookingId)).find((h) => h.user_id === w.oz.id)?.team_member_id).toBeNull();
  });

  it("swaps a collective booking's primary or a co-host, keeping the other host", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const admin = await actorOf(sql, w.admin.id);
    expect(await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.cal.id })).toMatchObject({ role: "collective" });
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.ann.id}:primary`, `${w.mia.id}:collective`]);
    expect(await swap(admin, { bookingId: w.bookingId, toUserId: w.oz.id, fromUserId: w.ann.id })).toMatchObject({ role: "primary" });
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.oz.id}:primary`, `${w.mia.id}:collective`]);
  });

  it("confirms a flagged booking and keeps the previous reason in the audit entry", async () => {
    const w = await swapWorld(sql);
    await sql`update app.bookings set status = 'flagged', flagged_reason = 'Reassignment needed: no eligible host is free' where id = ${w.bookingId}`;
    await swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id });
    const [b] = await sql`select status, flagged_reason from app.bookings where id = ${w.bookingId}`;
    expect(b).toEqual({ status: "confirmed", flagged_reason: null });
    const [entry] = await reassignEntries(w.bookingId);
    expect(entry.after).toMatchObject({ previousStatus: "flagged", previousFlaggedReason: "Reassignment needed: no eligible host is free" });
  });
});

describe("conflicts and forcing", () => {
  it("refuses busy time and changes nothing, then swaps when forced with a reason", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    const busy = live({ [w.mia.id]: [busyAt(w.start, w.end)] });
    const err = await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: busy }));
    expect(err.code).toBe("host_unavailable");
    expect(err.details).toEqual({
      checkedLive: true,
      canForce: true,
      conflicts: [{ code: "outlook_busy", start: w.start.toISOString(), end: w.end.toISOString(), showAs: "busy" }],
    });
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.ann.id}:primary`]);
    expect(await reassignEntries(w.bookingId)).toHaveLength(0);

    const r = await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Ann is out sick today" }, { liveBusy: busy });
    expect(r).toMatchObject({ changed: true, forced: true, overriddenConflicts: ["outlook_busy"], repNoShowCheckExempt: true });
    expect((await rows(w.bookingId)).find((h) => h.user_id === w.mia.id)?.assignment).toBe("swap_forced");
  });

  it("needs a reason of 3 to 500 characters to force, and never forces on MCP", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    for (const reason of [undefined, null, "  ab ", "x".repeat(501)]) {
      expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason }))).code, String(reason)).toBe("invalid_request");
    }
    const mcp = await actorOf(sql, w.admin.id, "mcp");
    expect((await refusal(swap(mcp, { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Valid reason" }))).code).toBe("invalid_request");
    const err = await refusal(swap(mcp, { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end)] }) }));
    expect(err).toMatchObject({ code: "host_unavailable", message: "Resolve the conflict, or a person can use Assign anyway on the booking page." });
    expect(err.details).toMatchObject({ canForce: false });
  });

  it("refuses time off to a team admin even when forced, and lets an admin force it", async () => {
    const w = await swapWorld(sql);
    await addTimeOff(sql, w.mia.id, w.start, w.end);
    const err = await refusal(swap(await actorOf(sql, w.teamAdmin.id), { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Need someone now" }));
    expect(err.code).toBe("host_unavailable");
    expect(err.details).toEqual({ checkedLive: true, canForce: false, conflicts: [{ code: "unavailable" }] });
    const r = await swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Mia agreed to cover" });
    expect(r).toMatchObject({ forced: true, overriddenConflicts: ["unavailable"] });
  });

  it("lets a team admin force busy time and working hours", async () => {
    const w = await swapWorld(sql);
    await sql`update app.availability_schedules set weekly_rules = ${sql.json({ mon: [], tue: [], wed: [], thu: [], fri: [], sat: [], sun: [] } as never)} where owner_user_id = ${w.mia.id}`;
    const r = await swap(
      await actorOf(sql, w.teamAdmin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Covering the call" },
      { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end, "tentative")] }) },
    );
    expect(r).toMatchObject({ forced: true, overriddenConflicts: ["outlook_busy", "outside_working_hours"] });
  });

  it("does not count force as forced when nothing needed overriding", async () => {
    const w = await swapWorld(sql);
    const r = await swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Just in case" });
    expect(r).toMatchObject({ forced: false, overriddenConflicts: [] });
    expect(await sql`select 1 from app.audit_log where entity_type = 'booking_swap'`).toHaveLength(0);
  });

  it("refuses a BTC double booking even when forced", async () => {
    const w = await swapWorld(sql);
    await insertBooking(sql, { eventTypeId: w.eventTypeId, start: w.start, end: w.end, hosts: [{ userId: w.mia.id, role: "primary" }] });
    const err = await refusal(swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Override everything" }));
    expect(err.code).toBe("host_double_booked");
  });

  it("gives one of two simultaneous swaps of different bookings to the same target, the other host_double_booked", async () => {
    const w = await swapWorld(sql);
    const second = await insertBooking(sql, {
      eventTypeId: w.eventTypeId,
      start: w.start,
      end: w.end,
      hosts: [{ userId: w.cal.id, role: "primary", teamMemberId: w.memberIds[w.cal.id] }],
    });
    const admin = await actorOf(sql, w.admin.id);
    const results = await Promise.allSettled([swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id }), swap(admin, { bookingId: second, toUserId: w.mia.id })]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(failed.reason).toMatchObject({ code: "host_double_booked" });
  });
});

describe("refusals", () => {
  it("refuses started, ended, cancelled, rescheduled and imported bookings", async () => {
    const cases: [Partial<Parameters<typeof swapWorld>[1]>, string | null, string][] = [
      [{ startInHours: -0.1 }, null, "already_started"],
      [{ startInHours: -5 }, null, "already_started"],
      [{ status: "cancelled" }, null, "not_live"],
      [{}, "update app.bookings set status = 'rescheduled'", "not_live"],
      [{}, "update app.bookings set import_source = 'calendly'", "imported"],
    ];
    for (const [opts, change, code] of cases) {
      await truncateAll(sql);
      const w = await swapWorld(sql, opts);
      if (change) await sql.unsafe(`${change} where id = '${w.bookingId}'`);
      expect((await refusal(swap(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }))).code, code).toBe(code);
    }
  });

  it("refuses targets that are inactive, without Outlook or already hosts", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.ann.id }))).code).toBe("target_already_host");
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${w.mia.id}`;
    expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id }))).code).toBe("target_no_calendar");
    await sql`update app.users set is_active = false where id = ${w.oz.id}`;
    expect((await refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.oz.id }))).code).toBe("target_inactive");
  });

  it("refuses agents, managers, page owners, hosts and an admin signed in as someone", async () => {
    const w = await swapWorld(sql, { mode: "individual" });
    for (const who of [w.manager.id, w.ann.id, w.mia.id, w.teamAdmin.id]) {
      expect((await refusal(swap(await actorOf(sql, who), { bookingId: w.bookingId, toUserId: w.oz.id }))).code, who).toMatch(/^(forbidden|not_found)$/);
    }
    const user = await sessionUser(sql, w.admin.id);
    const err = await refusal(
      swap({ user: { ...user, impersonator: { id: w.manager.id, name: "Max", expiresAt: new Date(Date.now() + HOUR) } }, surface: "web" }, { bookingId: w.bookingId, toUserId: w.oz.id }),
    );
    expect(err.code).toBe("forbidden");
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.ann.id}:primary`]);
  });

  it("lets a team admin assign active members of the page's team only", async () => {
    const w = await swapWorld(sql);
    const ta = await actorOf(sql, w.teamAdmin.id);
    expect((await refusal(swap(ta, { bookingId: w.bookingId, toUserId: w.oz.id }))).code).toBe("forbidden");
    expect(await swap(ta, { bookingId: w.bookingId, toUserId: w.mia.id })).toMatchObject({ changed: true });
  });
});

describe("audit", () => {
  it("records the swap with collapsed codes and keeps the reason in an admin-only entry", async () => {
    const w = await swapWorld(sql);
    await addTimeOff(sql, w.mia.id, w.start, w.end);
    const apiAdmin = await actorOf(sql, w.admin.id, "api");
    const r = await withAuditContext({ ipHash: null, via: "api" }, () =>
      swap(
        apiAdmin,
        { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Private: Ann has a family emergency" },
        { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end, "oof")] }) },
      ),
    );
    const [entry] = await reassignEntries(w.bookingId);
    expect(entry).toMatchObject({ actor_user_id: w.admin.id, via: "api" });
    expect(entry.after).toEqual({
      swapId: r.id,
      manual: true,
      fromUserId: w.ann.id,
      toUserId: w.mia.id,
      role: "primary",
      forced: true,
      overriddenConflictCodes: ["unavailable"],
      checkedLive: true,
      previousStatus: "confirmed",
      previousFlaggedReason: null,
    });
    expect(JSON.stringify(entry)).not.toMatch(/family emergency|time_off|out_of_office/);

    const [detail] = await sql<{ action: string; entity_id: string; actor_user_id: string; after: Record<string, unknown> }[]>`
      select action, entity_id, actor_user_id, after from app.audit_log where entity_type = 'booking_swap'
    `;
    expect(detail).toMatchObject({ action: "booking_swap.detail", entity_id: r.id, actor_user_id: w.admin.id });
    expect(detail.after).toMatchObject({ bookingId: w.bookingId, reason: "Private: Ann has a family emergency" });
    expect((detail.after.conflicts as { code: string }[]).map((c) => c.code).sort()).toEqual(["out_of_office", "time_off"]);

    // Only admins read booking_swap entries; page owners, team admins, hosts and managers do not.
    const readable = async (userId: string) => (await withUser(userId, (tx) => tx`select 1 from app.audit_log where entity_type = 'booking_swap'`)).length;
    expect(await readable(w.admin.id)).toBe(1);
    for (const who of [w.ann.id, w.mia.id, w.teamAdmin.id, w.manager.id]) expect(await readable(who), who).toBe(0);
    // Hosts and team admins still see the booking entry itself.
    const history = async (userId: string) =>
      (await withUser(userId, (tx) => tx`select 1 from app.audit_log where entity_type = 'booking' and entity_id = ${w.bookingId} and action = 'booking.reassign'`)).length;
    expect(await history(w.mia.id)).toBe(1);
    expect(await history(w.teamAdmin.id)).toBe(1);
  });
});

describe("races and repeats", () => {
  it("answers changed: false with the applied swap when the same swap was already made", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    const first = await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id });
    const jobs = await sql`select count(*)::int as n from app.jobs`;
    const again = await swap(await actorOf(sql, w.teamAdmin.id), { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id, force: true, reason: "Again" });
    expect(again).toMatchObject({
      changed: false,
      replayed: false,
      forced: false,
      fromUserId: w.ann.id,
      toUserId: w.mia.id,
      appliedSwap: { id: first.id, actorUserId: w.admin.id, forced: false, at: expect.any(String) },
    });
    expect(await reassignEntries(w.bookingId)).toHaveLength(1);
    expect(await sql`select count(*)::int as n from app.jobs`).toEqual(jobs);
  });

  it("refuses with host_changed when another swap replaced the host after the request started", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    const competing = live();
    const err = await refusal(
      swapBookingHost(
        admin,
        { bookingId: w.bookingId, toUserId: w.mia.id },
        {
          liveBusy: async (...args) => {
            await swapBookingHost(admin, { bookingId: w.bookingId, toUserId: w.oz.id }, { liveBusy: live() });
            return competing(...args);
          },
        },
      ),
    );
    expect(err.code).toBe("host_changed");
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.oz.id}:primary`]);
  });

  it("refuses with host_changed when a swap that was already made is undone before the repeat's transaction", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id });
    // The repeat finds the swap already made, so it checks nothing in Outlook. Holding the
    // assignment lock stops it between that finding and its transaction.
    let repeat!: Promise<SwapError>;
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${`assign:${w.teamId}`}))`;
      repeat = refusal(swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id }, { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end)] }) }));
      await waitForLockWaiter();
      // Meanwhile another swap gives the booking back to Ann.
      await tx`delete from app.booking_hosts where booking_id = ${w.bookingId} and user_id = ${w.ann.id}`;
      await tx`
        insert into app.booking_hosts (booking_id, user_id, team_member_id, role, blocked_range, active)
        values (${w.bookingId}, ${w.ann.id}, ${w.memberIds[w.ann.id]}, 'primary', tstzrange(${w.start}, ${w.end}, '[)'), true)
      `;
      await tx`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${w.bookingId} and user_id = ${w.mia.id}`;
    });
    expect((await repeat).code).toBe("host_changed");
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.ann.id}:primary`]);
    expect(await reassignEntries(w.bookingId)).toHaveLength(1);
  });

  it("lets exactly one of two simultaneous swaps of one booking win", async () => {
    const w = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    const results = await Promise.allSettled([
      swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.ann.id }),
      swap(admin, { bookingId: w.bookingId, toUserId: w.oz.id, fromUserId: w.ann.id }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const failed = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(["host_changed", "host_not_on_booking"]).toContain((failed.reason as SwapError).code);
    expect(await reassignEntries(w.bookingId)).toHaveLength(1);
    expect(await activeHosts(sql, w.bookingId)).toHaveLength(1);
  });

  it("credits round robin only on a member's first assignment: A to B to A to B", async () => {
    const w: SwapWorld = await swapWorld(sql);
    const admin = await actorOf(sql, w.admin.id);
    const ann0 = await rrCount(w.memberIds[w.ann.id]);
    const mia0 = await rrCount(w.memberIds[w.mia.id]);
    await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id });
    await swap(admin, { bookingId: w.bookingId, toUserId: w.ann.id });
    expect(await activeHosts(sql, w.bookingId)).toEqual([`${w.ann.id}:primary`]);
    await swap(admin, { bookingId: w.bookingId, toUserId: w.mia.id });
    expect(await rrCount(w.memberIds[w.mia.id])).toBe(mia0 + 1);
    expect(await rrCount(w.memberIds[w.ann.id])).toBe(ann0);
    // A returning target gets a fresh row: one per user, the old one replaced.
    const all = await rows(w.bookingId);
    expect(all.filter((h) => h.user_id === w.mia.id)).toHaveLength(1);
    expect(all.filter((h) => h.user_id === w.ann.id)).toEqual([expect.objectContaining({ active: false, assignment: "swap" })]);
  });
});
