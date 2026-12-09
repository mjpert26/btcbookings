import "server-only";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { actorId, serviceTx, withUser, type Db, type DbActor } from "@/server/db/client";
import { writeAdminOnlyAudit, writeBookingAudit } from "@/server/booking/audit";
import { enqueueOwnerSync, OWNER_SYNC_JOB_KIND, ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";
import type { OwnerSyncJobResult } from "@/server/salesforce/lane-results";
import type { OwnerSyncStoredResult } from "@/server/salesforce/owner-sync-payload";
import { OWNER_SYNC_SKIP_LABELS } from "@/lib/launch-reasons";

/**
 * "Re-sync Salesforce owner" (spec 3.6): an admin queues the owner sync of one booking again,
 * for example after fixing the cause of a skipped outcome (a Salesforce User override). It runs
 * through the same handler (src/server/salesforce/owner-sync.ts) with trigger "resync" and the
 * job key <bookingId>:sf_owner:resync:<uuid>.
 *
 * Allowed when the booking is live and not imported, the page's owner mode is assigned_host,
 * its sync_owner_on_host_change is on and SF_LEAD_OWNER_SYNC is on (ownerSyncPlan). When the last
 * owner sync ended skipped: owner_changed_elsewhere, the admin may override that guard with a
 * reason of 3 to 500 characters; n8n then skips only the "owned by someone else" check.
 *
 * Writes booking.salesforce_owner_resync (after.override) and, with the override,
 * booking_swap.owner_override (admin-only) holding the reason. The permission is checked under
 * the actor's row-level security and again in the service transaction that enqueues (app_user
 * cannot insert jobs). Not available through REST or MCP.
 */

export type OwnerResyncErrorCode = "forbidden" | "not_found" | "not_live" | "imported" | "not_applicable" | "override_not_allowed" | "reason_required";

/** Why a re-sync is not offered. */
export type ResyncBlock = "not_live" | "imported" | "disabled" | "owner_mode" | "page_setting_off";

export class OwnerResyncError extends Error {
  constructor(
    readonly code: OwnerResyncErrorCode,
    message: string,
    readonly reason: ResyncBlock | null = null,
  ) {
    super(message);
    this.name = "OwnerResyncError";
  }
}

export const OVERRIDE_REASON_MIN = 3;
export const OVERRIDE_REASON_MAX = 500;

/** The last finished owner sync of a booking (succeeded or dead). */
export type OwnerSyncLast = {
  jobId: string;
  jobStatus: "succeeded" | "dead";
  at: Date;
  trigger: "swap" | "resync" | null;
  /** The job result's status; null for a dead job without one. */
  status: OwnerSyncJobResult["status"] | null;
  reason: string | null;
  targetUserId: string | null;
  targetName: string | null;
  ownerApplied: boolean | null;
  taskMoved: number;
  previousOwnerId: string | null;
  ownerId: string | null;
  overrideOwnerGuard: boolean;
  /** What n8n reported it could not complete in Salesforce (spec 8.3). */
  problems: string[];
  lastError: string | null;
};

/** An owner sync job that has not finished. */
export type OwnerSyncOpen = { jobId: string; status: "pending" | "failed" | "running"; runAt: Date; lastError: string | null };

export type ResyncAvailability = { allowed: true } | { allowed: false; reason: ResyncBlock; message: string };

export type OwnerSyncOverview = { last: OwnerSyncLast | null; open: OwnerSyncOpen | null; resync: ResyncAvailability; canOverride: boolean };

type BookingRow = { id: string; event_type_id: string; status: string; import_source: string | null };

const BLOCK_MESSAGE: Record<ResyncBlock, string> = {
  not_live: "The booking was cancelled or rescheduled.",
  imported: "Imported Calendly bookings are never synced to Salesforce.",
  disabled: `${OWNER_SYNC_SKIP_LABELS.disabled}.`,
  owner_mode: `${OWNER_SYNC_SKIP_LABELS.owner_mode}.`,
  page_setting_off: `${OWNER_SYNC_SKIP_LABELS.page_setting_off}.`,
};

async function loadBooking(db: Db, bookingId: string, forUpdate = false): Promise<BookingRow | null> {
  const [b] = await db<BookingRow[]>`
    select id, event_type_id, status::text as status, import_source from app.bookings where id = ${bookingId}
    ${forUpdate ? db`for update` : db``}
  `;
  return b ?? null;
}

/** Whether the booking and its page allow a re-sync. `db`: the service connection or an admin's transaction. */
async function availability(db: Db, b: BookingRow): Promise<ResyncAvailability> {
  const block = (reason: ResyncBlock): ResyncAvailability => ({ allowed: false, reason, message: BLOCK_MESSAGE[reason] });
  if (b.import_source) return block("imported");
  if (b.status !== "confirmed" && b.status !== "flagged") return block("not_live");
  const plan = await ownerSyncPlan(db, { eventTypeId: b.event_type_id, primaryChanged: true, imported: false });
  if (plan.status === "queued") return { allowed: true };
  // ownerSyncPlan answers not_primary and imported only for inputs given here as false.
  const reason = plan.reason === "disabled" || plan.reason === "owner_mode" ? plan.reason : "page_setting_off";
  return block(reason);
}

type JobRow = { id: string; status: string; result: Partial<OwnerSyncStoredResult> | null; last_error: string | null; run_at: Date; updated_at: Date };

async function ownerSyncJobs(db: Db, bookingId: string): Promise<{ last: JobRow | null; open: JobRow | null }> {
  const rows = await db<JobRow[]>`
    (select id, status::text as status, result, last_error, run_at, updated_at from app.jobs
     where kind = ${OWNER_SYNC_JOB_KIND} and booking_id = ${bookingId} and status in ('succeeded', 'dead')
     order by created_at desc, id desc limit 1)
    union all
    (select id, status::text as status, result, last_error, run_at, updated_at from app.jobs
     where kind = ${OWNER_SYNC_JOB_KIND} and booking_id = ${bookingId} and status in ('pending', 'failed', 'running')
     order by created_at desc, id desc limit 1)
  `;
  return {
    last: rows.find((r) => r.status === "succeeded" || r.status === "dead") ?? null,
    open: rows.find((r) => r.status !== "succeeded" && r.status !== "dead") ?? null,
  };
}

/** The override is offered only when the last owner sync ended skipped: owner_changed_elsewhere. */
function overrideOffered(last: JobRow | null): boolean {
  return last?.status === "succeeded" && last.result?.status === "skipped" && last.result.reason === "owner_changed_elsewhere";
}

/** The stored problems, tolerating older results without the field. */
function storedProblems(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((p): p is string => typeof p === "string" && p.trim() !== "").map((p) => p.trim());
}

async function isAdmin(db: Db): Promise<boolean> {
  const [r] = await db<{ admin: boolean }[]>`select app.is_admin() as admin`;
  return r.admin;
}

/**
 * The owner sync lines of the booking's Salesforce card. Null unless the actor is an admin: the
 * jobs, their results (Salesforce Ids) and the page settings are admin-only.
 */
export async function ownerSyncOverview(actor: DbActor, bookingId: string): Promise<OwnerSyncOverview | null> {
  if (!z.uuid().safeParse(bookingId).success) return null;
  return withUser(actor, async (tx) => {
    if (!(await isAdmin(tx))) return null;
    const booking = await loadBooking(tx, bookingId);
    if (!booking) return null;
    const { last, open } = await ownerSyncJobs(tx, bookingId);
    let targetName: string | null = null;
    if (last?.result?.targetUserId) {
      const [u] = await tx<{ name: string }[]>`select name from app.users where id = ${last.result.targetUserId}`;
      targetName = u?.name ?? null;
    }
    return {
      last: last
        ? {
            jobId: last.id,
            jobStatus: last.status as "succeeded" | "dead",
            at: last.updated_at,
            trigger: last.result?.trigger ?? null,
            status: last.result?.status ?? null,
            reason: last.result?.reason ?? null,
            targetUserId: last.result?.targetUserId ?? null,
            targetName,
            ownerApplied: last.result?.ownerApplied ?? null,
            taskMoved: last.result?.taskMoved ?? 0,
            previousOwnerId: last.result?.previousOwnerId ?? null,
            ownerId: last.result?.ownerId ?? null,
            overrideOwnerGuard: last.result?.overrideOwnerGuard === true,
            problems: storedProblems(last.result?.problems),
            lastError: last.last_error,
          }
        : null,
      open: open ? { jobId: open.id, status: open.status as OwnerSyncOpen["status"], runAt: open.run_at, lastError: open.last_error } : null,
      resync: await availability(tx, booking),
      canOverride: overrideOffered(last),
    };
  });
}

export type ResyncResult = { jobId: string; requestId: string; override: boolean };

/** Queues "Re-sync Salesforce owner" for an admin; see the module comment. */
export async function resyncSalesforceOwner(
  actor: DbActor,
  input: { bookingId: string; override?: boolean; reason?: string | null },
): Promise<ResyncResult> {
  if (!z.uuid().safeParse(input.bookingId).success) throw new OwnerResyncError("not_found", "Booking not found.");
  const override = input.override === true;
  const reason = input.reason?.trim() ?? "";
  const check = async (db: Db, booking: BookingRow | null) => {
    if (!booking) throw new OwnerResyncError("not_found", "Booking not found.");
    const a = await availability(db, booking);
    if (!a.allowed) throw new OwnerResyncError(a.reason === "not_live" || a.reason === "imported" ? a.reason : "not_applicable", a.message, a.reason);
    if (override) {
      if (!overrideOffered((await ownerSyncJobs(db, booking.id)).last)) {
        throw new OwnerResyncError("override_not_allowed", "The override is only available after the owner sync was skipped because someone else owns the Lead.");
      }
      if (reason.length < OVERRIDE_REASON_MIN || reason.length > OVERRIDE_REASON_MAX) {
        throw new OwnerResyncError("reason_required", `Give a reason of ${OVERRIDE_REASON_MIN} to ${OVERRIDE_REASON_MAX} characters.`);
      }
    }
  };

  // Under the actor's row-level security first: refuses non-admins before anything is locked.
  await withUser(actor, async (tx) => {
    if (!(await isAdmin(tx))) throw new OwnerResyncError("forbidden", "Only admins can re-sync the Salesforce owner.");
    await check(tx, await loadBooking(tx, input.bookingId));
  });

  const userId = actorId(actor);
  const impersonatorId = typeof actor === "string" ? "" : (actor.impersonator?.id ?? "");
  return serviceTx(async (tx) => {
    // Recorded on the audit entries, as withUser() does for its transactions.
    await tx`select set_config('app.impersonator_id', ${impersonatorId}, true)`;
    const [me] = await tx<{ ok: boolean }[]>`select (role = 'admin' and is_active) as ok from app.users where id = ${userId}`;
    if (!me?.ok) throw new OwnerResyncError("forbidden", "Only admins can re-sync the Salesforce owner.");
    const booking = await loadBooking(tx, input.bookingId, true);
    await check(tx, booking);

    const requestId = randomUUID();
    const jobId = await enqueueOwnerSync(tx, { bookingId: input.bookingId, trigger: "resync", requestId, overrideOwnerGuard: override });
    if (!jobId) throw new Error("The re-sync job was not queued");
    await writeBookingAudit(tx, {
      action: "booking.salesforce_owner_resync",
      bookingId: input.bookingId,
      actorUserId: userId,
      after: { override, jobId },
    });
    if (override) {
      await writeAdminOnlyAudit(tx, {
        action: "booking_swap.owner_override",
        entityId: requestId,
        actorUserId: userId,
        after: { bookingId: input.bookingId, jobId, reason },
      });
    }
    return { jobId, requestId, override };
  });
}
