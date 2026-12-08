import "server-only";
import { service, type Db, type Sql } from "@/server/db/client";
import { env } from "@/server/env";
import { DeferJobError, PermanentJobError, type JobContext, type JobHandler, type JobRow } from "@/server/jobs/types";
import { enqueue } from "@/server/jobs/queue";
import { writeAdminOnlyAudit, writeBookingAudit } from "@/server/booking/audit";
import { postLeadAction, throwLeadActionFailure, type LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { RepNoShowCheckJobResult, RepNoShowFollowupJobResult } from "@/server/salesforce/lane-results";
import { launchSwitches, launchSwitchesIn, type RepNoShowMode } from "@/server/settings/switches";
import { REP_NO_SHOW_ERROR_REASON, type HeldReason, type NotEvaluatedReason } from "@/lib/launch-reasons";
import { REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS } from "@/lib/no-show-rules";
import { normalizeSalesforceId } from "@/lib/salesforce-id";
import {
  decideRepNoShow,
  firstLateAction,
  leadReadiness,
  precheckBooking,
  type CheckBookingState,
  type LateAction,
  type RepNoShowDecision,
} from "@/server/no-shows/decide";
import {
  enqueueRepNoShowFollowup,
  enqueueRepNoShowTask,
  repNoShowCheckPayloadSchema,
  repNoShowFollowupPayloadSchema,
} from "@/server/no-shows/job-enqueue";
import { leadStatusRequest } from "@/server/no-shows/lead-action-payloads";
import { repNoShowAdminPostKey, repNoShowAdminText } from "@/server/no-shows/admin-post";

/**
 * rep_no_show_check and rep_no_show_followup handlers (spec 6.3 and 6.7). They run on the
 * Salesforce lane, on the service connection, and load fresh state on every attempt.
 *
 * rep_no_show_check:
 *  1. A check row that is no longer pending is done (idempotent).
 *  2. to 8. The booking's state and its primary host (precheckBooking): mode off, not live,
 *     cancelled after the start, flagged, merchant no-show, no host, forced or late assignment,
 *     Outlook event never created.
 *  9. The Lead (leadReadiness): only a Lead that Lead Create confirmed is evaluated; an open lead
 *     job is waited for (DeferJobError, 15 minutes) until 24 hours after the due time.
 * 10. lead_status to n8n (postLeadAction), `since` = the start floored to the second.
 * 11. decideRepNoShow.
 * 12. One transaction that locks the booking, reads the mode and re-checks steps 2 to 8 (a
 *     cancellation, flag or merchant mark that arrived during the n8n call wins), then updates the
 *     check row and, for a rep no-show, inserts the booking_no_shows row in the current mode,
 *     writes the system audit entry (notify: booking.rep_no_show; record: the admin-only
 *     rep_no_show.recorded), enqueues the follow-up read and, in notify mode only, the rep's DM,
 *     the admin channel post and (with REP_NO_SHOW_SF_TASK on) the Salesforce Task.
 *
 * A transient n8n failure is retried on the check's own budget (12 attempts); on the last attempt,
 * or on a permanent failure, the check ends "error: attempts_exhausted" and an admin can retry it
 * from Admin > Salesforce jobs (app.retry_sf_job sets the row back to pending).
 *
 * rep_no_show_followup (spec 6.7), 24 hours after the due time of every rep no-show (both modes):
 * the same lead_status read, storing in the check's evidence the first user change after the due
 * time (`lateAction`, or null) and nothing else. It reads once, and not while the mode is off. An
 * answer without usable history stores null with `lateActionUnavailable`.
 *
 * Results, attempt logs and evidence hold ids, reason codes, picklist values and times only.
 */

export type RepNoShowJobDeps = LeadActionDeps & { sql?: Sql; clock?: () => Date };

type CheckRow = { id: string; booking_id: string; attempt: number; due_at: Date; outcome: string; reason: string | null; mode: RepNoShowMode | null };

type Snapshot = CheckBookingState & {
  sfLeadId: string | null;
  sfLeadStatus: string | null;
  leadJobOpen: boolean;
  eventTypeName: string;
};

type Final = {
  outcome: "held" | "rep_no_show" | "merchant_no_show" | "not_evaluated";
  reason: HeldReason | NotEvaluatedReason | null;
  repUserId: string | null;
  evidence: Record<string, unknown>;
};

/** What the handler found before the recording transaction re-checks the booking. */
type Proposal =
  | { kind: "precheck" }
  | { kind: "lead"; reason: "no_lead" | "lead_pending"; evidence: Record<string, unknown> }
  | { kind: "decision"; repUserId: string; decision: RepNoShowDecision; evidence: Record<string, unknown> };

async function loadCheck(db: Db, bookingId: string, attempt: number, lock = false): Promise<CheckRow | null> {
  const [row] = lock
    ? await db<CheckRow[]>`
        select id, booking_id, attempt, due_at, outcome, reason, mode from app.rep_no_show_checks
        where booking_id = ${bookingId} and attempt = ${attempt} for update
      `
    : await db<CheckRow[]>`
        select id, booking_id, attempt, due_at, outcome, reason, mode from app.rep_no_show_checks
        where booking_id = ${bookingId} and attempt = ${attempt}
      `;
  return row ?? null;
}

/** The booking, its primary host and its Lead state; selects only what the rule needs. */
async function loadSnapshot(db: Db, bookingId: string, mode: RepNoShowMode): Promise<Snapshot | null> {
  const [b] = await db<
    {
      status: Snapshot["booking"]["status"];
      start_at: Date;
      end_at: Date;
      created_at: Date;
      cancelled_at: Date | null;
      cancelled_by: string | null;
      flagged_reason: string | null;
      sf_lead_id: string | null;
      sf_lead_status: string | null;
      event_type_name: string;
      merchant_no_show: boolean;
      lead_job_open: boolean;
    }[]
  >`
    select b.status::text as status, b.start_at, b.end_at, b.created_at, b.cancelled_at, b.cancelled_by, b.flagged_reason,
           b.sf_lead_id, b.sf_lead_status, et.name as event_type_name,
           exists (
             select 1 from app.booking_no_shows m where m.booking_id = b.id and m.kind = 'merchant' and m.undone_at is null
           ) as merchant_no_show,
           exists (
             select 1 from app.jobs j
             where j.kind = 'sf_lead_create' and j.booking_id = b.id and j.status in ('pending', 'failed', 'running')
           ) as lead_job_open
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    where b.id = ${bookingId}
  `;
  if (!b) return null;
  const [p] = await db<{ user_id: string; active: boolean; assigned_at: Date | null; assignment: string | null; has_event: boolean }[]>`
    select bh.user_id, bh.active, bh.assigned_at, bh.assignment, (bh.graph_event_id is not null) as has_event
    from app.booking_hosts bh
    where bh.booking_id = ${bookingId} and bh.role = 'primary' and bh.reassigned_at is null
    order by bh.active desc, bh.assigned_at desc nulls last
    limit 1
  `;
  return {
    mode,
    booking: {
      status: b.status,
      startAt: b.start_at,
      endAt: b.end_at,
      createdAt: b.created_at,
      cancelledAt: b.cancelled_at,
      cancelledBy: b.cancelled_by,
      flaggedReason: b.flagged_reason,
    },
    merchantNoShow: b.merchant_no_show,
    primary: p ? { userId: p.user_id, active: p.active, assignedAt: p.assigned_at, assignment: p.assignment, hasOutlookEvent: p.has_event } : null,
    sfLeadId: b.sf_lead_id,
    sfLeadStatus: b.sf_lead_status,
    leadJobOpen: b.lead_job_open,
    eventTypeName: b.event_type_name,
  };
}

/** The rep as n8n resolves them, and whether they had time off over the meeting (A15). */
async function loadRep(db: Db, userId: string, s: Snapshot) {
  const [r] = await db<{ email: string; name: string; sf_user_id: string | null; time_off: boolean }[]>`
    select u.email, u.name, l.sf_user_id,
           exists (
             select 1 from app.time_off t
             where t.user_id = u.id and t.starts_at < ${s.booking.endAt} and t.ends_at > ${s.booking.startAt}
           ) as time_off
    from app.users u
    left join app.salesforce_user_links l on l.user_id = u.id
    where u.id = ${userId}
  `;
  return r ?? null;
}

function resultOf(check: Pick<CheckRow, "id" | "attempt">, f: { outcome: string; reason: string | null; mode: RepNoShowMode }, noShowId: string | null): RepNoShowCheckJobResult {
  return {
    checkId: check.id,
    attempt: check.attempt,
    outcome: f.outcome as RepNoShowCheckJobResult["outcome"],
    reason: f.reason as RepNoShowCheckJobResult["reason"],
    mode: f.mode,
    noShowId,
  };
}

async function noShowIdOf(db: Db, checkId: string): Promise<string | null> {
  const [r] = await db<{ id: string }[]>`select id from app.booking_no_shows where check_id = ${checkId} and kind = 'rep'`;
  return r?.id ?? null;
}

/** Step 12: re-check under the booking lock and record the outcome. */
async function finalize(sql: Sql, check: CheckRow, proposal: Proposal): Promise<RepNoShowCheckJobResult> {
  return (await sql.begin(async (tx) => {
    await tx`select 1 from app.bookings where id = ${check.booking_id} for update`;
    const locked = await loadCheck(tx, check.booking_id, check.attempt, true);
    if (!locked) throw new PermanentJobError("The rep no-show check row no longer exists");
    if (locked.outcome !== "pending") {
      return resultOf(locked, { outcome: locked.outcome, reason: locked.reason, mode: locked.mode ?? "off" }, await noShowIdOf(tx, locked.id));
    }
    const switches = await launchSwitchesIn(tx);
    const mode = switches.repNoShowMode;
    const snapshot = await loadSnapshot(tx, check.booking_id, mode);
    if (!snapshot) throw new PermanentJobError("The booking no longer exists");
    const pre = precheckBooking(snapshot);

    let final: Final;
    if (pre.kind === "final") {
      final = { outcome: pre.outcome, reason: pre.reason, repUserId: pre.repUserId, evidence: pre.evidence };
    } else if (proposal.kind === "precheck") {
      // The booking changed between the first look and the lock: start again.
      throw new DeferJobError("The booking changed while it was being checked", 1);
    } else if (proposal.kind === "lead") {
      final = { outcome: "not_evaluated", reason: proposal.reason, repUserId: pre.repUserId, evidence: proposal.evidence };
    } else if (proposal.repUserId !== pre.repUserId) {
      throw new DeferJobError("The primary host changed while the Lead was read", 60);
    } else {
      final = { outcome: proposal.decision.outcome, reason: proposal.decision.reason, repUserId: proposal.repUserId, evidence: proposal.evidence };
    }

    await tx`
      update app.rep_no_show_checks
      set outcome = ${final.outcome}, reason = ${final.reason}, evidence = ${tx.json(final.evidence as never)},
          checked_at = now(), rep_user_id = ${final.repUserId}, mode = ${mode}
      where id = ${locked.id}
    `;
    if (final.outcome !== "rep_no_show" || mode === "off" || !final.repUserId) return resultOf(locked, { ...final, mode }, null);
    const noShowId = await recordRepNoShow(tx, { check: locked, mode, repUserId: final.repUserId, snapshot, sfTask: switches.repNoShowSfTask });
    return resultOf(locked, { ...final, mode }, noShowId);
  })) as RepNoShowCheckJobResult;
}

/** The rep no-show row, its audit entry, the follow-up read and the notify side effects. */
async function recordRepNoShow(
  tx: Db,
  p: { check: CheckRow; mode: "record" | "notify"; repUserId: string; snapshot: Snapshot; sfTask: boolean },
): Promise<string> {
  const bookingId = p.check.booking_id;
  const inserted = await tx<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by, marked_by_role, source, mode, check_id)
    values (${bookingId}, 'rep', ${p.repUserId}, null, 'system', 'system', ${p.mode}, ${p.check.id})
    on conflict do nothing
    returning id
  `;
  // One rep row per booking ever (spec 6.1): a second decision keeps the first record.
  if (!inserted.length) {
    const [existing] = await tx<{ id: string }[]>`select id from app.booking_no_shows where booking_id = ${bookingId} and kind = 'rep'`;
    return existing.id;
  }
  const noShowId = inserted[0].id;
  const entry = { userId: p.repUserId, checkId: p.check.id, attempt: p.check.attempt };
  if (p.mode === "notify") {
    await writeBookingAudit(tx, { action: "booking.rep_no_show", bookingId, actorUserId: null, via: "system", after: { noShowId, ...entry } });
  } else {
    await writeAdminOnlyAudit(tx, { action: "rep_no_show.recorded", entityId: noShowId, actorUserId: null, via: "system", after: { bookingId, ...entry, mode: "record" } });
  }
  await enqueueRepNoShowFollowup(tx, { bookingId, checkId: p.check.id, runAt: new Date(p.check.due_at.getTime() + REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS) });

  if (p.mode === "notify") {
    await enqueue(tx, {
      kind: "slack_dm_send",
      payload: { template: "rep_no_show", bookingId, userId: p.repUserId, noShowId },
      idempotencyKey: `${bookingId}:rep_no_show_dm:${noShowId}`,
      bookingId,
    });
    const [rep] = await tx<{ name: string }[]>`select name from app.users where id = ${p.repUserId}`;
    const text = repNoShowAdminText({
      repName: rep?.name ?? "Unknown user",
      pageName: p.snapshot.eventTypeName,
      startAt: p.snapshot.booking.startAt,
      bookingUrl: `${env().APP_BASE_URL}/bookings/${bookingId}`,
    });
    await enqueue(tx, { kind: "slack_admin_alert", payload: { text }, idempotencyKey: repNoShowAdminPostKey(noShowId) });
    if (p.sfTask) await enqueueRepNoShowTask(tx, { bookingId, noShowId, action: "create" });
  }
  return noShowId;
}

/** The check could not be answered: the job used up its attempts or n8n refused the request. */
async function recordError(sql: Sql, check: CheckRow, repUserId: string, mode: RepNoShowMode): Promise<RepNoShowCheckJobResult> {
  await sql`
    update app.rep_no_show_checks
    set outcome = 'error', reason = ${REP_NO_SHOW_ERROR_REASON}, checked_at = now(), rep_user_id = ${repUserId}, mode = ${mode}
    where id = ${check.id} and outcome = 'pending'
  `;
  return resultOf(check, { outcome: "error", reason: REP_NO_SHOW_ERROR_REASON, mode }, null);
}

async function runCheck(job: JobRow, ctx: JobContext, deps: RepNoShowJobDeps) {
  const parsed = repNoShowCheckPayloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid rep_no_show_check payload");
  const { bookingId, attempt } = parsed.data;
  const sql = deps.sql ?? service();
  const now = deps.clock?.() ?? new Date();

  // 1.
  const check = await loadCheck(sql, bookingId, attempt);
  if (!check) return { result: { skipped: "check_not_found", attempt } };
  if (check.outcome !== "pending") {
    return { result: resultOf(check, { outcome: check.outcome, reason: check.reason, mode: check.mode ?? "off" }, await noShowIdOf(sql, check.id)) };
  }

  // 2 to 8.
  const { repNoShowMode } = await launchSwitches();
  const snapshot = await loadSnapshot(sql, bookingId, repNoShowMode);
  if (!snapshot) return { result: { skipped: "booking_not_found", attempt } };
  const pre = precheckBooking(snapshot);
  if (pre.kind === "final") return { result: await finalize(sql, check, { kind: "precheck" }) };

  // 9.
  const lead = leadReadiness({ sfLeadId: snapshot.sfLeadId, sfLeadStatus: snapshot.sfLeadStatus, leadJobOpen: snapshot.leadJobOpen, now, dueAt: check.due_at });
  if (lead.kind === "defer") throw new DeferJobError("Waiting for the booking's Lead job to finish", lead.seconds);
  if (lead.kind === "final") {
    return { result: await finalize(sql, check, { kind: "lead", reason: lead.reason, evidence: { leadStatus: snapshot.sfLeadStatus, leadJobOpen: snapshot.leadJobOpen } }) };
  }

  // 10.
  const rep = await loadRep(sql, pre.repUserId, snapshot);
  if (!rep) throw new PermanentJobError("The rep no longer exists");
  const outcome = await postLeadAction(
    leadStatusRequest({ bookingId, leadId: lead.leadId, start: snapshot.booking.startAt, rep: { email: rep.email, sfUserId: rep.sf_user_id }, attempt }),
    { fetch: deps.fetch, now: deps.now, timeoutMs: deps.timeoutMs, log: ctx.log },
  );
  if (!outcome.ok) {
    if (!outcome.transient || job.attempts >= job.max_attempts) {
      const result = await recordError(sql, check, pre.repUserId, repNoShowMode);
      throwLeadActionFailure(outcome, job, result);
    }
    throwLeadActionFailure(outcome, job);
  }

  // 11 and 12.
  const decision = decideRepNoShow({ start: snapshot.booking.startAt, due: check.due_at, rep: { sfUserId: rep.sf_user_id }, response: outcome.response });
  const evidence = { ...decision.evidence, ...pre.evidence, repTimeOff: rep.time_off };
  return { result: await finalize(sql, check, { kind: "decision", repUserId: pre.repUserId, decision, evidence }) };
}

async function storeLateAction(sql: Sql, checkId: string, lateAction: LateAction | null, unavailable: string | null): Promise<void> {
  const patch: Record<string, unknown> = { lateAction, lateActionCheckedAt: new Date().toISOString() };
  if (unavailable) patch.lateActionUnavailable = unavailable;
  await sql`update app.rep_no_show_checks set evidence = evidence || ${sql.json(patch as never)} where id = ${checkId}`;
}

async function runFollowup(job: JobRow, ctx: JobContext, deps: RepNoShowJobDeps) {
  const parsed = repNoShowFollowupPayloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid rep_no_show_followup payload");
  const { bookingId, checkId } = parsed.data;
  const sql = deps.sql ?? service();
  const [c] = await sql<
    { id: string; due_at: Date; rep_user_id: string | null; done: boolean; late_action: LateAction | null; start_at: Date; sf_lead_id: string | null }[]
  >`
    select c.id, c.due_at, c.rep_user_id, (c.evidence ? 'lateAction') as done, c.evidence -> 'lateAction' as late_action,
           b.start_at, b.sf_lead_id
    from app.rep_no_show_checks c
    join app.bookings b on b.id = c.booking_id
    where c.id = ${checkId} and c.booking_id = ${bookingId}
  `;
  if (!c || !c.rep_user_id) return { result: { checkId, lateAction: null, skipped: "check_not_found" } };
  if (c.done) return { result: { checkId, lateAction: c.late_action } satisfies RepNoShowFollowupJobResult };
  if ((await launchSwitches()).repNoShowMode === "off") return { result: { checkId, lateAction: null, skipped: "mode_off" } };

  const leadId = normalizeSalesforceId(c.sf_lead_id, "00Q");
  const [rep] = await sql<{ email: string; sf_user_id: string | null }[]>`
    select u.email, l.sf_user_id from app.users u left join app.salesforce_user_links l on l.user_id = u.id where u.id = ${c.rep_user_id}
  `;
  if (!leadId || !rep) {
    await storeLateAction(sql, c.id, null, "no_lead");
    return { result: { checkId, lateAction: null } satisfies RepNoShowFollowupJobResult };
  }
  const outcome = await postLeadAction(
    leadStatusRequest({ bookingId, leadId, start: c.start_at, rep: { email: rep.email, sfUserId: rep.sf_user_id }, checkId }),
    { fetch: deps.fetch, now: deps.now, timeoutMs: deps.timeoutMs, log: ctx.log },
  );
  if (!outcome.ok) throwLeadActionFailure(outcome, job);
  const r = outcome.response;
  const usable = r.status === "ok" && !r.truncated && !!r.changes;
  const lateAction = usable ? firstLateAction(r.changes, c.due_at) : null;
  await storeLateAction(sql, c.id, lateAction, usable ? null : r.status === "not_found" ? "lead_not_found" : "history_unavailable");
  return { result: { checkId, lateAction } satisfies RepNoShowFollowupJobResult };
}

export function createRepNoShowHandlers(deps: RepNoShowJobDeps = {}): Record<string, JobHandler> {
  return {
    rep_no_show_check: (job, ctx) => runCheck(job, ctx, deps),
    rep_no_show_followup: (job, ctx) => runFollowup(job, ctx, deps),
  };
}

/** Job handlers owned by the no-shows module. Keys are job kinds. */
export const repNoShowHandlers: Record<string, JobHandler> = createRepNoShowHandlers();
