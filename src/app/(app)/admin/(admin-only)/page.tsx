import type { Metadata } from "next";
import Link from "next/link";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card, CardHeader } from "@/components/ui/Card";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import StatCard from "@/components/reactbits/StatCard";
import { ButtonLink } from "@/components/ui/Button";
import { ActionButton } from "@/components/app/ActionButton";
import {
  DEAD_JOB_DAYS,
  listRetryableDeadJobs,
  loadAdminCounts,
  loadDeadJobCounts,
  loadSalesforceLaneCounts,
  salesforceLanePauses,
  type RetryableDeadJob,
} from "@/server/ui/overview";
import { OWNER_NOT_APPLIED_DAYS } from "@/server/salesforce/admin";
import { SF_JOB_KIND_LABELS } from "@/server/salesforce/job-result";
import { Notice } from "@/components/ui/Toast";
import { formatDateTime, formatRelative } from "@/lib/format";
import { retryDeadJobAction } from "../_actions/jobs";

/** Readable names for the job kinds an admin is most likely to see dead. */
const KIND_LABELS: Record<string, string> = {
  graph_event_upsert: "Outlook event write",
  graph_event_delete: "Outlook event delete",
  graph_delta_sync: "Outlook calendar sync",
  graph_subscription_ensure: "Outlook subscription",
  email_send: "Email",
  sms_send: "Text message",
  slack_dm_send: "Slack direct message",
  slack_admin_alert: "Slack admin alert",
  outlook_reconnect_email: "Reconnect email",
  sf_lead_create: "Salesforce lead",
  partner_email: "Partner email",
  sf_lead_owner_sync: SF_JOB_KIND_LABELS.sf_lead_owner_sync,
  rep_no_show_check: SF_JOB_KIND_LABELS.rep_no_show_check,
  rep_no_show_followup: SF_JOB_KIND_LABELS.rep_no_show_followup,
  sf_rep_no_show_task: SF_JOB_KIND_LABELS.sf_rep_no_show_task,
};

function jobLabel(j: Pick<RetryableDeadJob, "kind" | "template">): string {
  const base = KIND_LABELS[j.kind] ?? j.kind;
  return j.kind === "email_send" && j.template ? `${base} (${j.template.replace(/_/g, " ")})` : base;
}

export const metadata: Metadata = { title: "Admin" };

