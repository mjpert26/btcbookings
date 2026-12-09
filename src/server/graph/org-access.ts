import "server-only";
import { randomUUID } from "node:crypto";
import { actorId, service, serviceTx, withUser, type Db, type DbActor } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { integrationSettings } from "@/server/settings/integrations";
import { enqueue } from "@/server/jobs/queue";
import { activatePendingMemberships } from "@/server/auth/login";
import { GraphClient, GraphError } from "@/server/graph/client";
import { appTokenProvider, AppTokenError, type AppTokenStatus } from "@/server/graph/app-token";
import { enqueueDeltaSync } from "@/server/graph/delta";

/**
 * Outlook organization connection (docs/outlook-org-connection-admin-steps.md).
 *
 * With OUTLOOK_ORG_CONNECTION on, a user without a healthy delegated connection is served
 * through the app-only token (src/server/graph/app-token.ts) when their mailbox is known to be
 * accessible: app.org_calendar_access.status = 'ok'. The status is set by the probe job
 * (org_calendar_check: the cron every 6 hours for stale rows, and the "Check organization
 * calendar access" button for every user) and set to 'denied' whenever Graph refuses a request
 * on the org path. A denied mailbox is probed again after DENIED_RECHECK_MS.
 *
 * Every "can this user be booked" check uses calendarAccessFor() in TypeScript or
 * app.calendar_connected(user, org_on) in SQL, with org_on from outlookOrgConnectionOn().
 */
export type CalendarAccess = "delegated" | "org" | "none";
export type OrgStatus = "ok" | "denied" | "unknown";

/** A denied mailbox is probed again after this long. */
export const DENIED_RECHECK_MS = 6 * 3600_000;
/** An accessible mailbox is probed again after this long. */
export const OK_RECHECK_MS = 24 * 3600_000;
/** Mailboxes probed at once. */
const PROBE_CONCURRENCY = 5;

/**
 * Whether the switch is on (Admin > Settings, else Vercel; unset is off). When the panel
 * cannot be read, integrationSettings() already resolves to the last values read or the
 * Vercel value, which is used as is: this only decides who is offered as a host.
 */
export async function outlookOrgConnectionOn(): Promise<boolean> {
  try {
    const cfg = await integrationSettings();
    return cfg.OUTLOOK_ORG_CONNECTION?.trim().toLowerCase() === "on";
  } catch {
    return false;
  }
}

/** The mailbox identifier for Graph /users/{id}: the Entra object id when known, else the email (UPN). */
function mailboxOf(row: { entra_oid: string | null; email: string }): string {
  return row.entra_oid || row.email;
}

/** How the app reaches the user's calendar. A healthy delegated connection always wins. */
export async function calendarAccessFor(userId: string, db: Db = service(), orgOn?: boolean): Promise<CalendarAccess> {
  const on = orgOn ?? (await outlookOrgConnectionOn());
  const [row] = await db<{ delegated: boolean; org: boolean }[]>`
    select exists (select 1 from app.calendar_connections where user_id = ${userId} and status = 'healthy') as delegated,
           exists (
             select 1 from app.org_calendar_access o join app.users u on u.id = o.user_id
             where o.user_id = ${userId} and o.status = 'ok' and u.is_active
           ) as org
  `;
  if (row?.delegated) return "delegated";
  if (on && row?.org) return "org";
  return "none";
}

/** The mailbox to use on the org path, or null when the switch is off or the mailbox is not known to be accessible. */
export async function orgMailboxFor(userId: string): Promise<string | null> {
  if (!(await outlookOrgConnectionOn())) return null;
  const [row] = await service()<{ entra_oid: string | null; email: string }[]>`
    select u.entra_oid, u.email::text as email
    from app.org_calendar_access o join app.users u on u.id = o.user_id
    where o.user_id = ${userId} and o.status = 'ok' and u.is_active
  `;
  return row ? mailboxOf(row) : null;
}

/** Records that Graph refused the org path for the user's mailbox. */
export async function markOrgDenied(userId: string, code: string | null): Promise<void> {
  await service()`
    insert into app.org_calendar_access (user_id, status, checked_at, last_error)
    values (${userId}, 'denied', now(), ${(code ?? "access_denied").slice(0, 300)})
    on conflict (user_id) do update set status = 'denied', checked_at = now(), last_error = excluded.last_error
  `;
}

export type ProbeOutcome = { status: OrgStatus; error: string | null };

/**
 * One cheap read of the mailbox's calendar with the app-only token
 * (GET /users/{mailbox}/calendar?$select=id). 403 and 404 mean the app may not use it.
 * Token failures (AppTokenError, or 401 after a refresh) are thrown: they are not about the
 * mailbox, so no status is recorded.
 */
