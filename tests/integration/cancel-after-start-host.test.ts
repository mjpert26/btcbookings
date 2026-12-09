import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { cancelBookingAsHost } from "@/server/booking/host-actions";

/**
 * Cancellation after the start (spec 6.8, A21): cancelBookingAsHost refuses everyone but admins
 * once a booking has started, and admins need a reason of at least 3 characters. The database
 * trigger (migration 20261209120200) is the backstop; these tests cover the TypeScript path.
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

const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR);

/** A team page booking with a page-team admin, and a booking of an individual page whose owner is not its host. */
async function world(opts: { startH: number; endH: number }) {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const host = await makeUser(sql);
  const ownHost = await makeUser(sql);
  const teamAdmin = await makeUser(sql);
  const owner = await makeUser(sql);
  const agent = await makeUser(sql);
  const { eventTypeId: teamPage, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const ownPage = await makeIndividualEventType(sql, owner.id);
  const teamBooking = await makeBooking(sql, { eventTypeId: teamPage, hosts: [{ userId: host.id, graphEventId: "AAMk-team" }], start: at(opts.startH), end: at(opts.endH) });
  const ownerBooking = await makeBooking(sql, { eventTypeId: ownPage, hosts: [{ userId: ownHost.id, graphEventId: "AAMk-own" }], start: at(opts.startH), end: at(opts.endH) });
  return { admin, manager, host, ownHost, teamAdmin, owner, agent, teamBooking, ownerBooking };
}

async function state(bookingId: string) {
  const [b] = await sql<{ status: string; cancel_reason: string | null }[]>`select status::text as status, cancel_reason from app.bookings where id = ${bookingId}`;
  const jobs = await sql<{ kind: string }[]>`select kind from app.jobs where booking_id = ${bookingId} order by kind`;
  const audit = await sql<{ action: string; actor_user_id: string | null; after: Record<string, unknown> | null }[]>`
    select action, actor_user_id, after from app.audit_log where entity_id = ${bookingId} order by created_at
  `;
  const [{ active }] = await sql<{ active: number }[]>`select count(*) filter (where active)::int as active from app.booking_hosts where booking_id = ${bookingId}`;
  return { status: b.status, reason: b.cancel_reason, jobs: jobs.map((j) => j.kind), audit, activeHosts: active };
}

describe("cancelBookingAsHost after the start", () => {
  it("refuses the host, the page owner and the team admin during and after the meeting", async () => {
    for (const times of [
      { startH: -0.25, endH: 0.25 },
      { startH: -2, endH: -1.5 },
    ]) {
      await truncateAll(sql);
      const w = await world(times);
      const attempts: [string, string][] = [
        [w.host.id, w.teamBooking],
        [w.ownHost.id, w.ownerBooking],
        [w.owner.id, w.ownerBooking],
        [w.teamAdmin.id, w.teamBooking],
      ];
      for (const [userId, bookingId] of attempts) {
        expect(await cancelBookingAsHost(userId, bookingId, "Merchant asked to cancel"), `${userId} ${JSON.stringify(times)}`).toEqual({ ok: false, reason: "started" });
      }
      for (const bookingId of [w.teamBooking, w.ownerBooking]) {
        expect(await state(bookingId)).toEqual({ status: "confirmed", reason: null, jobs: [], audit: [], activeHosts: 1 });
      }
    }
  });

  it("refuses a manager, who can read but not cancel, and hides the booking from an unrelated agent", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    expect(await cancelBookingAsHost(w.manager.id, w.teamBooking, "Merchant asked to cancel")).toEqual({ ok: false, reason: "started" });
    expect(await cancelBookingAsHost(w.agent.id, w.teamBooking, "Merchant asked to cancel")).toEqual({ ok: false, reason: "not_found" });
    expect((await state(w.teamBooking)).status).toBe("confirmed");
  });

  it("treats an admin signed in as the host as the host", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    const asHost = { id: w.host.id, impersonator: { id: w.admin.id } };
    expect(await cancelBookingAsHost(asHost, w.teamBooking, "Merchant asked to cancel")).toEqual({ ok: false, reason: "started" });
    expect((await state(w.teamBooking)).status).toBe("confirmed");
  });

  it("needs a reason of at least 3 characters from an admin", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    for (const reason of [null, "", "  ", "ok", " ok "]) {
      expect(await cancelBookingAsHost(w.admin.id, w.teamBooking, reason), String(reason)).toEqual({ ok: false, reason: "reason_required" });
    }
    expect(await state(w.teamBooking)).toEqual({ status: "confirmed", reason: null, jobs: [], audit: [], activeHosts: 1 });
  });

  it("lets an admin cancel with a reason and records afterStart on the audit entry", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    expect(await cancelBookingAsHost(w.admin.id, w.teamBooking, "Merchant called to cancel")).toEqual({ ok: true, alreadyCancelled: false });
    const s = await state(w.teamBooking);
    expect(s).toMatchObject({ status: "cancelled", reason: "Merchant called to cancel", jobs: ["email_send", "graph_event_delete"], activeHosts: 0 });
    expect(s.audit).toEqual([
      {
        action: "booking.cancel",
        actor_user_id: w.admin.id,
        after: { status: "cancelled", cancelledBy: "host", reason: "Merchant called to cancel", afterStart: true },
      },
    ]);
  });

  it("cancels before the start as before, for hosts and without a reason or afterStart", async () => {
    const w = await world({ startH: 24, endH: 24.5 });
    expect(await cancelBookingAsHost(w.host.id, w.teamBooking, null)).toEqual({ ok: true, alreadyCancelled: false });
    expect(await cancelBookingAsHost(w.owner.id, w.ownerBooking, "Owner cancels")).toEqual({ ok: true, alreadyCancelled: false });
    const team = await state(w.teamBooking);
    expect(team.status).toBe("cancelled");
    expect(team.audit[0].after).toEqual({ status: "cancelled", cancelledBy: "host", reason: null });
    expect((await state(w.ownerBooking)).audit[0].after).not.toHaveProperty("afterStart");
  });
});

describe("reason length is counted in code points, like the database trigger", () => {
  it("refuses two emoji (4 UTF-16 units, 2 code points) as too short", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    expect(await cancelBookingAsHost(w.admin.id, w.teamBooking, "😀😀")).toEqual({ ok: false, reason: "reason_required" });
    expect((await state(w.teamBooking)).status).toBe("confirmed");
  });

  it("accepts three emoji", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    expect(await cancelBookingAsHost(w.admin.id, w.teamBooking, "😀😀😀")).toEqual({ ok: true, alreadyCancelled: false });
  });

  it("maps a check violation (23514) from the trigger to reason_required", async () => {
    const w = await world({ startH: -1, endH: -0.5 });
    const [{ def }] = await sql<{ def: string }[]>`select pg_get_functiondef('app.guard_cancel_after_start()'::regprocedure) as def`;
    // Make the trigger stricter than the application so only the database refuses.
    await sql.unsafe(def.replace("< 3 then", "< 30 then"));
    try {
      expect(await cancelBookingAsHost(w.admin.id, w.teamBooking, "Merchant asked to cancel")).toEqual({ ok: false, reason: "reason_required" });
      expect((await state(w.teamBooking)).status).toBe("confirmed");
    } finally {
      await sql.unsafe(def);
    }
  });
});
