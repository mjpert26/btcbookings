import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import {
  changeOwnerAnswer,
  fakeN8n,
  jobState,
  ownerSyncBooking,
  ownerSyncJob,
  ownerSyncSwitch,
  runJob,
  sfSettings,
} from "../helpers/owner-sync-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { createOwnerSyncHandlers } from "@/server/salesforce/owner-sync";
import { OwnerResyncError, ownerSyncOverview, resyncSalesforceOwner } from "@/server/salesforce/owner-resync";

/** "Re-sync Salesforce owner" on the booking's Salesforce card (spec 3.6). Admins only. */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
  await ownerSyncSwitch(sql, "on");
});

async function ownerJobs(bookingId: string) {
  return sql<{ id: string; idempotency_key: string; payload: Record<string, unknown>; max_attempts: number }[]>`
    select id, idempotency_key, payload, max_attempts from app.jobs where kind = 'sf_lead_owner_sync' and booking_id = ${bookingId} order by created_at, id
  `;
}

/** The booking's last owner sync ended skipped: owner_changed_elsewhere. */
async function changedElsewhere(bookingId: string): Promise<string> {
  const jobId = await ownerSyncJob(sql, bookingId);
  const n8n = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "skipped", reason: "owner_changed_elsewhere", ownerId: "005Vy00000TpHNuIAN" }) }));
  await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), jobId);
  return jobId;
}

async function refusal(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OwnerResyncError);
  return (err as OwnerResyncError).code;
}