export async function probeMailbox(userId: string, mailbox: string): Promise<ProbeOutcome> {
  const client = new GraphClient(userId, { kind: "org", mailbox });
  try {
    await client.get("/me/calendar?$select=id", { maxRetries: 1, timeoutMs: 10_000, orgDeniedMarks: false });
    return { status: "ok", error: null };
  } catch (err) {
    if (err instanceof AppTokenError) throw err;
    if (err instanceof GraphError) {
      if (err.status === 401) throw err;
      // 403 (outside the allowed group, or no permission) and 404 (no such mailbox).
      if (err.status === 403 || err.status === 404) {
        return { status: "denied", error: err.code ?? `http_${err.status}` };
      }
      return { status: "unknown", error: err.code ?? `http_${err.status}` };
    }
    return { status: "unknown", error: err instanceof Error ? err.name : "error" };
  }
}

export type CheckScope = "all" | "stale";
export type CheckReport = { checked: number; ok: number; denied: number; unknown: number; becameOk: number };

/**
 * Probes active users' mailboxes and stores the result. "all" probes every active user;
 * "stale" probes users never checked, unknown, ok for longer than OK_RECHECK_MS or denied
 * for longer than DENIED_RECHECK_MS. A user who becomes ok while the switch is on has their
 * pending team memberships activated and a delta sync queued, so their busy times are cached
 * before they are offered.
 */
