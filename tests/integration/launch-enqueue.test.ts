import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { serviceTx, withUser, type Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { enqueueOwnerSync, enqueueOwnerSyncForSwap, ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";
import {
  enqueueRepNoShowCheck,
  enqueueRepNoShowFollowup,
  enqueueRepNoShowTask,
  REP_NO_SHOW_CHECK_MAX_ATTEMPTS,
} from "@/server/no-shows/job-enqueue";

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
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
});

async function page(settings: { owner_mode?: string; sync?: boolean } | null) {
  const host = await makeUser(sql);
  const eventTypeId = await makeIndividualEventType(sql, host.id);
  if (settings) {
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, owner_fixed_id, sync_owner_on_host_change)
      values (${eventTypeId}, true, ${settings.owner_mode ?? "assigned_host"},
              ${settings.owner_mode === "fixed" ? "005Vy00000TpHNtIAN" : null}, ${settings.sync ?? false})
    `;
  }
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start: new Date(Date.now() + 86_400_000), end: new Date(Date.now() + 88_200_000) });
  return { eventTypeId, bookingId };
}

async function ownerSyncOn() {
  await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'on')`;
}

describe("ownerSyncPlan", () => {
  const plan = (eventTypeId: string, over: Partial<{ primaryChanged: boolean; imported: boolean }> = {}) =>
    serviceTx((tx) => ownerSyncPlan(tx, { eventTypeId, primaryChanged: over.primaryChanged ?? true, imported: over.imported ?? false }));

  it("reports each reason in order", async () => {
    const on = await page({ sync: true });
    expect(await plan(on.eventTypeId, { primaryChanged: false })).toEqual({ status: "not_applicable", reason: "not_primary" });
    expect(await plan(on.eventTypeId, { imported: true })).toEqual({ status: "not_applicable", reason: "imported" });
    expect(await plan(on.eventTypeId)).toEqual({ status: "not_applicable", reason: "disabled" });
    await ownerSyncOn();
    expect(await plan(on.eventTypeId)).toEqual({ status: "queued", reason: null });
    expect(await plan((await page(null)).eventTypeId)).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await plan((await page({ sync: false })).eventTypeId)).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await plan((await page({ owner_mode: "fixed", sync: true })).eventTypeId)).toEqual({ status: "not_applicable", reason: "owner_mode" });
  });

  it("needs the service connection or an admin's transaction", async () => {
    await ownerSyncOn();
    const admin = await makeUser(sql, { role: "admin" });
    const teamAdmin = await makeUser(sql);
    const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
    await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, sync_owner_on_host_change)
      values (${eventTypeId}, true, 'assigned_host', true)
    `;
    const input = { eventTypeId, primaryChanged: true, imported: false };
    expect(await withUser(admin.id, (tx) => ownerSyncPlan(tx, input))).toEqual({ status: "queued", reason: null });
    // The switch and the page settings are admin-only under row-level security: a team admin's
    // transaction would read neither, so the plan refuses instead of answering page_setting_off.
    await expect(withUser(teamAdmin.id, (tx) => ownerSyncPlan(tx, input))).rejects.toThrow(/service connection or an admin's transaction/);
  });

  it("reads SF_LEAD_OWNER_SYNC from Vercel when the panel has none", async () => {
    vi.stubEnv("SF_LEAD_OWNER_SYNC", "on");
    resetEnvCache();
    const on = await page({ sync: true });
    expect(await plan(on.eventTypeId)).toEqual({ status: "queued", reason: null });
  });
});

describe("enqueue helpers", () => {
  it("enqueues the owner sync once per swap, keyed by the swap id", async () => {
    await ownerSyncOn();
    const { eventTypeId, bookingId } = await page({ sync: true });
    const swapId = randomUUID();
    const input = { bookingId, eventTypeId, primaryChanged: true, imported: false, swapId };
    expect(await serviceTx((tx) => enqueueOwnerSyncForSwap(tx, input))).toEqual({ status: "queued", reason: null });
    await serviceTx((tx) => enqueueOwnerSyncForSwap(tx, input));
    const resyncId = randomUUID();
    await serviceTx((tx) => enqueueOwnerSync(tx, { bookingId, trigger: "resync", requestId: resyncId, overrideOwnerGuard: true }));
    const jobs = await sql<{ idempotency_key: string; payload: Record<string, unknown>; booking_id: string; max_attempts: number }[]>`
      select idempotency_key, payload, booking_id, max_attempts from app.jobs where kind = 'sf_lead_owner_sync' order by created_at
    `;
    expect(jobs).toEqual([
      { idempotency_key: `${bookingId}:sf_owner:${swapId}`, payload: { bookingId, trigger: "swap", requestId: swapId }, booking_id: bookingId, max_attempts: 8 },
      {
        idempotency_key: `${bookingId}:sf_owner:resync:${resyncId}`,
        payload: { bookingId, trigger: "resync", requestId: resyncId, overrideOwnerGuard: true },
        booking_id: bookingId,
        max_attempts: 8,
      },
    ]);
  });

  it("enqueues no owner sync job when the plan does not apply", async () => {
    const swap = (p: { eventTypeId: string; bookingId: string }, over: Partial<{ primaryChanged: boolean; imported: boolean }> = {}) =>
      serviceTx((tx) =>
        enqueueOwnerSyncForSwap(tx, { ...p, primaryChanged: over.primaryChanged ?? true, imported: over.imported ?? false, swapId: randomUUID() }),
      );
    const on = await page({ sync: true });
    // SF_LEAD_OWNER_SYNC unset (deploy value off).
    expect(await swap(on)).toEqual({ status: "not_applicable", reason: "disabled" });
    await ownerSyncOn();
    expect(await swap(on, { primaryChanged: false })).toEqual({ status: "not_applicable", reason: "not_primary" });
    expect(await swap(on, { imported: true })).toEqual({ status: "not_applicable", reason: "imported" });
    expect(await swap(await page({ sync: false }))).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await swap(await page(null))).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await swap(await page({ owner_mode: "fixed", sync: true }))).toEqual({ status: "not_applicable", reason: "owner_mode" });
    expect(await sql`select id from app.jobs where kind = 'sf_lead_owner_sync'`).toEqual([]);
  });

  it("enqueues the rep no-show jobs with their keys and budgets", async () => {
    const { bookingId } = await page(null);
    const checkId = randomUUID();
    const noShowId = randomUUID();
    const runAt = new Date(Date.now() + 3_600_000);
    await serviceTx(async (tx) => {
      await enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 });
      await enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 });
      await enqueueRepNoShowFollowup(tx, { bookingId, checkId, runAt });
      await enqueueRepNoShowTask(tx, { bookingId, noShowId, action: "create" });
    });
    const jobs = await sql<{ kind: string; idempotency_key: string; max_attempts: number; run_at: Date }[]>`
      select kind, idempotency_key, max_attempts, run_at from app.jobs order by kind
    `;
    expect(jobs.map((j) => [j.kind, j.idempotency_key, j.max_attempts])).toEqual([
      ["rep_no_show_check", `${bookingId}:rep_no_show_check:1`, REP_NO_SHOW_CHECK_MAX_ATTEMPTS],
      ["rep_no_show_followup", `${bookingId}:rep_no_show_followup:${checkId}`, 8],
      ["sf_rep_no_show_task", `${bookingId}:sf_task:rep_no_show:${noShowId}`, 8],
    ]);
    expect(jobs[1].run_at.getTime()).toBe(runAt.getTime());
  });

  it("drops lane jobs of imported bookings like every booking job", async () => {
    const { bookingId } = await page(null);
    await sql`update app.bookings set import_source = 'calendly' where id = ${bookingId}`;
    await serviceTx((tx) => enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 }));
    expect(await sql`select id from app.jobs`).toEqual([]);
  });
});