describe("resyncSalesforceOwner", () => {
  it("queues a re-sync for an admin with the booking audit entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const out = await resyncSalesforceOwner(admin, { bookingId: f.bookingId });
    expect(out.override).toBe(false);

    const jobs = await ownerJobs(f.bookingId);
    expect(jobs).toEqual([
      {
        id: out.jobId,
        idempotency_key: `${f.bookingId}:sf_owner:resync:${out.requestId}`,
        payload: { bookingId: f.bookingId, trigger: "resync", requestId: out.requestId, overrideOwnerGuard: false },
        max_attempts: 8,
      },
    ]);
    const audit = await sql<{ actor_user_id: string; entity_type: string; after: Record<string, unknown>; via: string }[]>`
      select actor_user_id, entity_type, after, via from app.audit_log where action = 'booking.salesforce_owner_resync' and entity_id = ${f.bookingId}
    `;
    expect(audit).toEqual([{ actor_user_id: admin.id, entity_type: "booking", after: { override: false, jobId: out.jobId }, via: "web" }]);
    expect(await sql`select 1 from app.audit_log where action = 'booking_swap.owner_override'`).toHaveLength(0);
  });

  it("is refused for team admins, hosts, managers, agents and an admin signed in as an agent", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const teamAdmin = await makeUser(sql);
    const f = await ownerSyncBooking(sql, { team: true });
    const [et] = await sql<{ team_id: string }[]>`select team_id from app.event_types where id = ${f.eventTypeId}`;
    await sql`insert into app.team_admins (team_id, user_id) values (${et.team_id}, ${teamAdmin.id})`;

    for (const actor of [teamAdmin, f.host, manager, agent, { id: agent.id, impersonator: { id: admin.id } }]) {
      expect(await refusal(resyncSalesforceOwner(actor, { bookingId: f.bookingId }))).toBe("forbidden");
      expect(await ownerSyncOverview(actor, f.bookingId)).toBeNull();
    }
    expect(await ownerJobs(f.bookingId)).toEqual([]);
  });

  it("records the admin who is signed in as another admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    await resyncSalesforceOwner({ id: other.id, impersonator: { id: admin.id } }, { bookingId: f.bookingId });
    const [entry] = await sql<{ actor_user_id: string; impersonator_user_id: string }[]>`
      select actor_user_id, impersonator_user_id from app.audit_log where action = 'booking.salesforce_owner_resync'
    `;
    expect(entry).toEqual({ actor_user_id: other.id, impersonator_user_id: admin.id });
  });

  it("is refused while the booking, the page or the switch does not allow an owner sync", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const cancelled = await ownerSyncBooking(sql, { status: "cancelled" });
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: cancelled.bookingId }))).toBe("not_live");
    const moved = await ownerSyncBooking(sql);
    await sql`update app.bookings set status = 'rescheduled' where id = ${moved.bookingId}`;
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: moved.bookingId }))).toBe("not_live");
    const imported = await ownerSyncBooking(sql);
    await sql`update app.bookings set import_source = 'calendly' where id = ${imported.bookingId}`;
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: imported.bookingId }))).toBe("imported");

    const fixed = await ownerSyncBooking(sql, { settings: { ownerMode: "fixed" } });
    const err = await resyncSalesforceOwner(admin, { bookingId: fixed.bookingId }).catch((e: OwnerResyncError) => e);
    expect(err).toMatchObject({ code: "not_applicable", reason: "owner_mode", message: "The page's Lead owner is not the assigned host." });
    const off = await ownerSyncBooking(sql, { settings: { sync: false } });
    expect(await resyncSalesforceOwner(admin, { bookingId: off.bookingId }).catch((e: OwnerResyncError) => e)).toMatchObject({
      code: "not_applicable",
      reason: "page_setting_off",
    });
    const none = await ownerSyncBooking(sql, { settings: null });
    expect(await resyncSalesforceOwner(admin, { bookingId: none.bookingId }).catch((e: OwnerResyncError) => e)).toMatchObject({ reason: "page_setting_off" });

    const live = await ownerSyncBooking(sql);
    await ownerSyncSwitch(sql, "off");
    expect(await resyncSalesforceOwner(admin, { bookingId: live.bookingId }).catch((e: OwnerResyncError) => e)).toMatchObject({
      code: "not_applicable",
      reason: "disabled",
    });
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: "6f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10" }))).toBe("not_found");
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: "nope" }))).toBe("not_found");
    expect(await sql`select 1 from app.jobs where kind = 'sf_lead_owner_sync'`).toHaveLength(0);
    expect(await sql`select 1 from app.audit_log where action = 'booking.salesforce_owner_resync'`).toHaveLength(0);
  });

  it("offers the override only after owner_changed_elsewhere, with a reason", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    expect(await refusal(resyncSalesforceOwner(admin, { bookingId: f.bookingId, override: true, reason: "Rep moved teams" }))).toBe("override_not_allowed");
    expect((await ownerSyncOverview(admin, f.bookingId))?.canOverride).toBe(false);

    await changedElsewhere(f.bookingId);
    const overview = await ownerSyncOverview(admin, f.bookingId);
    expect(overview).toMatchObject({ canOverride: true, resync: { allowed: true }, last: { status: "skipped", reason: "owner_changed_elsewhere" } });
    for (const reason of [undefined, "", "  x ", "y".repeat(501)]) {
      expect(await refusal(resyncSalesforceOwner(admin, { bookingId: f.bookingId, override: true, reason }))).toBe("reason_required");
    }
    expect(await ownerJobs(f.bookingId)).toHaveLength(1);

    const out = await resyncSalesforceOwner(admin, { bookingId: f.bookingId, override: true, reason: "  Rep moved teams  " });
    expect(out.override).toBe(true);
    const job = (await ownerJobs(f.bookingId)).find((j) => j.id === out.jobId)!;
    expect(job.payload).toEqual({ bookingId: f.bookingId, trigger: "resync", requestId: out.requestId, overrideOwnerGuard: true });
    const entries = await sql<{ action: string; entity_type: string; entity_id: string; after: Record<string, unknown> }[]>`
      select action, entity_type, entity_id, after from app.audit_log
      where action in ('booking.salesforce_owner_resync', 'booking_swap.owner_override') order by action
    `;
    expect(entries).toEqual([
      { action: "booking.salesforce_owner_resync", entity_type: "booking", entity_id: f.bookingId, after: { override: true, jobId: out.jobId } },
      { action: "booking_swap.owner_override", entity_type: "booking_swap", entity_id: out.requestId, after: { bookingId: f.bookingId, jobId: out.jobId, reason: "Rep moved teams" } },
    ]);
  });

  it("keeps the override reason from managers, team admins and hosts", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const f = await ownerSyncBooking(sql);
    await changedElsewhere(f.bookingId);
    await resyncSalesforceOwner(admin, { bookingId: f.bookingId, override: true, reason: "Rep moved teams" });
    const read = (id: string) => withUser(id, (tx) => tx`select after from app.audit_log where action = 'booking_swap.owner_override'`);
    expect(await read(admin.id)).toHaveLength(1);
    expect(await read(manager.id)).toHaveLength(0);
    expect(await read(f.host.id)).toHaveLength(0);
  });

  it("runs through the owner sync handler and sends the override to n8n", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    await changedElsewhere(f.bookingId);
    const out = await resyncSalesforceOwner(admin, { bookingId: f.bookingId, override: true, reason: "Rep moved teams" });
    const n8n = fakeN8n(() => ({ body: changeOwnerAnswer() }));
    expect(await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), out.jobId)).toBe("succeeded");
    expect(n8n.calls[0].body).toMatchObject({ overrideOwnerGuard: true, idempotencyKey: `${f.bookingId}:sf_owner:${out.requestId}` });
    expect((await jobState(sql, out.jobId)).result).toMatchObject({ trigger: "resync", status: "updated", overrideOwnerGuard: true });
    // The override is used once: the outcome is no longer owner_changed_elsewhere.
    expect((await ownerSyncOverview(admin, f.bookingId))?.canOverride).toBe(false);
  });
});

describe("ownerSyncOverview", () => {
  it("describes the last outcome, a waiting job, and why a re-sync is not offered", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    expect(await ownerSyncOverview(admin, f.bookingId)).toEqual({ last: null, open: null, resync: { allowed: true }, canOverride: false });

    const waiting = await ownerSyncJob(sql, f.bookingId);
    expect((await ownerSyncOverview(admin, f.bookingId))?.open).toMatchObject({ jobId: waiting, status: "pending" });

    await sql`update app.jobs set status = 'dead', last_error = 'n8n change_owner failed: invalid leadId' where id = ${waiting}`;
    expect(await ownerSyncOverview(admin, f.bookingId)).toMatchObject({
      last: { jobId: waiting, jobStatus: "dead", status: null, lastError: "n8n change_owner failed: invalid leadId" },
      open: null,
    });

    await sfSettings(sql, f.eventTypeId, { sync: false });
    expect((await ownerSyncOverview(admin, f.bookingId))?.resync).toEqual({
      allowed: false,
      reason: "page_setting_off",
      message: "The page does not change the Lead owner when the host changes.",
    });
  });
});
