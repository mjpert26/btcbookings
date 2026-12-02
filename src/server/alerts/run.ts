import "server-only";
import { service, type Sql, type Tx } from "@/server/db/client";
import { env } from "@/server/env";
import { enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import { integrationSettings } from "@/server/settings/integrations";
import { outlookJobHostId } from "@/server/graph/jobs";
import { brand } from "@/theme/brand";
import {
  formatAlertMessage,
  type BrokenConnectionAlert,
  type DeadJobAlert,
  type NewErrorAlert,
  type QueueSyncAlert,
  type StaleSyncAlert,
} from "@/server/alerts/format";
import {
  ALERT_LOOKBACK_HOURS,
  ALERT_STATE_RETENTION_DAYS,
  DELTA_KIND,
  DELTA_STALE_MS,
  OPEN_OR_SUCCEEDED,
  UNALERTED_DEAD_KINDS,
  laterOutlookJob,
  notCancelledReminder,
} from "@/server/alerts/rules";

/**
 * The alerts cron (/api/cron/alerts, every 10 minutes). Each run, in one transaction:
 *
 * 1. Finds conditions that are new since they were last reported: error log entries first
 *    seen recently, jobs that went dead (except reminders cancelled on purpose and failed
 *    alert posts), Outlook connections that turned broken, healthy connections whose delta
 *    sync has not succeeded for over an hour, and open queue-sync alerts (app.sync_alerts)
 *    raised recently.
 * 2. Records each in app.alert_state; only conditions recorded by this run are reported, so
 *    each is reported once even when runs overlap. While the admin channel or the bot token
 *    is not set, nothing is recorded, so the conditions of the lookback window are posted
 *    once Slack is set up.
 * 3. Enqueues one slack_admin_alert job with the message (when the admin channel and the bot
 *    token are set), a reconnect email to each host whose connection broke, and, for dead
 *    Outlook event jobs, the host_outlook_failed email to the host regardless of their
 *    notification setting (FB-08). The emails have idempotency keys, so a condition seen by
 *    several runs is emailed once.
 *
 * Dead delta syncs are reported once per mailbox and failure streak (see deadJobKey), and
 * not at all once a later sync of the mailbox has succeeded.
 *
 * A stale-sync entry is removed once the sync succeeds again, so a later stall is reported
 * again. Other entries are deleted after ALERT_STATE_RETENTION_DAYS.
 */

export type AlertTarget = { channel: string | null; slackConfigured: boolean };

/** Where alerts go: the SLACK_ADMIN_NOTIFY_CHANNEL and SLACK_BOT_TOKEN settings. */
export async function alertTarget(): Promise<AlertTarget> {
  const c = await integrationSettings();
  return { channel: c.SLACK_ADMIN_NOTIFY_CHANNEL || null, slackConfigured: Boolean(c.SLACK_BOT_TOKEN) };
}

export type AlertReport = {
  /** "busy": another run held the lock, so this one did nothing. */
  skipped: "busy" | null;
  errors: number;
  deadJobs: number;
  brokenConnections: number;
  staleSyncs: number;
  syncAlerts: number;
  hostNotices: number;
  reconnectEmails: number;
  /** A slack_admin_alert job was enqueued. */
  queued: boolean;
};

type Category = "error" | "job_dead" | "connection_broken" | "delta_stale" | "sync_alert";

/**
 * Records the keys in app.alert_state and returns those that were not recorded before. With
 * `record` false (Slack not set up) it only returns the keys not recorded yet.
 */
async function claim(tx: Tx, category: Category, keys: string[], record: boolean): Promise<Set<string>> {
  if (!keys.length) return new Set();
  if (!record) {
    const rows = await tx<{ key: string }[]>`
      select k as key from unnest(${keys}::text[]) as k
      where not exists (select 1 from app.alert_state s where s.key = k)
    `;
    return new Set(rows.map((r) => r.key));
  }
  const rows = await tx<{ key: string }[]>`
    insert into app.alert_state (key, category)
    select k, ${category}::text from unnest(${keys}::text[]) as k
    on conflict (key) do nothing
    returning key
  `;
  return new Set(rows.map((r) => r.key));
}

async function newErrors(tx: Tx, record: boolean): Promise<NewErrorAlert[]> {
  const rows = await tx<{ id: string; source: string; route: string | null; error_name: string; message: string }[]>`
    select e.id, e.source, e.route, e.error_name, e.message
    from app.error_log e
    where e.resolved_at is null and e.first_seen_at > now() - make_interval(hours => ${ALERT_LOOKBACK_HOURS})
    order by e.first_seen_at, e.id
    limit 200
  `;
  const fresh = await claim(tx, "error", rows.map((r) => `error:${r.id}`), record);
  return rows
    .filter((r) => fresh.has(`error:${r.id}`))
    .map((r) => ({ source: r.source, route: r.route, errorName: r.error_name, message: r.message }));
}

type DeadRow = {
  id: string;
  kind: string;
  attempts: number;
  last_error: string | null;
  booking_id: string | null;
  payload: Record<string, unknown>;
  user_id: string | null;
  user_name: string | null;
  /** Last successful sync of the mailbox of a graph_delta_sync job. */
  last_synced_at: Date | null;
};

/**
 * Alert key of a dead job. A dead delta sync is keyed by mailbox and by the mailbox's last
 * successful sync, so a mailbox whose syncs keep dying (a new job every 15 minutes) is
 * reported once per failure streak instead of once per job. Other jobs are keyed by id and
 * attempts, so a retried job that dies again is reported again.
 */
function deadJobKey(r: DeadRow): string {
  if (r.kind === DELTA_KIND && r.user_id) return `job_dead:delta:${r.user_id}:${r.last_synced_at?.getTime() ?? "never"}`;
  return `job_dead:${r.id}:${r.attempts}`;
}

/**
 * Dead jobs not reported before. A delta sync that died before a later sync of the same
 * mailbox succeeded has recovered and is left out.
 */
async function newDeadJobs(tx: Tx, record: boolean): Promise<DeadRow[]> {
  const rows = await tx<DeadRow[]>`
    select j.id, j.kind, j.attempts, j.last_error, j.booking_id, j.payload, u.id as user_id, u.name as user_name,
           cc.last_synced_at
    from app.jobs j
    left join app.users u on j.kind = ${DELTA_KIND} and u.id::text = j.payload ->> 'userId'
    left join app.calendar_connections cc on cc.user_id = u.id
    where j.status = 'dead' and j.updated_at > now() - make_interval(hours => ${ALERT_LOOKBACK_HOURS})
      and not (j.kind = any(${[...UNALERTED_DEAD_KINDS]}::text[]))
      and ${notCancelledReminder(tx)}
      and not (j.kind = ${DELTA_KIND} and cc.last_synced_at is not null and cc.last_synced_at > j.updated_at)
    order by j.updated_at, j.id
    limit 1000
  `;
  const fresh = await claim(tx, "job_dead", [...new Set(rows.map(deadJobKey))], record);
  return rows.filter((r) => fresh.has(deadJobKey(r)));
}

/**
 * FB-08: emails the host of a dead Outlook event job the host_outlook_failed alert, whatever
 * their notification setting, so they know their calendar is wrong. What failed:
 * - create: a dead upsert on a live booking whose primary host has no Outlook event stored;
 * - update: a dead upsert on a live booking whose primary host has an event (it may show old
 *   details, for example after a co-host change);
 * - remove: a dead delete, when the booking was cancelled or rescheduled, or the host was
 *   removed from a booking that goes ahead (the meeting is still on their calendar).
 * Nothing is sent for bookings that have ended or hosts who are no longer active users, or
 * when a later job of the same kind for the booking (and host) has succeeded or is still open:
 * the calendar was repaired, or that job's own death is reported. One email per booking,
 * operation and host. Returns whether an email was enqueued.
 */
async function notifyHost(tx: Tx, job: DeadRow): Promise<boolean> {
  if (!job.booking_id || (job.kind !== "graph_event_upsert" && job.kind !== "graph_event_delete")) return false;
  const hostId = await outlookJobHostId(tx, job);
  if (!hostId) return false;
  const [later] = await tx<{ yes: boolean }[]>`select ${laterOutlookJob(tx, OPEN_OR_SUCCEEDED)} as yes from app.jobs j where j.id = ${job.id}`;
  if (later?.yes) return false;
  const [b] = await tx<{ status: string; upcoming: boolean; host_active: boolean; on_booking: boolean; has_event: boolean }[]>`
    select b.status, b.end_at > now() as upcoming, u.is_active as host_active,
           coalesce(bh.active, false) as on_booking, (bh.graph_event_id is not null) as has_event
    from app.bookings b
    join app.users u on u.id = ${hostId}
    left join app.booking_hosts bh on bh.booking_id = b.id and bh.user_id = u.id
    where b.id = ${job.booking_id}
  `;
  if (!b || !b.upcoming || !b.host_active) return false;
  const live = b.status === "confirmed" || b.status === "flagged";
  let operation: "create" | "update" | "remove";
  if (job.kind === "graph_event_upsert") {
    if (!live) return false;
    operation = b.has_event ? "update" : "create";
  } else {
    // A delete for a host who is again an active host of a live booking no longer applies.
    if (live && b.on_booking) return false;
    operation = "remove";
  }
  const payload: JobPayloads["email_send"] = {
    template: "host_outlook_failed",
    bookingId: job.booking_id,
    recipient: { userId: hostId },
    outlook: { operation, jobId: job.id },
  };
  const id = await enqueue(tx, {
    kind: "email_send",
    payload,
    idempotencyKey: `${job.booking_id}:host_notice:outlook_${operation}_failed:${hostId}`,
    bookingId: job.booking_id,
  });
  return id !== null;
}

type BrokenRow = { user_id: string; name: string; slug: string; broken_at: Date; last_error: string | null };

async function newBrokenConnections(tx: Tx, record: boolean): Promise<BrokenRow[]> {
  const rows = await tx<BrokenRow[]>`
    select cc.user_id, u.name, u.slug, cc.broken_at, cc.last_error
    from app.calendar_connections cc join app.users u on u.id = cc.user_id and u.is_active
    where cc.status = 'broken' and cc.broken_at > now() - make_interval(hours => ${ALERT_LOOKBACK_HOURS})
    order by cc.broken_at, cc.user_id
    limit 200
  `;
  const key = (r: BrokenRow) => `connection_broken:${r.user_id}:${r.broken_at.getTime()}`;
  const fresh = await claim(tx, "connection_broken", rows.map(key), record);
  return rows.filter((r) => fresh.has(key(r)));
}

type StaleRow = { user_id: string; name: string; slug: string; last_synced_at: Date | null };

/**
 * Healthy connections of active users with no successful sync for DELTA_STALE_MS. The time
 * since the connection became healthy (status_changed_at) also counts as a sync, so a
 * reconnected calendar is not reported before its first sync is due.
 */
async function newStaleSyncs(tx: Tx, record: boolean): Promise<StaleRow[]> {
  const rows = await tx<StaleRow[]>`
    select cc.user_id, u.name, u.slug, cc.last_synced_at
    from app.calendar_connections cc join app.users u on u.id = cc.user_id and u.is_active
    where cc.status = 'healthy'
      and greatest(cc.last_synced_at, coalesce(cc.status_changed_at, cc.created_at))
          < now() - make_interval(secs => ${DELTA_STALE_MS / 1000})
    order by cc.last_synced_at nulls first, cc.user_id
  `;
  const keys = rows.map((r) => `delta_stale:${r.user_id}`);
  // A connection that synced again (or is no longer healthy) is reported again if it stalls later.
  await tx`delete from app.alert_state where category = 'delta_stale' and not (key = any(${keys}::text[]))`;
  const fresh = await claim(tx, "delta_stale", keys, record);
  return rows.filter((r) => fresh.has(`delta_stale:${r.user_id}`));
}

type SyncAlertRow = { id: string; kind: string; team_id: string | null; team_name: string | null; detail: Record<string, unknown> };

/**
 * Open queue-sync alerts (app.sync_alerts) raised within the lookback and not reported
 * before, keyed by alert id. An open alert whose detail is refreshed keeps its id and is not
 * reported again; one raised after the previous was resolved is new. Alerts resolved before
 * the run are left out.
 */
async function newSyncAlerts(tx: Tx, record: boolean): Promise<SyncAlertRow[]> {
  const rows = await tx<SyncAlertRow[]>`
    select a.id, a.kind, a.team_id, t.name as team_name, a.detail
    from app.sync_alerts a left join app.teams t on t.id = a.team_id
    where a.resolved_at is null and a.created_at > now() - make_interval(hours => ${ALERT_LOOKBACK_HOURS})
    order by a.created_at, a.id
    limit 200
  `;
  const fresh = await claim(tx, "sync_alert", rows.map((r) => `sync_alert:${r.id}`), record);
  return rows.filter((r) => fresh.has(`sync_alert:${r.id}`));
}

const EMPTY: AlertReport = {
  skipped: null,
  errors: 0,
  deadJobs: 0,
  brokenConnections: 0,
  staleSyncs: 0,
  syncAlerts: 0,
  hostNotices: 0,
  reconnectEmails: 0,
  queued: false,
};

export async function runAlerts(opts: { sql?: Sql; target?: AlertTarget } = {}): Promise<AlertReport> {
  const sql = opts.sql ?? service();
  const target = opts.target ?? (await alertTarget());
  return (await sql.begin(async (tx) => {
    const [lock] = await tx<{ ok: boolean }[]>`select pg_try_advisory_xact_lock(hashtextextended('alerts:run', 0)) as ok`;
    if (!lock.ok) return { ...EMPTY, skipped: "busy" };

    await tx`
      delete from app.alert_state
      where category <> 'delta_stale' and created_at < now() - make_interval(days => ${ALERT_STATE_RETENTION_DAYS})
    `;

    const record = Boolean(target.channel && target.slackConfigured);
    const errors = await newErrors(tx, record);
    const deadRows = await newDeadJobs(tx, record);
    const broken = await newBrokenConnections(tx, record);
    const stale = await newStaleSyncs(tx, record);
    const syncRows = await newSyncAlerts(tx, record);

    const deadJobs: DeadJobAlert[] = [];
    let hostNotices = 0;
    for (const r of deadRows) {
      const hostEmailed = await notifyHost(tx, r);
      if (hostEmailed) hostNotices++;
      deadJobs.push({
        jobId: r.id,
        kind: r.kind,
        lastError: r.last_error,
        bookingId: r.booking_id,
        userId: r.user_id,
        userName: r.user_name,
        hostEmailed,
      });
    }

    const brokenConnections: BrokenConnectionAlert[] = [];
    let reconnectEmails = 0;
    for (const r of broken) {
      const payload: JobPayloads["outlook_reconnect_email"] = { userId: r.user_id };
      const id = await enqueue(tx, {
        kind: "outlook_reconnect_email",
        payload,
        idempotencyKey: `${r.user_id}:${r.broken_at.getTime()}`,
      });
      if (id) reconnectEmails++;
      brokenConnections.push({ userName: r.name, slug: r.slug, reason: r.last_error, emailed: id !== null });
    }

    const staleSyncs: StaleSyncAlert[] = stale.map((r) => ({ userName: r.name, slug: r.slug, lastSyncedAt: r.last_synced_at }));
    const syncAlerts: QueueSyncAlert[] = syncRows.map((r) => ({ kind: r.kind, teamId: r.team_id, teamName: r.team_name, detail: r.detail }));
    const [{ now }] = await tx<{ now: Date }[]>`select now() as now`;
    const text = formatAlertMessage(
      { errors, deadJobs, brokenConnections, staleSyncs, syncAlerts },
      { baseUrl: env().APP_BASE_URL, productName: brand.productName, now },
    );

    let queued = false;
    if (text && record) {
      const payload: JobPayloads["slack_admin_alert"] = { text };
      queued = (await enqueue(tx, { kind: "slack_admin_alert", payload })) !== null;
    }
    return {
      skipped: null,
      errors: errors.length,
      deadJobs: deadJobs.length,
      brokenConnections: brokenConnections.length,
      staleSyncs: staleSyncs.length,
      syncAlerts: syncAlerts.length,
      hostNotices,
      reconnectEmails,
      queued,
    };
  })) as AlertReport;
}
