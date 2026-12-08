import "server-only";
import { service, type Db } from "@/server/db/client";
import { breakerStates, type BreakerName } from "@/server/salesforce/circuit-breaker";
import { ownerChangesNotApplied } from "@/server/salesforce/admin";
import { notCancelledReminder, RETRYABLE_DEAD_KINDS } from "@/server/alerts/rules";

export type AdminCounts = {
  /** app.sync_alerts with resolved_at null. */
  openSyncAlerts: number;
  /** Salesforce lead jobs (app.sf_lead_jobs) that exhausted their attempts. */
  deadSfLeadJobs: number;
  /** Lead jobs that failed and will retry. */
  failedSfLeadJobs: number;
  /** app.team_slack_channels whose health is anything but 'ok' (unknown, bot_not_in_channel, error). */
  slackChannelIssues: number;
  /** Active users whose app.calendar_connections row is 'broken' (revoked or expired consent). */
  brokenOutlookConnections: number;
};

/**
 * Counts for the admin overview. Run as an admin under withUser: every table read here has
 * an admin SELECT policy, and app.sf_lead_jobs is a security-invoker view over app.jobs.
 */
export async function loadAdminCounts(db: Db): Promise<AdminCounts> {
  const [c] = await db<AdminCounts[]>`
    select
      (select count(*)::int from app.sync_alerts where resolved_at is null) as "openSyncAlerts",
      (select count(*)::int from app.sf_lead_jobs where status = 'dead') as "deadSfLeadJobs",
      (select count(*)::int from app.sf_lead_jobs where status = 'failed') as "failedSfLeadJobs",
      (select count(*)::int from app.team_slack_channels where health <> 'ok') as "slackChannelIssues",
      (select count(*)::int from app.calendar_connections cc join app.users u on u.id = cc.user_id and u.is_active
         where cc.status = 'broken') as "brokenOutlookConnections"
  `;
  return c;
}

/** Days of dead jobs counted and listed on the admin overview. */
export const DEAD_JOB_DAYS = 7;

export type DeadJobCount = { kind: string; dead: number };

/**
 * Dead jobs per kind that died in the last DEAD_JOB_DAYS, most first. Reminders cancelled on
 * purpose (booking cancelled, host removed) did not fail and are not counted. Run as an admin
 * under withUser.
 */
export async function loadDeadJobCounts(db: Db): Promise<DeadJobCount[]> {
  return db<DeadJobCount[]>`
    select j.kind, count(*)::int as dead
    from app.jobs j
    where j.status = 'dead' and j.updated_at > now() - make_interval(days => ${DEAD_JOB_DAYS})
      and ${notCancelledReminder(db)}
    group by j.kind
    order by dead desc, j.kind
  `;
}

export type RetryableDeadJob = {
  id: string;
  kind: string;
  template: string | null;
  bookingId: string | null;
  inviteeName: string | null;
  attempts: number;
  lastError: string | null;
  deadAt: Date;
};

/**
 * Dead jobs of the kinds the overview can retry (RETRYABLE_DEAD_KINDS) that died in the
 * last DEAD_JOB_DAYS, newest first. An Outlook upsert is left out once a newer upsert job
 * exists for its booking (the reconcile cron or an earlier retry queued one). An Outlook
 * removal is left out while its host is an active host of the live booking again
 * (app.outlook_delete_superseded). Run as an admin under withUser.
 */
export async function listRetryableDeadJobs(db: Db, limit = 25): Promise<RetryableDeadJob[]> {
  return db<RetryableDeadJob[]>`
    select j.id, j.kind, j.payload ->> 'template' as template, j.booking_id as "bookingId",
           b.invitee_name as "inviteeName", j.attempts, j.last_error as "lastError", j.updated_at as "deadAt"
    from app.jobs j
    left join app.bookings b on b.id = j.booking_id
    where j.status = 'dead' and j.updated_at > now() - make_interval(days => ${DEAD_JOB_DAYS})
      and j.kind = any(${[...RETRYABLE_DEAD_KINDS]}::text[])
      and ${notCancelledReminder(db)}
      and not (
        j.kind = 'graph_event_upsert' and exists (
          select 1 from app.jobs n
          where n.kind = 'graph_event_upsert' and n.booking_id = j.booking_id and n.created_at > j.created_at
        )
      )
      and not (
        j.kind = 'graph_event_delete'
        and app.outlook_delete_superseded(j.booking_id, app.try_uuid(j.payload ->> 'userId'))
      )
    order by j.updated_at desc, j.id
    limit ${limit}
  `;
}

/** What each Salesforce lane breaker pauses, as the admin pages say it. */
export const BREAKER_LABELS: Record<BreakerName, string> = {
  n8n_lead_create: "Lead create jobs",
  n8n_lead_actions: "Lead Actions jobs (owner sync and rep no-shows)",
};

export type LanePause = { name: BreakerName; label: string; openUntil: Date };

/**
 * Salesforce lane breakers that are open now ("Salesforce jobs paused until <time>", spec
 * section 7). app.circuit_breakers has no app_user grants, so this reads on the service
 * connection; call it only on pages that are already limited to admins.
 */
export async function salesforceLanePauses(db: Db = service()): Promise<LanePause[]> {
  const now = Date.now();
  return (await breakerStates(db))
    .filter((b) => b.openUntil && b.openUntil.getTime() > now)
    .map((b) => ({ name: b.name, label: BREAKER_LABELS[b.name], openUntil: b.openUntil! }));
}

export type SalesforceLaneCounts = {
  /** Dead jobs of the Salesforce lane kinds other than sf_lead_create (owner sync, rep no-show check, follow-up and Task). */
  deadLaneJobs: number;
  /** Jobs of those kinds that failed and will retry. */
  failedLaneJobs: number;
  /** "Salesforce owner changes not applied, last 7 days" (spec 3.3; ownerChangesNotApplied). */
  ownerNotApplied: number;
};

/**
 * Counts of the new Salesforce lane kinds for the admin overview. Lead create jobs keep their
 * own card (loadAdminCounts). Run as an admin under withUser: app.sf_jobs follows the jobs' RLS.
 */
export async function loadSalesforceLaneCounts(db: Db): Promise<SalesforceLaneCounts> {
  const [c] = await db<{ dead: number; failed: number }[]>`
    select count(*) filter (where status = 'dead')::int as dead, count(*) filter (where status = 'failed')::int as failed
    from app.sf_jobs where kind <> 'sf_lead_create' and status in ('dead', 'failed')
  `;
  return { deadLaneJobs: c.dead, failedLaneJobs: c.failed, ownerNotApplied: (await ownerChangesNotApplied(db)).total };
}
