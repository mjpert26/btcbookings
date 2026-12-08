import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";

/**
 * Launch APIs schema, migrations 20261209120000 (Lead link), 20261209120100 (host swap) and
 * 20261209120200 (cancel after the start): columns, grants, row-level security, the swap
 * permission functions, the role-aware Outlook delete check, the cancel guard and the
 * admin-only booking_swap audit entries.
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
const future = (h = 48) => new Date(Date.now() + h * HOUR);
const past = (h: number) => new Date(Date.now() - h * HOUR);

async function teamWorld() {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const teamAdmin = await makeUser(sql);
  const host = await makeUser(sql);
  const member = await makeUser(sql);
  const outsider = await makeUser(sql);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  for (const u of [host, member]) {
    await sql`insert into app.team_members (team_id, user_id, email, status) values (${teamId}, ${u.id}, ${u.email}, 'active')`;
  }
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start: future(), end: future(48.5) });
  return { admin, manager, teamAdmin, host, member, outsider, teamId, eventTypeId, bookingId };
}

describe("Salesforce Lead link columns and user links", () => {
  it("lets app_user read the new booking columns and checks their values", async () => {
    const { host, bookingId } = await teamWorld();
    await sql`update app.bookings set sf_lead_id_requested = '00Q5e00000AbCdEEAV', sf_lead_matched_by = 'lead_id' where id = ${bookingId}`;
    const rows = await withUser(host.id, (tx) => tx`select sf_lead_id_requested, sf_lead_matched_by from app.bookings where id = ${bookingId}`);
    expect(rows).toEqual([{ sf_lead_id_requested: "00Q5e00000AbCdEEAV", sf_lead_matched_by: "lead_id" }]);
    await expect(sql`update app.bookings set sf_lead_id_requested = '00Q5e00000AbCdE' where id = ${bookingId}`).rejects.toThrow(/sf_lead_id_requested_check/);
    await expect(sql`update app.bookings set sf_lead_id_requested = '0015e00000AbCdEEAV' where id = ${bookingId}`).rejects.toThrow(/sf_lead_id_requested_check/);
    await expect(sql`update app.bookings set sf_lead_matched_by = 'phone' where id = ${bookingId}`).rejects.toThrow(/sf_lead_matched_by_check/);
  });

  it("keeps sync_owner_on_host_change off by default and admin-only", async () => {
    const { admin, host, eventTypeId } = await teamWorld();
    await sql`insert into app.event_type_sf_settings (event_type_id) values (${eventTypeId})`;
    const [row] = await sql`select sync_owner_on_host_change from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
    expect(row.sync_owner_on_host_change).toBe(false);
    expect(await withUser(host.id, (tx) => tx`select sync_owner_on_host_change from app.event_type_sf_settings`)).toHaveLength(0);
    const updated = await withUser(admin.id, (tx) => tx`update app.event_type_sf_settings set sync_owner_on_host_change = true returning event_type_id`);
    expect(updated).toHaveLength(1);
  });

  it("restricts Salesforce user links to admins", async () => {
    const { admin, manager, host } = await teamWorld();
    await withUser(admin.id, (tx) => tx`insert into app.salesforce_user_links (user_id, sf_user_id, set_by) values (${host.id}, '005Vy00000TpHNtIAN', ${admin.id})`);
    expect(await withUser(admin.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(1);
    expect(await withUser(manager.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(0);
    expect(await withUser(host.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(0);
    await expect(
      withUser(host.id, (tx) => tx`insert into app.salesforce_user_links (user_id, sf_user_id) values (${host.id}, '005Vy00000a8wLRIAY')`),
    ).rejects.toThrow(/row-level security/);
    await expect(sql`insert into app.salesforce_user_links (user_id, sf_user_id) values (${manager.id}, '005Vy00000a8wLR')`).rejects.toThrow(/sf_user_id_check/);
  });
});

describe("host swap permission", () => {
  async function role(actor: string, bookingId: string, to: string): Promise<string | null> {
    const [r] = await sql<{ role: string | null }[]>`select app.swap_host_role(${actor}, ${bookingId}, ${to}) as role`;
    return r.role;
  }

  it("answers admin, team_admin or null", async () => {
    const w = await teamWorld();
    expect(await role(w.admin.id, w.bookingId, w.outsider.id)).toBe("admin");
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBe("team_admin");
    // A team admin may only pick active members of the page's team.
    expect(await role(w.teamAdmin.id, w.bookingId, w.outsider.id)).toBeNull();
    await sql`update app.team_members set status = 'paused' where user_id = ${w.member.id}`;
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBeNull();
    // Managers, hosts and page members are not swap actors.
    expect(await role(w.manager.id, w.bookingId, w.member.id)).toBeNull();
    expect(await role(w.host.id, w.bookingId, w.member.id)).toBeNull();
  });

  it("refuses imported bookings, inactive targets and inactive actors", async () => {
    const w = await teamWorld();
    await sql`update app.users set is_active = false where id = ${w.outsider.id}`;
    expect(await role(w.admin.id, w.bookingId, w.outsider.id)).toBeNull();
    await sql`update app.users set is_active = false where id = ${w.teamAdmin.id}`;
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBeNull();
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await role(w.admin.id, w.bookingId, w.member.id)).toBeNull();
    expect(await role(w.admin.id, randomUUID(), w.member.id)).toBeNull();
  });

  it("is not executable by app_user; the session wrappers are", async () => {
    const w = await teamWorld();
    await expect(
      withUser(w.admin.id, (tx) => tx`select app.swap_host_role(${w.admin.id}, ${w.bookingId}, ${w.member.id})`),
    ).rejects.toThrow(/permission denied/);
    const asAdmin = await withUser(w.admin.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.member.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asAdmin).toEqual([{ ok: true, any: true }]);
    const asTeamAdmin = await withUser(w.teamAdmin.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.outsider.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asTeamAdmin).toEqual([{ ok: false, any: true }]);
    const asHost = await withUser(w.host.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.member.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asHost).toEqual([{ ok: false, any: false }]);
  });

  it("applies to the Spanish variant of a team page", async () => {
    const w = await teamWorld();
    const [variant] = await sql<{ id: string }[]>`
      insert into app.event_types (team_id, slug, name, language, parent_event_type_id, scheduling_mode)
      select team_id, slug, name || ' ES', 'es', id, scheduling_mode from app.event_types where id = ${w.eventTypeId}
      returning id
    `;
    const bookingId = await makeBooking(sql, { eventTypeId: variant.id, hosts: [{ userId: w.host.id }], start: future(72), end: future(72.5) });
    expect(await role(w.teamAdmin.id, bookingId, w.member.id)).toBe("team_admin");
  });
});

describe("booking_hosts assignment columns", () => {
  it("defaults assigned_at for new rows and checks assignment", async () => {
    const w = await teamWorld();
    const [row] = await sql<{ assigned_at: Date | null; assignment: string | null }[]>`
      select assigned_at, assignment from app.booking_hosts where booking_id = ${w.bookingId}
    `;
    expect(row.assignment).toBeNull();
    expect(Math.abs(row.assigned_at!.getTime() - Date.now())).toBeLessThan(60_000);
    await sql`update app.booking_hosts set assignment = 'swap_forced' where booking_id = ${w.bookingId}`;
    await expect(sql`update app.booking_hosts set assignment = 'manual' where booking_id = ${w.bookingId}`).rejects.toThrow(/booking_hosts_assignment_check/);
    const visible = await withUser(w.host.id, (tx) => tx`select assigned_at, assignment from app.booking_hosts where booking_id = ${w.bookingId}`);
    expect(visible).toHaveLength(1);
  });
});

describe("role-aware Outlook delete check", () => {
  it("skips a primary's delete only when they are again an active primary", async () => {
    const owner = await makeUser(sql);
    const other = await makeUser(sql);
    const et = await makeIndividualEventType(sql, owner.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: other.id }, { userId: owner.id, role: "collective" }], start: future(), end: future(48.5) });
    const check = async (role: string | null) => {
      const [r] = await sql<{ two: boolean; three: boolean }[]>`
        select app.outlook_delete_superseded(${bookingId}, ${owner.id}) as two,
               app.outlook_delete_superseded(${bookingId}, ${owner.id}, ${role}) as three
      `;
      return r;
    };
    // The former primary is back as a collective co-host: the old organizer event must go.
    expect(await check("primary")).toEqual({ two: true, three: false });
    expect(await check(null)).toEqual({ two: true, three: true });
    await sql`update app.booking_hosts set role = 'primary' where booking_id = ${bookingId} and user_id = ${owner.id}`;
    expect(await check("primary")).toEqual({ two: true, three: true });
  });

  it("lets an admin retry a dead primary delete for a host who is now a co-host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const owner = await makeUser(sql);
    const et = await makeIndividualEventType(sql, owner.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: owner.id, role: "collective" }], start: future(), end: future(48.5) });
    const [job] = await sql<{ id: string }[]>`
      insert into app.jobs (kind, payload, booking_id, status, attempts, max_attempts)
      values ('graph_event_delete', ${sql.json({ bookingId, userId: owner.id, graphEventId: "evt-1", role: "primary" })}, ${bookingId}, 'dead', 14, 14)
      returning id
    `;
    // The booking page lists the dead primary delete: the old organizer event is still in Outlook.
    const failures = () => withUser(admin.id, (tx) => tx<{ id: string }[]>`select id from app.booking_outlook_delete_failures(${bookingId})`);
    expect(await failures()).toEqual([{ id: job.id }]);
    const [r] = await withUser(admin.id, (tx) => tx<{ status: string }[]>`select status::text as status from app.retry_dead_job(${job.id}, 5)`);
    expect(r.status).toBe("pending");
    expect(await failures()).toHaveLength(0);
  });

  it("hides a dead delete without a role for a host who is still active", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const owner = await makeUser(sql);
    const et = await makeIndividualEventType(sql, owner.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: owner.id, role: "collective" }], start: future(), end: future(48.5) });
    await sql`
      insert into app.jobs (kind, payload, booking_id, status, attempts, max_attempts)
      values ('graph_event_delete', ${sql.json({ bookingId, userId: owner.id, graphEventId: "evt-1" })}, ${bookingId}, 'dead', 14, 14)
    `;
    expect(await withUser(admin.id, (tx) => tx`select id from app.booking_outlook_delete_failures(${bookingId})`)).toHaveLength(0);
  });
});

describe("cancel after the start", () => {
  async function startedBooking() {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: past(1), end: past(0.5) });
    return { admin, host, bookingId };
  }
  const cancel = (bookingId: string, reason: string | null) => (tx: Parameters<Parameters<typeof withUser>[1]>[0]) =>
    tx`update app.bookings set status = 'cancelled', cancelled_by = 'host', cancelled_at = now(), cancel_reason = ${reason} where id = ${bookingId} returning id`;

  it("refuses hosts after the start, even with a reason", async () => {
    const { host, bookingId } = await startedBooking();
    await expect(withUser(host.id, cancel(bookingId, "Merchant asked"))).rejects.toMatchObject({ code: "42501" });
  });

  it("needs a reason of at least 3 characters from admins", async () => {
    const { admin, bookingId } = await startedBooking();
    await expect(withUser(admin.id, cancel(bookingId, " ok "))).rejects.toMatchObject({ code: "23514" });
    await expect(withUser(admin.id, cancel(bookingId, null))).rejects.toMatchObject({ code: "23514" });
    expect(await withUser(admin.id, cancel(bookingId, "Merchant called to cancel"))).toHaveLength(1);
  });

  it("leaves cancellations before the start and the service connection alone", async () => {
    const { host, bookingId } = await startedBooking();
    const et = (await sql<{ event_type_id: string }[]>`select event_type_id from app.bookings where id = ${bookingId}`)[0].event_type_id;
    const upcoming = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: future(), end: future(48.5) });
    expect(await withUser(host.id, cancel(upcoming, null))).toHaveLength(1);
    await sql`update app.bookings set status = 'cancelled', cancelled_by = 'system', cancelled_at = now() where id = ${bookingId}`;
    const [b] = await sql`select status::text as status from app.bookings where id = ${bookingId}`;
    expect(b.status).toBe("cancelled");
  });
});

describe("audit entries of booking swaps", () => {
  it("are readable by admins only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    await sql`insert into app.audit_log (actor_user_id, action, entity_type, entity_id, after, via)
              values (${admin.id}, 'booking_swap.detail', 'booking_swap', ${randomUUID()}, '{"reason":"Merchant asked"}', 'web'),
                     (${admin.id}, 'rep_no_show.recorded', 'rep_no_show', ${randomUUID()}, '{}', 'system')`;
    const actions = async (userId: string) =>
      (await withUser(userId, (tx) => tx<{ action: string }[]>`select action from app.audit_log order by action`)).map((r) => r.action);
    expect(await actions(admin.id)).toEqual(["booking_swap.detail", "rep_no_show.recorded"]);
    expect(await actions(manager.id)).toEqual(["rep_no_show.recorded"]);
  });
});
