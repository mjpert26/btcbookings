import type { Db } from "@/server/db/client";
import { REMINDER_JOB_KINDS } from "@/server/jobs/kinds";

/**
 * Rules shared by the alerts cron, the Admin overview and the retry action. Nothing here
 * runs a query, so the rules are unit tested directly.
 */

/** Dead jobs of these kinds can be retried from the Admin overview (app.retry_dead_job). */
export const RETRYABLE_DEAD_KINDS = ["graph_event_upsert", "graph_event_delete", "email_send"] as const;

/**
 * last_error values that cancelPendingReminders() (booking/side-effects.ts) writes when it
 * ends reminder jobs on purpose because the booking was cancelled or the host was removed.
 * Those jobs are dead but did not fail, so they are not alerted, counted or retried.
 */
export const CANCELLED_REMINDER_ERRORS = ["booking cancelled", "host removed"] as const;

/** Dead jobs of these kinds are not alerted: a failed alert post cannot be posted either. */
export const UNALERTED_DEAD_KINDS = ["slack_admin_alert"] as const;

/** Delta sync deaths are reported as one line per alert message. */
export const DELTA_KIND = "graph_delta_sync";

/** A healthy connection without a successful delta sync for this long is reported as stale. */
export const DELTA_STALE_MS = 60 * 60_000;

/**
 * How far back the cron looks for new errors, dead jobs and broken connections. Each
 * condition is reported once (app.alert_state), so the window only needs to be longer than
 * the gap between runs; it also limits what the first run after deploy reports.
 */
export const ALERT_LOOKBACK_HOURS = 24;

/** Rows of app.alert_state for one-off conditions are kept this long (longer than the lookback). */
export const ALERT_STATE_RETENTION_DAYS = 8;

export function isCancelledReminder(kind: string, lastError: string | null): boolean {
  return (
    (REMINDER_JOB_KINDS as readonly string[]).includes(kind) &&
    lastError !== null &&
    (CANCELLED_REMINDER_ERRORS as readonly string[]).includes(lastError)
  );
}

/** Job statuses of an Outlook job that is still open or has succeeded. */
export const OPEN_OR_SUCCEEDED = ["pending", "running", "failed", "succeeded"] as const;

/**
 * SQL condition on an Outlook event job aliased `j`: a later job of the same kind for the same
 * booking (for a delete, also for the same host) has one of `statuses`. A dead job with a later
 * job that succeeded no longer describes the calendar (for example the reconcile cron
 * re-queued the upsert and it created the event); with a later job still open, that job's own
 * outcome is what counts.
 */
export function laterOutlookJob(db: Db, statuses: readonly string[]) {
  return db`exists (
    select 1 from app.jobs n
    where n.kind = j.kind and n.booking_id = j.booking_id and n.created_at > j.created_at
      and n.status::text = any(${[...statuses]}::text[])
      and (j.kind <> 'graph_event_delete' or n.payload ->> 'userId' = j.payload ->> 'userId')
  )`;
}

/** SQL condition on app.jobs aliased `j`: false for reminders that were cancelled on purpose. */
export function notCancelledReminder(db: Db) {
  return db`not (j.kind = any(${[...REMINDER_JOB_KINDS]}::text[]) and coalesce(j.last_error, '') = any(${[...CANCELLED_REMINDER_ERRORS]}::text[]))`;
}
