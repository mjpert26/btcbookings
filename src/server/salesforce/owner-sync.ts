import "server-only";
import { service, type Db, type Sql } from "@/server/db/client";
import { DeferJobError, PermanentJobError, type JobContext, type JobHandler, type JobRow } from "@/server/jobs/types";
import { writeBookingAudit } from "@/server/booking/audit";
import { postLeadAction, throwLeadActionFailure, type LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { OwnerSyncJobResult } from "@/server/salesforce/lane-results";
import { OWNER_SYNC_JOB_KIND, ownerSyncPayloadSchema } from "@/server/salesforce/owner-sync-jobs";
import {
  buildChangeOwnerRequest,
  ownerSyncAuditAfter,
  ownerSyncOutcome,
  skippedOwnerSync,
  type OwnerSyncContext,
  type OwnerSyncHost,
} from "@/server/salesforce/owner-sync-payload";
import { getEffectiveSfSettings } from "@/server/salesforce/settings";
import { chainProtectedLeadId, predecessorChain, SF_LEAD_JOB_KIND, type ChainEntry } from "@/server/salesforce/jobs";
import { normalizeSalesforceId } from "@/lib/salesforce-id";
import { launchSwitchesIn } from "@/server/settings/switches";

/**
 * sf_lead_owner_sync (spec 3.3): makes the booking's current primary host the owner of its
 * Salesforce Lead through the n8n Lead Actions workflow (change_owner). Level-triggered:
 * whichever job runs syncs to the primary host at that moment, and the guard in n8n accepts any
 * earlier host of the booking or of the bookings it was rescheduled from (spec 3.5).
 *
 * Every condition is read fresh on the service connection when the job runs, in this order:
 *   1. SF_LEAD_OWNER_SYNC off                                  skipped: disabled
 *   2. booking cancelled or rescheduled                        skipped: booking_not_live
 *   3. a newer owner sync job of the booking is open            skipped: superseded
 *   4. an sf_lead_create job of the booking is open             DeferJobError, 5 minutes
 *   5. no sf_lead_id                                            skipped: no_lead
 *   6. owner mode / per-page setting                            skipped: owner_mode / page_setting_off
 *   7. partner protection of the Lead (protectedLeadIdFor)      skipped: partner_protected
 *   8. target: the current active primary host; acceptable owners: every host of the booking
 *      and of the bookings it was rescheduled from, most recent first (ownerSyncHosts)
 *   9. change_owner through postLeadAction(): updated, unchanged, or skipped with a reason
 *  10. the outcome as below
 *
 * "Open" means pending, failed (waiting to retry) or running. Every final outcome is stored as
 * the job result and, in the same transaction, as one system booking.salesforce_owner entry
 * (ownerSyncAuditAfter: no Salesforce Ids, which stay in the admin-only job result).
 */

export type OwnerSyncDeps = LeadActionDeps & { sql?: Sql };

/** Wait while the booking's lead job is open (spec 3.3 step 4). */
export const OWNER_SYNC_LEAD_WAIT_SECONDS = 300;

const OPEN_STATUSES = ["pending", "failed", "running"];

type BookingRow = {
  id: string;
  event_type_id: string;
  status: string;
  sf_lead_id: string | null;
  import_source: string | null;
  start_at: Date;
  end_at: Date;
};

async function loadBooking(sql: Sql, bookingId: string): Promise<BookingRow | null> {
  const [b] = await sql<BookingRow[]>`
    select id, event_type_id, status::text as status, sf_lead_id, import_source, start_at, end_at
    from app.bookings where id = ${bookingId}
  `;
  return b ?? null;
}

/** A newer owner sync job of the same booking is still open (spec 3.3 step 3). */
async function newerOwnerSyncOpen(sql: Sql, job: JobRow, bookingId: string): Promise<boolean> {
  const rows = await sql`
    select 1 from app.jobs n, app.jobs me
    where me.id = ${job.id}
      and n.kind = ${OWNER_SYNC_JOB_KIND} and n.booking_id = ${bookingId} and n.id <> me.id
      and n.status::text = any(${OPEN_STATUSES}::text[])
      and (n.created_at, n.id) > (me.created_at, me.id)
    limit 1
  `;
  return rows.length > 0;
}

/** Any sf_lead_create job of the booking is open (spec 3.3 step 4). */
async function leadJobOpen(sql: Sql, bookingId: string): Promise<boolean> {
  const rows = await sql`
    select 1 from app.jobs
    where kind = ${SF_LEAD_JOB_KIND} and booking_id = ${bookingId} and status::text = any(${OPEN_STATUSES}::text[])
    limit 1
  `;
  return rows.length > 0;
}

/** The booking's current primary host (loadPrimaryHost order), with the Salesforce user override. */
async function currentPrimary(sql: Sql, bookingId: string): Promise<OwnerSyncHost | null> {
  const [h] = await sql<OwnerSyncHost[]>`
    select u.id as "userId", u.email::text as email, l.sf_user_id as "sfUserId"
    from app.booking_hosts bh
    join app.users u on u.id = bh.user_id
    left join app.salesforce_user_links l on l.user_id = u.id
    where bh.booking_id = ${bookingId} and bh.active
    order by (bh.role = 'primary') desc, u.email
    limit 1
  `;
  return h ?? null;
}

/**
 * Everyone who has been a host of the booking or of the bookings it was rescheduled from (any
 * role, active or not), most recent first: this booking before its predecessors; within a
 * booking, current hosts first, then by when they were removed. The request builder keeps the
 * first MAX_ACCEPTABLE_OWNERS distinct people.
 */
async function ownerSyncHosts(sql: Sql, bookingId: string): Promise<OwnerSyncHost[]> {
  return sql<OwnerSyncHost[]>`
    with recursive chain(id, depth) as (
      select ${bookingId}::uuid, 0
      union all
      select b.rescheduled_from_id, c.depth + 1
      from app.bookings b join chain c on b.id = c.id
      where b.rescheduled_from_id is not null and c.depth < 100
    )
    select u.id as "userId", u.email::text as email, l.sf_user_id as "sfUserId"
    from chain c
    join app.booking_hosts bh on bh.booking_id = c.id
    join app.users u on u.id = bh.user_id
    left join app.salesforce_user_links l on l.user_id = u.id
    order by c.depth, (bh.active or bh.reassigned_at is null) desc, bh.reassigned_at desc nulls first,
             bh.assigned_at desc nulls last, u.email
    limit 200
  `;
}

/**
 * The Lead whose owner the partner duplicate check protected for this booking (spec 3.3 step 7):
 * the booking's own latest first-booking sf_lead_create job, when its result protected a Lead
 * (status updated, partnerCheck.kind lead_recent on that same Lead); otherwise the Lead the
 * first booking of its reschedule chain protected (chainProtectedLeadId). Evaluated when the
 * owner sync runs, after the lead job has finished (step 4).
 */
export async function protectedLeadIdFor(sql: Db, bookingId: string): Promise<string | null> {
  const [own] = await sql<ChainEntry[]>`
    select b.id as booking_id, 0 as depth, b.sf_lead_id, b.sf_lead_status,
           j.id as job_id, j.status::text as job_status, j.payload as job_payload, j.result as job_result
    from app.bookings b
    join lateral (
      select x.id, x.status, x.payload, x.result from app.jobs x
      where x.kind = ${SF_LEAD_JOB_KIND} and x.booking_id = b.id
        and x.payload -> 'isReschedule' is distinct from 'true'::jsonb
      order by x.created_at desc, x.id desc
      limit 1
    ) j on true
    where b.id = ${bookingId}
  `;
  const ownLead = own ? chainProtectedLeadId([own]) : null;
  if (ownLead) return ownLead;
  return chainProtectedLeadId(await predecessorChain(sql, bookingId));
}

/** Two Lead Ids name the same Lead (15 or 18 characters). */
function sameLead(a: string, b: string): boolean {
  const x = normalizeSalesforceId(a, "00Q");
  const y = normalizeSalesforceId(b, "00Q");
  return x !== null && y !== null ? x === y : a === b;
}

/**
 * Stores a final outcome: the job result and the system booking entry, in one transaction. A
 * job that is run again after its outcome was stored (the worker stopped before marking it)
 * does not write a second entry.
 */
async function recordOutcome(sql: Sql, job: JobRow, bookingId: string, result: OwnerSyncJobResult): Promise<{ result: Record<string, unknown> }> {
  await sql.begin(async (tx) => {
    await tx`update app.jobs set result = ${tx.json(result as never)} where id = ${job.id}`;
    const [seen] = await tx`
      select 1 from app.audit_log
      where action = 'booking.salesforce_owner' and entity_type = 'booking' and entity_id = ${bookingId}
        and after ->> 'jobId' = ${job.id}
      limit 1
    `;
    if (!seen) {
      await writeBookingAudit(tx, {
        action: "booking.salesforce_owner",
        bookingId,
        actorUserId: null,
        via: "system",
        after: ownerSyncAuditAfter(job.id, result),
      });
    }
  });
  return { result: result as unknown as Record<string, unknown> };
}

export function createOwnerSyncHandlers(deps: OwnerSyncDeps = {}): Record<string, JobHandler> {
  const handler: JobHandler = async (job: JobRow, ctx: JobContext) => {
    const sql = deps.sql ?? service();
    const parsed = ownerSyncPayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new PermanentJobError("Invalid sf_lead_owner_sync payload");
    const p = parsed.data;
    const sync: OwnerSyncContext = {
      trigger: p.trigger,
      requestId: p.requestId,
      overrideOwnerGuard: p.trigger === "resync" && p.overrideOwnerGuard === true,
    };
    const skip = (reason: Parameters<typeof skippedOwnerSync>[1]) => recordOutcome(sql, job, p.bookingId, skippedOwnerSync(sync, reason));

    // 1. The kill switch, read now rather than from the 30-second cache.
    if (!(await launchSwitchesIn(sql)).sfLeadOwnerSync) return skip("disabled");

    // 2. Only live bookings; a meeting that has ended still syncs, so the Lead keeps the right owner.
    const booking = await loadBooking(sql, p.bookingId);
    if (!booking) throw new PermanentJobError("Booking not found");
    // Jobs of imported bookings are dropped on insert (jobs_skip_imported_bookings); A10.
    if (booking.import_source) throw new PermanentJobError("Imported bookings are never synced to Salesforce");
    if (booking.status !== "confirmed" && booking.status !== "flagged") return skip("booking_not_live");

    // 3. A newer job syncs to the same current primary host.
    if (await newerOwnerSyncOpen(sql, job, p.bookingId)) return skip("superseded");

    // 4. Never before or alongside the lead job, whether or not the Lead Id is already set.
    if (await leadJobOpen(sql, p.bookingId)) {
      throw new DeferJobError("Waiting for the booking's Salesforce lead job", OWNER_SYNC_LEAD_WAIT_SECONDS);
    }

    // 5.
    if (!booking.sf_lead_id) return skip("no_lead");

    // 6. The page's settings as they are now.
    const { settings } = await getEffectiveSfSettings(booking.event_type_id, sql);
    if (!settings) return skip("page_setting_off");
    if (settings.owner_mode !== "assigned_host") return skip("owner_mode");
    if (!settings.sync_owner_on_host_change) return skip("page_setting_off");

    // 7. Partner protection, re-evaluated now that the lead job has finished.
    const protectedLead = await protectedLeadIdFor(sql, p.bookingId);
    if (protectedLead && sameLead(protectedLead, booking.sf_lead_id)) return skip("partner_protected");

    // 8. Level-triggered: the primary host now, whichever swap queued this job.
    const target = await currentPrimary(sql, p.bookingId);
    if (!target) throw new PermanentJobError("The booking has no active host");
    const request = buildChangeOwnerRequest({
      bookingId: p.bookingId,
      requestId: p.requestId,
      trigger: p.trigger,
      overrideOwnerGuard: sync.overrideOwnerGuard,
      leadId: booking.sf_lead_id,
      newOwner: target,
      hosts: await ownerSyncHosts(sql, p.bookingId),
      startAt: booking.start_at,
      endAt: booking.end_at,
    });

    // 9. Transient failures are retried on the lead schedule and counted by the lane's breaker.
    const failed = { trigger: sync.trigger, requestId: sync.requestId, targetUserId: target.userId, overrideOwnerGuard: sync.overrideOwnerGuard };
    const outcome = await postLeadAction(request, {
      fetch: deps.fetch,
      now: deps.now,
      timeoutMs: deps.timeoutMs,
      log: (e) => {
        ctx.log(e);
        deps.log?.(e);
      },
    });
    if (!outcome.ok) throwLeadActionFailure(outcome, job, failed);
    const decided = ownerSyncOutcome(sync, target.userId, outcome.response);
    if (!decided.ok) {
      throwLeadActionFailure(
        { ok: false, transient: decided.transient, httpStatus: outcome.httpStatus, message: decided.message, retryAfterSeconds: null, body: null },
        job,
        failed,
      );
    }

    // 10.
    return recordOutcome(sql, job, p.bookingId, decided.result);
  };
  return { [OWNER_SYNC_JOB_KIND]: handler };
}

/** Job handlers owned by the owner sync module. Keys are job kinds. */
export const ownerSyncHandlers: Record<string, JobHandler> = createOwnerSyncHandlers();