export default async function AdminPage() {
  const user = await requireAdmin();
  const data = await withSessionUser(user, async (tx) => {
    const c = await loadAdminCounts(tx);
    const lane = await loadSalesforceLaneCounts(tx);
    const teams = await tx<{ id: string; name: string; membership_source: string; last_synced_at: Date | null; sync_health: string; queues: number; channels: number; open_alerts: number; members: number }[]>`
      select t.id, t.name, t.membership_source, t.last_synced_at, t.sync_health,
             (select count(*)::int from app.team_sf_queues q where q.team_id = t.id) as queues,
             (select count(*)::int from app.team_slack_channels s where s.team_id = t.id) as channels,
             (select count(*)::int from app.sync_alerts a where a.team_id = t.id and a.resolved_at is null) as open_alerts,
             (select count(*)::int from app.team_members m where m.team_id = t.id and m.status = 'active') as members
      from app.teams t order by t.name
    `;
    const broken = await tx<{ id: string; name: string; email: string; status: string; since: Date | null; last_error: string | null }[]>`
      select u.id, u.name, u.email, cc.status, coalesce(cc.broken_at, cc.updated_at) as since, cc.last_error
      from app.calendar_connections cc join app.users u on u.id = cc.user_id and u.is_active
      where cc.status in ('broken', 'disconnected')
      order by (cc.status = 'broken') desc, since desc nulls last
      limit 20
    `;
    const deadCounts = await loadDeadJobCounts(tx);
    const deadJobs = await listRetryableDeadJobs(tx);
    return { c, lane, teams, broken, deadCounts, deadJobs };
  });
  // Circuit breakers of the Salesforce lane (spec section 7); read on the service connection.
  const pauses = await salesforceLanePauses();
  const { c, lane } = data;
  const deadTotal = data.deadCounts.reduce((n, k) => n + k.dead, 0);

  return (
    <>
      <PageHeader title="Admin" description="Health of integrations and team syncs." />
      {pauses.map((p) => (
        <Notice key={p.name} tone="warning" title={`Salesforce jobs paused until ${formatDateTime(p.openUntil, user.timezone)}`} className="mb-4">
          {`${p.label} are paused after five n8n failures in a row. They wait without using attempts and run again after the pause.`}{" "}
          <Link href="/admin/salesforce/jobs" className="font-semibold text-primary underline">
            Salesforce jobs
          </Link>
        </Notice>
      ))}
      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-3">
        <StatCard index={0} label="Open sync alerts" value={c.openSyncAlerts} tone={c.openSyncAlerts ? "warning" : "default"} hint="Queue sync safety rail and staleness" />
        <StatCard
          index={1}
          label="Dead Salesforce lead jobs"
          value={c.deadSfLeadJobs}
          tone={c.deadSfLeadJobs ? "warning" : "default"}
          href="/admin/salesforce/jobs?status=dead"
          hint={c.failedSfLeadJobs ? `Need a manual retry. ${c.failedSfLeadJobs} more failed and retrying.` : "Need a manual retry"}
        />
        <StatCard
          index={2}
          label="Dead owner sync and no-show jobs"
          value={lane.deadLaneJobs}
          tone={lane.deadLaneJobs ? "warning" : "default"}
          href="/admin/salesforce/jobs?status=dead"
          hint={lane.failedLaneJobs ? `Salesforce jobs that need a manual retry. ${lane.failedLaneJobs} more failed and retrying.` : "Salesforce jobs that need a manual retry"}
        />
        <StatCard
          index={3}
          label={`Salesforce owner changes not applied, last ${OWNER_NOT_APPLIED_DAYS} days`}
          value={lane.ownerNotApplied}
          tone={lane.ownerNotApplied ? "warning" : "default"}
          href="/admin/salesforce/jobs?kind=sf_lead_owner_sync"
          hint="Skipped by Salesforce rules, for example the Lead was moved elsewhere or no Salesforce user matches"
        />
        <StatCard index={4} label="Slack channel issues" value={c.slackChannelIssues} tone={c.slackChannelIssues ? "warning" : "default"} hint="Health not ok: unchecked, bot missing or errors" />
        <StatCard index={5} label="Broken Outlook connections" value={c.brokenOutlookConnections} tone={c.brokenOutlookConnections ? "warning" : "default"} hint="Revoked or expired; users must reconnect" />
      </div>

      <Card className="mt-6" aria-labelledby="dead-h">
        <CardHeader
          id="dead-h"
          title={`Dead jobs, last ${DEAD_JOB_DAYS} days`}
          description="Background work that ran out of retries. Reminders cancelled with their booking are not counted. Outlook event and email jobs can be retried here; Salesforce jobs have their own page."
        />
        {deadTotal === 0 ? (
          <p className="px-5 py-4 text-sm text-muted">No jobs went dead in the last {DEAD_JOB_DAYS} days.</p>
        ) : (
          <>
            <ul className="flex flex-wrap gap-2 px-5 py-4" aria-label="Dead jobs by kind">
              {data.deadCounts.map((k) => (
                <li key={k.kind}>
                  <Badge tone="danger" title={k.kind}>
                    {KIND_LABELS[k.kind] ?? k.kind}: {k.dead}
                  </Badge>
                </li>
              ))}
            </ul>
            {data.deadJobs.length ? (
              <Table caption="Dead Outlook event and email jobs" stickyActions>
                <THead>
                  <TR>
                    <TH>Job</TH>
                    <TH>Booking</TH>
                    <TH>Died</TH>
                    <TH>Last error</TH>
                    <TH>
                      <span className="sr-only">Actions</span>
                    </TH>
                  </TR>
                </THead>
                <TBody>
                  {data.deadJobs.map((j) => (
                    <TR key={j.id}>
                      <TD>
                        <div className="font-medium text-navy">{jobLabel(j)}</div>
                        <div className="text-xs text-muted">{j.attempts} attempts</div>
                      </TD>
                      <TD>
                        {j.bookingId ? (
                          <Link href={`/bookings/${j.bookingId}`} className="font-medium text-primary hover:underline">
                            {j.inviteeName ?? "Booking"}
                          </Link>
                        ) : (
                          <span className="text-muted">None</span>
                        )}
                      </TD>
                      <TD className="whitespace-nowrap">{formatRelative(j.deadAt)}</TD>
                      <TD className="max-w-sm">
                        {j.lastError ? <p className="break-words text-xs text-danger">{j.lastError}</p> : <span className="text-muted">None</span>}
                      </TD>
                      <TD>
                        <ActionButton action={retryDeadJobAction} hidden={{ jobId: j.id }} size="sm" pendingLabel="Retrying…">
                          Retry
                        </ActionButton>
                      </TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            ) : null}
          </>
        )}
      </Card>

      <Card className="mt-6" aria-labelledby="teams-h">
        <CardHeader id="teams-h" title="Teams" description="Queue sync and Slack configuration per team." actions={<ButtonLink href="/admin/teams/new" variant="secondary" size="sm">New team</ButtonLink>} />
        <Table caption="Teams and sync status" stickyActions>
          <THead>
            <TR>
              <TH>Team</TH>
              <TH>Roster source</TH>
              <TH>Sync health</TH>
              <TH>Last synced</TH>
              <TH className="text-right">Active</TH>
              <TH>Configure</TH>
            </TR>
          </THead>
          <TBody>
            {data.teams.map((t) => (
              <TR key={t.id}>
                <TD>
                  <Link href={`/teams/${t.id}`} className="font-semibold text-primary hover:underline">
                    {t.name}
                  </Link>
                  {t.open_alerts ? (
                    <Badge tone="warning" className="ml-2">
                      {t.open_alerts} alert{t.open_alerts === 1 ? "" : "s"}
                    </Badge>
                  ) : null}
                </TD>
                <TD>{t.membership_source.replace(/_/g, " ")}</TD>
                <TD>
                  <StatusBadge status={t.sync_health} />
                </TD>
                <TD>{t.membership_source === "manual" ? <span className="text-muted">n/a</span> : formatRelative(t.last_synced_at)}</TD>
                <TD className="text-right tabular-nums">{t.members}</TD>
                <TD>
                  <span className="flex gap-3">
                    <Link href={`/admin/teams/${t.id}/sync`} className="font-medium text-primary hover:underline">
                      Queues ({t.queues})
                    </Link>
                    <Link href={`/admin/teams/${t.id}/slack`} className="font-medium text-primary hover:underline">
                      Slack ({t.channels})
                    </Link>
                  </span>
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </Card>

      <Card className="mt-6" aria-labelledby="broken-h">
        <CardHeader id="broken-h" title="Outlook connections needing attention" description="Broken (revoked or expired) and disconnected calendars. These users are skipped by round-robin and new bookings cannot be written to their calendars." />
        {data.broken.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted">All connected calendars are healthy.</p>
        ) : (
          <Table caption="Broken Outlook connections">
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Status</TH>
                <TH>Since</TH>
              </TR>
            </THead>
            <TBody>
              {data.broken.map((b) => (
                <TR key={b.id}>
                  <TD>
                    <div className="font-medium text-navy">{b.name}</div>
                    <div className="text-xs text-muted">{b.email}</div>
                  </TD>
                  <TD>
                    <StatusBadge status={b.status} />
                  </TD>
                  <TD>
                    {formatRelative(b.since)}
                    {b.status === "broken" && b.last_error ? <p className="mt-1 max-w-sm break-words text-xs text-muted">{b.last_error}</p> : null}
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        )}
      </Card>
    </>
  );
}
