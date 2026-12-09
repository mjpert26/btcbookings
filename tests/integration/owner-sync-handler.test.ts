import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { makeBooking } from "../helpers/booking-fixtures";
import {
  changeOwnerAnswer,
  fakeN8n,
  jobState,
  LEAD,
  leadJob,
  noFetch,
  OTHER_LEAD,
  ownerAuditEntries,
  ownerSyncBooking,
  ownerSyncJob,
  ownerSyncSwitch,
  runJob,
  sfSettings,
} from "../helpers/owner-sync-fixtures";
import type { Sql } from "@/server/db/client";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { createOwnerSyncHandlers } from "@/server/salesforce/owner-sync";

/**
 * sf_lead_owner_sync, run-time checks before n8n is asked (spec 3.3 steps 1 to 6). Each check
 * is read fresh when the job runs; none of these outcomes reaches n8n.
 */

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

function handlers() {
  const n = noFetch();
  return { n, handlers: createOwnerSyncHandlers({ sql, fetch: n.fetch }) };
}

async function expectSkipped(jobId: string, bookingId: string, reason: string) {
  const { n, handlers: h } = handlers();
  expect(await runJob(sql, h, jobId)).toBe("succeeded");
  const job = await jobState(sql, jobId);
  expect(job.status).toBe("succeeded");
  expect(job.result).toMatchObject({ status: "skipped", reason, ownerApplied: null, taskMoved: 0, previousOwnerId: null, ownerId: null });
  expect(n.calls).toBe(0);
  const audit = await ownerAuditEntries(sql, bookingId);
  expect(audit).toEqual([
    { actor_user_id: null, via: "system", after: { jobId, trigger: "swap", status: "skipped", reason, ownerApplied: null, taskMoved: 0 } },
  ]);
}