export async function runOrgCalendarCheck(scope: CheckScope, now = new Date()): Promise<CheckReport> {
  const sql = service();
  const users = await sql<{ id: string; email: string; entra_oid: string | null; status: OrgStatus | null }[]>`
    select u.id, u.email::text as email, u.entra_oid, o.status
    from app.users u left join app.org_calendar_access o on o.user_id = u.id
    where u.is_active
      and (
        ${scope === "all"}::boolean
        or o.user_id is null or o.status = 'unknown' or o.checked_at is null
        or (o.status = 'ok' and o.checked_at < ${new Date(now.getTime() - OK_RECHECK_MS)})
        or (o.status = 'denied' and o.checked_at < ${new Date(now.getTime() - DENIED_RECHECK_MS)})
      )
    order by u.id
  `;
  const report: CheckReport = { checked: 0, ok: 0, denied: 0, unknown: 0, becameOk: 0 };
  if (users.length === 0) return report;
  // Fails the whole run (and leaves every status as it was) when no token can be obtained.
  await appTokenProvider().getToken();
  const orgOn = await outlookOrgConnectionOn();

  let next = 0;
  const worker = async () => {
    while (next < users.length) {
      const u = users[next++];
      const outcome = await probeMailbox(u.id, mailboxOf(u));
      report.checked++;
      report[outcome.status]++;
      const becameOk = outcome.status === "ok" && u.status !== "ok";
      if (becameOk) report.becameOk++;
      await serviceTx(async (tx) => {
        await tx`
          insert into app.org_calendar_access (user_id, status, checked_at, last_error)
          values (${u.id}, ${outcome.status}, now(), ${outcome.error})
          on conflict (user_id) do update set status = excluded.status, checked_at = now(), last_error = excluded.last_error
        `;
        if (outcome.status === "ok" && orgOn) {
          await activatePendingMemberships(tx, u.id, u.email, "outlook_org_connection");
          if (becameOk) await enqueueDeltaSync(tx, u.id, { key: `org-ok:${now.getTime()}` });
        }
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(PROBE_CONCURRENCY, users.length) }, worker));
  return report;
}

/** How often the cron enqueues a "stale" check. */
export const ORG_CHECK_INTERVAL_MS = 6 * 3600_000;

/**
 * Enqueues an org_calendar_check job. `key` makes it idempotent (one per cron window, or one
 * per button press). Returns the job id, or null when an identical job exists.
 */
export async function enqueueOrgCalendarCheck(db: Db, scope: CheckScope, key: string): Promise<string | null> {
  return enqueue(db, { kind: "org_calendar_check", payload: { scope }, idempotencyKey: `org_calendar_check:${key}` });
}

/** For the cron: a "stale" check once per ORG_CHECK_INTERVAL_MS, only while the switch is on. */
export async function enqueuePeriodicOrgCheck(now = Date.now()): Promise<boolean> {
  if (!(await outlookOrgConnectionOn())) return false;
  return (await enqueueOrgCalendarCheck(service(), "stale", `periodic:${Math.floor(now / ORG_CHECK_INTERVAL_MS)}`)) !== null;
}

export type OrgConnectionSummary = {
  switchOn: boolean;
  token: AppTokenStatus;
  /** Application permissions in the cached app-only token, or null when none is cached. */
  tokenRoles: string[] | null;
  counts: Record<OrgStatus, number>;
  /** Active users with no row yet count as unknown. */
  lastCheckedAt: Date | null;
  /** Active users with a healthy delegated connection. */
  delegated: number;
  /** The latest org_calendar_check job, if any. */
  lastJob: { status: string; updatedAt: Date; result: Record<string, unknown> | null; lastError: string | null } | null;
};

/**
 * The Admin > Settings health card. Requests a token (from the cache when one is valid) so
 * the card shows whether the token endpoint accepts the app's credentials. Never returns a
 * token or secret.
 */
export async function orgConnectionSummary(): Promise<OrgConnectionSummary> {
  const sql = service();
  const switchOn = await outlookOrgConnectionOn();
  const provider = appTokenProvider();
  try {
    await provider.getToken();
  } catch {
    // Reported through lastStatus().
  }
  const rows = await sql<{ status: OrgStatus; n: number }[]>`
    select coalesce(o.status, 'unknown') as status, count(*)::int as n
    from app.users u left join app.org_calendar_access o on o.user_id = u.id
    where u.is_active
    group by 1
  `;
  const counts: Record<OrgStatus, number> = { ok: 0, denied: 0, unknown: 0 };
  for (const r of rows) counts[r.status] = r.n;
  const [meta] = await sql<{ last_checked_at: Date | null; delegated: number }[]>`
    select (select max(checked_at) from app.org_calendar_access) as last_checked_at,
           (select count(*)::int from app.calendar_connections cc join app.users u on u.id = cc.user_id and u.is_active
             where cc.status = 'healthy') as delegated
  `;
  const [job] = await sql<{ status: string; updated_at: Date; result: Record<string, unknown> | null; last_error: string | null }[]>`
    select status, updated_at, result, last_error from app.jobs where kind = 'org_calendar_check'
    order by created_at desc limit 1
  `;
  return {
    switchOn,
    token: provider.lastStatus(),
    tokenRoles: provider.cachedRoles(),
    counts,
    lastCheckedAt: meta?.last_checked_at ?? null,
    delegated: meta?.delegated ?? 0,
    lastJob: job ? { status: job.status, updatedAt: job.updated_at, result: job.result, lastError: job.last_error } : null,
  };
}

/**
 * Whether the user's calendar can be used for bookings (app.calendar_connected): a healthy
 * delegated connection, or the Outlook organization connection once their mailbox is
 * accessible and has been synced.
 */
export async function isCalendarConnected(userId: string, db: Db = service()): Promise<boolean> {
  const orgOn = await outlookOrgConnectionOn();
  const [row] = await db<{ ok: boolean }[]>`select app.calendar_connected(${userId}::uuid, ${orgOn}) as ok`;
  return Boolean(row?.ok);
}

export class OrgCheckForbiddenError extends Error {
  constructor() {
    super("Only admins can check organization calendar access.");
    this.name = "OrgCheckForbiddenError";
  }
}

/**
 * The "Check organization calendar access" button: queues a probe of every active user's
 * mailbox and records the request in the audit log, in the same transaction. The admin check
 * runs under the actor's row-level security first, then again in the service transaction that
 * enqueues (app_user cannot insert jobs). Returns the job id.
 */
export async function requestOrgCalendarCheck(actor: DbActor): Promise<string> {
  await withUser(actor, async (tx) => {
    const [r] = await tx<{ ok: boolean }[]>`select app.is_admin() as ok`;
    if (!r?.ok) throw new OrgCheckForbiddenError();
  });
  const userId = actorId(actor);
  const impersonatorId = typeof actor === "string" ? "" : (actor.impersonator?.id ?? "");
  return serviceTx(async (tx) => {
    await tx`select set_config('app.impersonator_id', ${impersonatorId}, true)`;
    const [me] = await tx<{ ok: boolean }[]>`select (role = 'admin' and is_active) as ok from app.users where id = ${userId}`;
    if (!me?.ok) throw new OrgCheckForbiddenError();
    const jobId = await enqueueOrgCalendarCheck(tx, "all", `admin:${randomUUID()}`);
    if (!jobId) throw new Error("The organization calendar check was not queued");
    await writeAudit(tx, {
      actorUserId: userId,
      action: "settings.org_calendar_check",
      entityType: "integration_setting",
      entityId: "OUTLOOK_ORG_CONNECTION",
      after: { jobId, scope: "all" },
    });
    return jobId;
  });
}
