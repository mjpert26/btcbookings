import {
  CHANGE_OWNER_SKIP_REASONS,
  leadActionKey,
  soqlDateTime,
  type ChangeOwnerRequest,
  type ChangeOwnerResponse,
  type ChangeOwnerSkipReason,
  type SfUserRef,
} from "@/server/salesforce/lead-actions";
import type { OwnerSyncJobResult } from "@/server/salesforce/lane-results";
import type { OwnerSyncSkipReason } from "@/lib/launch-reasons";

/**
 * Pure parts of the Salesforce Lead owner sync (spec 3.3 steps 8 to 10, 8.3): the change_owner
 * request, the job result of each outcome and the booking audit entry. The handler
 * (src/server/salesforce/owner-sync.ts) loads the data and sends the request.
 *
 * Requests carry Salesforce Ids, UTC times and employee emails only. The job result keeps the
 * Salesforce owner Ids (admins only); the booking audit entry, which hosts and team admins can
 * read in the booking history, never does.
 */

/** Most entries in change_owner.acceptableOwners (spec 8.3). */
export const MAX_ACCEPTABLE_OWNERS = 20;

/** A BTC user as the owner sync sends them: email, and the admin-set Salesforce User override. */
export type OwnerSyncHost = { userId: string; email: string; sfUserId: string | null };

/** Most entries kept from change_owner.problems; each is at most 500 characters (lead-actions.ts). */
export const MAX_OWNER_SYNC_PROBLEMS = 10;

/**
 * The stored sf_lead_owner_sync result: OwnerSyncJobResult plus the problems n8n reported with
 * the outcome (spec 8.3, for example a failed Meeting Booked Task move or owner read-back). The
 * field lives here until lane-results.ts (work package A) adds it to OwnerSyncJobResult.
 */
export type OwnerSyncStoredResult = OwnerSyncJobResult & { problems: string[] };

/** What every result of one job repeats. */
export type OwnerSyncContext = { trigger: "swap" | "resync"; requestId: string; overrideOwnerGuard: boolean };

const ref = (h: OwnerSyncHost): SfUserRef => ({ email: h.email, sfUserId: h.sfUserId });

/**
 * The people whose Salesforce users may own the Lead now: the new owner first, then `hosts` in
 * the order given (most recent first), each email once (compared without case), at most
 * MAX_ACCEPTABLE_OWNERS.
 */
export function acceptableOwners(newOwner: OwnerSyncHost, hosts: readonly OwnerSyncHost[]): SfUserRef[] {
  const seen = new Set<string>();
  const out: SfUserRef[] = [];
  for (const h of [newOwner, ...hosts]) {
    const key = h.email.trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ref(h));
    if (out.length === MAX_ACCEPTABLE_OWNERS) break;
  }
  return out;
}

export function buildChangeOwnerRequest(input: {
  bookingId: string;
  requestId: string;
  trigger: "swap" | "resync";
  /** Honoured only for a re-sync (spec 3.6). */
  overrideOwnerGuard?: boolean;
  leadId: string;
  newOwner: OwnerSyncHost;
  /** Every host of the booking and its predecessors, most recent first. */
  hosts: readonly OwnerSyncHost[];
  startAt: Date;
  endAt: Date;
}): ChangeOwnerRequest {
  return {
    source: "btc-scheduler",
    contract: 1,
    action: "change_owner",
    idempotencyKey: leadActionKey.changeOwner(input.bookingId, input.requestId),
    bookingId: input.bookingId,
    leadId: input.leadId,
    newOwner: ref(input.newOwner),
    acceptableOwners: acceptableOwners(input.newOwner, input.hosts),
    moveMeetingTask: true,
    overrideOwnerGuard: input.trigger === "resync" && input.overrideOwnerGuard === true,
    meeting: { startUtc: soqlDateTime(input.startAt), endUtc: soqlDateTime(input.endAt) },
  };
}

function result(ctx: OwnerSyncContext, over: Partial<OwnerSyncStoredResult> & Pick<OwnerSyncJobResult, "status">): OwnerSyncStoredResult {
  return {
    trigger: ctx.trigger,
    requestId: ctx.requestId,
    reason: null,
    targetUserId: null,
    ownerApplied: null,
    taskMoved: 0,
    previousOwnerId: null,
    ownerId: null,
    overrideOwnerGuard: ctx.overrideOwnerGuard,
    replayed: false,
    problems: [],
    ...over,
  };
}

/** A job that ended before asking n8n (spec 3.3 steps 1 to 7). */
export function skippedOwnerSync(ctx: OwnerSyncContext, reason: OwnerSyncSkipReason, targetUserId: string | null = null): OwnerSyncStoredResult {
  return result(ctx, { status: "skipped", reason, targetUserId });
}

export type OwnerSyncOutcome = { ok: true; result: OwnerSyncStoredResult } | { ok: false; transient: boolean; message: string };

const isChangeOwnerSkipReason = (v: unknown): v is ChangeOwnerSkipReason =>
  typeof v === "string" && (CHANGE_OWNER_SKIP_REASONS as readonly string[]).includes(v);

const keptProblems = (res: ChangeOwnerResponse): string[] =>
  res.problems.map((p) => p.trim()).filter(Boolean).slice(0, MAX_OWNER_SYNC_PROBLEMS);

/**
 * The job result of a change_owner answer, with the problems n8n reported (a partial failure
 * must not read as a clean success). A skip needs one of the known reasons (spec 3.3):
 * anything else means the workflow and the app disagree, so the job fails instead of recording
 * an outcome nobody can read. Only a plain reason code is repeated in the message.
 */
export function ownerSyncOutcome(ctx: OwnerSyncContext, targetUserId: string, res: ChangeOwnerResponse): OwnerSyncOutcome {
  switch (res.status) {
    case "updated":
    case "unchanged":
      return {
        ok: true,
        result: result(ctx, {
          status: res.status,
          targetUserId,
          ownerApplied: res.ownerApplied,
          taskMoved: res.taskMoved,
          previousOwnerId: res.previousOwnerId,
          ownerId: res.ownerId,
          replayed: res.replayed,
          problems: keptProblems(res),
        }),
      };
    case "skipped": {
      if (isChangeOwnerSkipReason(res.reason)) {
        return {
          ok: true,
          result: result(ctx, {
            status: "skipped",
            reason: res.reason,
            targetUserId,
            ownerApplied: res.ownerApplied,
            taskMoved: res.taskMoved,
            previousOwnerId: res.previousOwnerId,
            ownerId: res.ownerId,
            replayed: res.replayed,
            problems: keptProblems(res),
          }),
        };
      }
      const code = res.reason && /^[a-z][a-z0-9_]{0,59}$/.test(res.reason) ? ` "${res.reason}"` : "";
      return { ok: false, transient: false, message: `n8n change_owner skipped with an unknown reason${code}` };
    }
    case "error":
      return { ok: false, transient: res.retryable, message: `n8n change_owner failed: ${res.error ?? "unknown error"}`.slice(0, 300) };
  }
}

/** The `after` of the system booking.salesforce_owner entry (spec 3.3 step 10): no Salesforce Ids. */
export function ownerSyncAuditAfter(jobId: string, r: OwnerSyncJobResult): Record<string, unknown> {
  return { jobId, trigger: r.trigger, status: r.status, reason: r.reason, ownerApplied: r.ownerApplied, taskMoved: r.taskMoved };
}