describe("owner sync handler before n8n", () => {
  it("skips when SF_LEAD_OWNER_SYNC was turned off after the swap", async () => {
    const f = await ownerSyncBooking(sql);
    const jobId = await ownerSyncJob(sql, f.bookingId);
    await ownerSyncSwitch(sql, "off");
    await expectSkipped(jobId, f.bookingId, "disabled");
  });

  it("skips a cancelled or rescheduled booking", async () => {
    const cancelled = await ownerSyncBooking(sql);
    const cancelledJob = await ownerSyncJob(sql, cancelled.bookingId);
    await sql`update app.bookings set status = 'cancelled' where id = ${cancelled.bookingId}`;
    await expectSkipped(cancelledJob, cancelled.bookingId, "booking_not_live");

    const moved = await ownerSyncBooking(sql);
    const movedJob = await ownerSyncJob(sql, moved.bookingId);
    await sql`update app.bookings set status = 'rescheduled' where id = ${moved.bookingId}`;
    await expectSkipped(movedJob, moved.bookingId, "booking_not_live");
  });

  it("still runs after the meeting ended", async () => {
    const past = new Date(Date.now() - 3 * 3_600_000);
    const f = await ownerSyncBooking(sql, { start: past, end: new Date(past.getTime() + 1_800_000), sfLeadId: null });
    const jobId = await ownerSyncJob(sql, f.bookingId);
    // Not booking_not_live: it reaches the Lead check.
    await expectSkipped(jobId, f.bookingId, "no_lead");
  });

  it("leaves the work to a newer open owner sync job of the booking", async () => {
    const f = await ownerSyncBooking(sql);
    const older = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set created_at = now() - interval '1 minute' where id = ${older}`;
    const newer = await ownerSyncJob(sql, f.bookingId);
    for (const status of ["pending", "failed", "running"]) {
      await sql`update app.jobs set status = ${status} where id = ${newer}`;
      await sql`update app.jobs set status = 'pending', result = null where id = ${older}`;
      await sql`delete from app.audit_log`;
      await expectSkipped(older, f.bookingId, "superseded");
    }
  });

  it("does not wait for an older or finished owner sync job", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: null });
    const older = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set created_at = now() - interval '1 minute' where id = ${older}`;
    const finished = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set status = 'succeeded', created_at = now() + interval '1 minute' where id = ${finished}`;
    const newer = await ownerSyncJob(sql, f.bookingId);
    // The older job stays open while the newer one runs: the newer one does not defer to it.
    await expectSkipped(newer, f.bookingId, "no_lead");
    expect((await jobState(sql, older)).status).toBe("pending");
  });

  it.each(["pending", "failed", "running"] as const)("waits without using an attempt while the lead job is %s", async (status) => {
    for (const sfLeadId of [null, "00Q5e00000AbCdEEAV"]) {
      await truncateAll(sql);
      await ownerSyncSwitch(sql, "on");
      const f = await ownerSyncBooking(sql, { sfLeadId });
      await leadJob(sql, f.bookingId, status);
      const jobId = await ownerSyncJob(sql, f.bookingId);
      const { n, handlers: h } = handlers();
      expect(await runJob(sql, h, jobId)).toBe("retried");
      const job = await jobState(sql, jobId);
      expect(job).toMatchObject({ status: "pending", attempts: 0, result: null });
      expect(job.run_at.getTime() - Date.now()).toBeGreaterThan(290_000);
      expect(n.calls).toBe(0);
      expect(await ownerAuditEntries(sql, f.bookingId)).toEqual([]);
    }
  });

  it("does not wait for a finished lead job", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: null });
    await leadJob(sql, f.bookingId, "succeeded");
    await leadJob(sql, f.bookingId, "dead");
    const jobId = await ownerSyncJob(sql, f.bookingId);
    await expectSkipped(jobId, f.bookingId, "no_lead");
  });

  it("skips a booking without a Salesforce Lead", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: null });
    const jobId = await ownerSyncJob(sql, f.bookingId);
    await expectSkipped(jobId, f.bookingId, "no_lead");
  });

  it("re-reads the page's owner mode and per-page setting", async () => {
    const fixed = await ownerSyncBooking(sql);
    const fixedJob = await ownerSyncJob(sql, fixed.bookingId);
    await sfSettings(sql, fixed.eventTypeId, { ownerMode: "fixed", sync: true });
    await expectSkipped(fixedJob, fixed.bookingId, "owner_mode");

    const off = await ownerSyncBooking(sql);
    const offJob = await ownerSyncJob(sql, off.bookingId);
    await sfSettings(sql, off.eventTypeId, { sync: false });
    await expectSkipped(offJob, off.bookingId, "page_setting_off");

    const none = await ownerSyncBooking(sql);
    const noneJob = await ownerSyncJob(sql, none.bookingId);
    await sql`delete from app.event_type_sf_settings where event_type_id = ${none.eventTypeId}`;
    await expectSkipped(noneJob, none.bookingId, "page_setting_off");
  });

  it("writes the booking entry once when a job is run again", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: null });
    const jobId = await ownerSyncJob(sql, f.bookingId);
    const { handlers: h } = handlers();
    await runJob(sql, h, jobId);
    await sql`update app.jobs set status = 'pending' where id = ${jobId}`;
    await runJob(sql, h, jobId);
    expect(await ownerAuditEntries(sql, f.bookingId)).toHaveLength(1);
  });

  it("fails permanently on an invalid payload", async () => {
    const [j] = await sql<{ id: string }[]>`
      insert into app.jobs (kind, payload, idempotency_key) values ('sf_lead_owner_sync', ${sql.json({ bookingId: "nope" })}, 'bad-owner-sync')
      returning id
    `;
    const { handlers: h } = handlers();
    expect(await runJob(sql, h, j.id)).toBe("dead");
    expect((await jobState(sql, j.id)).last_error).toMatch(/Invalid sf_lead_owner_sync payload/);
  });
});

const protects = (leadId: string) => ({ status: "updated", leadId, partnerCheck: { kind: "lead_recent", recordType: "lead", recordId: leadId } });

/** Runs the job with an n8n that answers "unchanged"; returns the job and the n8n calls. */
async function runAnswered(jobId: string) {
  const n8n = fakeN8n(() => ({ body: changeOwnerAnswer({ status: "unchanged", previousOwnerId: null, taskMoved: 0 }) }));
  await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), jobId);
  return { job: await jobState(sql, jobId), calls: n8n.calls };
}

/** A booking rescheduled from an earlier one, both on the same page and host. */
async function rescheduledPair(firstResult: Record<string, unknown>) {
  const f = await ownerSyncBooking(sql);
  await sql`update app.bookings set status = 'rescheduled' where id = ${f.bookingId}`;
  await sql`update app.booking_hosts set active = false where booking_id = ${f.bookingId}`;
  await leadJob(sql, f.bookingId, "succeeded", { result: firstResult, createdAt: new Date(Date.now() - 60_000) });
  const start = new Date(Date.now() + 2 * 86_400_000);
  const next = await makeBooking(sql, { eventTypeId: f.eventTypeId, hosts: [{ userId: f.host.id }], start, end: new Date(start.getTime() + 1_800_000) });
  await sql`update app.bookings set rescheduled_from_id = ${f.bookingId}, sf_lead_id = ${LEAD}, sf_lead_status = 'updated' where id = ${next}`;
  await leadJob(sql, next, "succeeded", {
    payload: { bookingId: next, isReschedule: true },
    result: { status: "updated", leadId: LEAD, isReschedule: true },
  });
  return { first: f.bookingId, next };
}

describe("owner sync handler: partner protection at run time", () => {
  it("keeps the owner of the Lead the booking's own lead job protected", async () => {
    const f = await ownerSyncBooking(sql);
    await leadJob(sql, f.bookingId, "succeeded", { result: protects(LEAD) });
    const jobId = await ownerSyncJob(sql, f.bookingId);
    await expectSkipped(jobId, f.bookingId, "partner_protected");
  });

  it("compares 15- and 18-character Lead Ids", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: LEAD.slice(0, 15) });
    await leadJob(sql, f.bookingId, "succeeded", { result: protects(LEAD) });
    const jobId = await ownerSyncJob(sql, f.bookingId);
    await expectSkipped(jobId, f.bookingId, "partner_protected");
  });

  it("uses the protection of the first booking for a rescheduled booking", async () => {
    const { next } = await rescheduledPair(protects(LEAD));
    const jobId = await ownerSyncJob(sql, next);
    await expectSkipped(jobId, next, "partner_protected");
  });

  it("changes the owner when the protected Lead is another one, or nothing was protected", async () => {
    const other = await ownerSyncBooking(sql);
    await leadJob(sql, other.bookingId, "succeeded", { result: protects(OTHER_LEAD) });
    const a = await runAnswered(await ownerSyncJob(sql, other.bookingId));
    expect(a.calls).toHaveLength(1);
    expect(a.job.result).toMatchObject({ status: "unchanged" });

    const stale = await ownerSyncBooking(sql);
    await leadJob(sql, stale.bookingId, "succeeded", {
      result: { status: "updated", leadId: LEAD, partnerCheck: { kind: "lead_stale", recordType: "lead", recordId: LEAD } },
    });
    const b = await runAnswered(await ownerSyncJob(sql, stale.bookingId));
    expect(b.calls).toHaveLength(1);
    expect(b.job.result).toMatchObject({ status: "unchanged" });
  });

  it("changes the owner of a rescheduled booking whose first booking protected nothing", async () => {
    const { next } = await rescheduledPair({ status: "created", leadId: LEAD, partnerCheck: { kind: "none" } });
    const out = await runAnswered(await ownerSyncJob(sql, next));
    expect(out.calls).toHaveLength(1);
    expect(out.job.result).toMatchObject({ status: "unchanged" });
  });

  it("waits for a pending lead job, then honours the protection it records", async () => {
    const f = await ownerSyncBooking(sql, { sfLeadId: null });
    const lead = await leadJob(sql, f.bookingId, "pending");
    // The swap happens while the lead job is still pending.
    const jobId = await ownerSyncJob(sql, f.bookingId);
    const { n, handlers: h } = handlers();
    expect(await runJob(sql, h, jobId)).toBe("retried");
    expect(n.calls).toBe(0);
    // The lead job matches the partner's recent Lead and keeps its owner.
    await sql`update app.jobs set status = 'succeeded', result = ${sql.json(protects(LEAD))} where id = ${lead}`;
    await sql`update app.bookings set sf_lead_id = ${LEAD}, sf_lead_status = 'updated' where id = ${f.bookingId}`;
    await sql`update app.jobs set run_at = now() where id = ${jobId}`;
    await expectSkipped(jobId, f.bookingId, "partner_protected");
  });
});
