import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { setSetting } from "../helpers/swap-messages-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import { SwapError } from "@/server/booking/swap";
import { changeHostNotes, loadChangeHostOptions } from "@/server/booking/swap-dialog";

/**
 * Data of the Change host dialog (spec 2.7, 3.7, amendment 5): who sees the button, the hosts
 * to replace, the candidates per role, and the notes. Permission is checked under the user's
 * row-level security; the Salesforce owner plan is read on the service connection.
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

async function session(id: string, impersonatorId?: string): Promise<SessionUser> {
  const u = (await loadActiveUser(sql, id))!;
  return impersonatorId ? { ...u, impersonator: { id: impersonatorId, name: "Ada Admin", expiresAt: new Date(Date.now() + HOUR) } } : u;
}

async function member(teamId: string, u: { id: string; email: string }, status = "active") {
  await sql`
    insert into app.team_members (team_id, user_id, email, status, source, weight, priority_tier, sf_user_id)
    values (${teamId}, ${u.id}, ${u.email}, ${status}, 'manual', 7, 3, '005000000000009AAA')
  `;
}

async function world(opts: { startInMs?: number; mode?: "round_robin" | "collective" } = {}) {
  const admin = await makeUser(sql, { name: "Ada Admin", role: "admin" });
  const manager = await makeUser(sql, { name: "Mara Manager", role: "manager" });
  const teamAdmin = await makeUser(sql, { name: "Tia TeamAdmin" });
  const otherTeamAdmin = await makeUser(sql, { name: "Otto OtherAdmin" });
  const ann = await makeUser(sql, { name: "Ann Host" });
  const bob = await makeUser(sql, { name: "Bob Member" });
  const cy = await makeUser(sql, { name: "Cy Outsider" });
  const dee = await makeUser(sql, { name: "Dee Paused" });
  const ivan = await makeUser(sql, { name: "Ivan Inactive" });
  await sql`update app.users set is_active = false where id = ${ivan.id}`;
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { name: "Funding consultation", mode: opts.mode ?? "round_robin" });
  const other = await makeTeamEventType(sql, { name: "Other team page" });
  for (const u of [teamAdmin, ann, bob, ivan]) await member(teamId, u);
  await member(teamId, dee, "paused");
  await member(other.teamId, otherTeamAdmin);
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id}), (${other.teamId}, ${otherTeamAdmin.id})`;
  const start = new Date(Date.now() + (opts.startInMs ?? 3 * 24 * HOUR));
  const bookingId = await makeBooking(sql, { eventTypeId, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: ann.id }] });
  return { admin, manager, teamAdmin, otherTeamAdmin, ann, bob, cy, dee, ivan, eventTypeId, teamId, bookingId, start };
}

describe("loadChangeHostOptions", () => {
  it("gives an admin the host to replace and every active user, the page's team first", async () => {
    const w = await world();
    const opts = await loadChangeHostOptions(await session(w.admin.id), w.bookingId);
    expect(opts?.blocked).toBeNull();
    expect(opts?.hosts).toEqual([{ userId: w.ann.id, name: "Ann Host", role: "primary" }]);
    expect(opts?.candidates.map((c) => [c.name, c.teamMember])).toEqual([
      ["Bob Member", true],
      ["Tia TeamAdmin", true],
      ["Ada Admin", false],
      ["Cy Outsider", false],
      ["Dee Paused", false],
      ["Mara Manager", false],
      ["Otto OtherAdmin", false],
    ]);
  });

  it("gives a team admin only the active members of the page's team, themselves included", async () => {
    const w = await world();
    const opts = await loadChangeHostOptions(await session(w.teamAdmin.id), w.bookingId);
    expect(opts?.candidates.map((c) => c.name)).toEqual(["Bob Member", "Tia TeamAdmin"]);
  });

  it("is null for people who cannot change the host", async () => {
    const w = await world();
    for (const who of [w.otherTeamAdmin, w.ann, w.manager, w.bob]) {
      expect(await loadChangeHostOptions(await session(who.id), w.bookingId), who.id).toBeNull();
    }
  });

  it("is null for the owner of an individual page who is not an admin", async () => {
    const w = await world();
    const eventTypeId = await makeIndividualEventType(sql, w.cy.id);
    const start = new Date(Date.now() + 2 * 24 * HOUR);
    const bookingId = await makeBooking(sql, { eventTypeId, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: w.cy.id }] });
    expect(await loadChangeHostOptions(await session(w.cy.id), bookingId)).toBeNull();
    expect((await loadChangeHostOptions(await session(w.admin.id), bookingId))?.candidates.length).toBeGreaterThan(0);
  });

  it("is null for a booking that is cancelled, rescheduled, started or imported", async () => {
    const w = await world();
    const admin = await session(w.admin.id);
    await sql`update app.bookings set status = 'cancelled' where id = ${w.bookingId}`;
    expect(await loadChangeHostOptions(admin, w.bookingId)).toBeNull();
    await sql`update app.bookings set status = 'rescheduled' where id = ${w.bookingId}`;
    expect(await loadChangeHostOptions(admin, w.bookingId)).toBeNull();
    await sql`update app.bookings set status = 'flagged' where id = ${w.bookingId}`;
    expect(await loadChangeHostOptions(admin, w.bookingId)).not.toBeNull();
    expect(await loadChangeHostOptions(admin, w.bookingId, new Date(w.start.getTime() + 60_000))).toBeNull();
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await loadChangeHostOptions(admin, w.bookingId)).toBeNull();
  });

  it("blocks an admin signed in as a team admin, and shows nothing when signed in as an agent", async () => {
    const w = await world();
    const asTeamAdmin = await loadChangeHostOptions(await session(w.teamAdmin.id, w.admin.id), w.bookingId);
    expect(asTeamAdmin).toEqual({ blocked: "impersonating", hosts: [], candidates: [] });
    expect(await loadChangeHostOptions(await session(w.bob.id, w.admin.id), w.bookingId)).toBeNull();
  });

  it("lists every active host of a collective booking, primary first", async () => {
    const w = await world({ mode: "collective" });
    const start = new Date(Date.now() + 4 * 24 * HOUR);
    const bookingId = await makeBooking(sql, {
      eventTypeId: w.eventTypeId,
      start,
      end: new Date(start.getTime() + 1800_000),
      hosts: [{ userId: w.bob.id, role: "collective" }, { userId: w.ann.id }],
    });
    const opts = await loadChangeHostOptions(await session(w.teamAdmin.id), bookingId);
    expect(opts?.hosts.map((h) => [h.name, h.role])).toEqual([
      ["Ann Host", "primary"],
      ["Bob Member", "collective"],
    ]);
    expect(opts?.candidates.map((c) => c.name)).toEqual(["Tia TeamAdmin"]);
  });

  it("carries no emails, Salesforce Ids, weights or tiers", async () => {
    const w = await world();
    for (const who of [w.admin, w.teamAdmin]) {
      const json = JSON.stringify(await loadChangeHostOptions(await session(who.id), w.bookingId));
      expect(json).not.toContain("@");
      expect(json).not.toContain("005000000000009AAA");
      expect(json).not.toMatch(/weight|tier|sf_|email/i);
    }
  });
});

describe("changeHostNotes", () => {
  async function ownerSyncOn(eventTypeId: string) {
    await setSetting(sql, "SF_LEAD_OWNER_SYNC", "on");
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, sync_owner_on_host_change)
      values (${eventTypeId}, true, 'assigned_host', true)
    `;
  }

  it("says the Salesforce owner changes only when the swap would enqueue an owner sync", async () => {
    const w = await world();
    const req = { bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id };
    expect((await changeHostNotes(await session(w.admin.id), req)).salesforceOwnerChange).toBe(false);

    await ownerSyncOn(w.eventTypeId);
    expect(await changeHostNotes(await session(w.admin.id), req)).toEqual({
      newHostName: "Bob Member",
      salesforceOwnerChange: true,
      repNoShowExempt: null,
      shortNotice: false,
    });
    // A team admin gets the same answer: the plan is read on the service connection.
    expect((await changeHostNotes(await session(w.teamAdmin.id), req)).salesforceOwnerChange).toBe(true);

    await sql`update app.event_type_sf_settings set sync_owner_on_host_change = false where event_type_id = ${w.eventTypeId}`;
    expect((await changeHostNotes(await session(w.admin.id), req)).salesforceOwnerChange).toBe(false);
    await sql`update app.event_type_sf_settings set sync_owner_on_host_change = true, owner_mode = 'assignment_rules' where event_type_id = ${w.eventTypeId}`;
    expect((await changeHostNotes(await session(w.admin.id), req)).salesforceOwnerChange).toBe(false);
    await sql`update app.event_type_sf_settings set owner_mode = 'assigned_host' where event_type_id = ${w.eventTypeId}`;
    await setSetting(sql, "SF_LEAD_OWNER_SYNC", "off");
    expect((await changeHostNotes(await session(w.admin.id), req)).salesforceOwnerChange).toBe(false);
  });

  it("says nothing about Salesforce when a collective co-host changes", async () => {
    const w = await world({ mode: "collective" });
    await ownerSyncOn(w.eventTypeId);
    const start = new Date(Date.now() + 4 * 24 * HOUR);
    const bookingId = await makeBooking(sql, {
      eventTypeId: w.eventTypeId,
      start,
      end: new Date(start.getTime() + 1800_000),
      hosts: [{ userId: w.ann.id }, { userId: w.bob.id, role: "collective" }],
    });
    const notes = await changeHostNotes(await session(w.admin.id), { bookingId, fromUserId: w.bob.id, toUserId: w.cy.id });
    expect(notes.salesforceOwnerChange).toBe(false);
  });

  it("notes the rep no-show exemption less than 2 hours before the start, and short notice under 15 minutes", async () => {
    const soon = await world({ startInMs: 90 * 60_000 });
    const n1 = await changeHostNotes(await session(soon.admin.id), { bookingId: soon.bookingId, fromUserId: soon.ann.id, toUserId: soon.bob.id });
    expect(n1).toMatchObject({ repNoShowExempt: "late", shortNotice: false });
    await truncateAll(sql);
    const now = await world({ startInMs: 10 * 60_000 });
    const n2 = await changeHostNotes(await session(now.admin.id), { bookingId: now.bookingId, fromUserId: now.ann.id, toUserId: now.bob.id });
    expect(n2).toMatchObject({ repNoShowExempt: "late", shortNotice: true });
  });

  it("refuses people who may not give the booking to that person", async () => {
    const w = await world();
    const req = { bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id };
    for (const who of [w.ann, w.manager, w.otherTeamAdmin]) {
      await expect(changeHostNotes(await session(who.id), req)).rejects.toSatisfy((e) => e instanceof SwapError && e.code === "forbidden");
    }
    // A team admin cannot give it to someone outside the team.
    await expect(changeHostNotes(await session(w.teamAdmin.id), { ...req, toUserId: w.cy.id })).rejects.toSatisfy(
      (e) => e instanceof SwapError && e.code === "forbidden",
    );
  });
});
