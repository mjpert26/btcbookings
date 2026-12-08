import type { Metadata } from "next";
import Link from "next/link";
import { z } from "zod";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { DateTime } from "luxon";
import { listSfJobs, OWNER_NOT_APPLIED_DAYS, SF_REQUEUE_SPACING_SECONDS, sfJobCounts, type SfJobView } from "@/server/salesforce/admin";
import { laneJobResultLines, SF_JOB_KIND_LABELS } from "@/server/salesforce/job-result";
import { salesforceLanePauses } from "@/server/ui/overview";
import { SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
import { OWNER_SYNC_SKIP_LABELS, type OwnerSyncSkipReason } from "@/lib/launch-reasons";
import { Notice } from "@/components/ui/Toast";
import { ActionForm } from "@/components/ui/Form";
import { Input } from "@/components/ui/Field";
import { SubmitButton } from "@/components/ui/SubmitButton";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card } from "@/components/ui/Card";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { EmptyState } from "@/components/ui/EmptyState";
import { Select } from "@/components/ui/Field";
import { Button, ButtonLink } from "@/components/ui/Button";
import { ActionButton } from "@/components/app/ActionButton";
import { ConfirmAction } from "@/components/app/ConfirmAction";
import { formatDateTime } from "@/lib/format";
import { requeueSfJobsAction, retrySfJobAction, retrySfJobsBulkAction } from "../../../_actions/salesforce";
import { N8nLeadNotice } from "../N8nLeadNotice";

export const metadata: Metadata = { title: "Salesforce jobs" };

const STATUSES = ["pending", "running", "succeeded", "failed", "dead"] as const;

const filters = z.object({
  kind: z.enum(SALESFORCE_JOB_KINDS).optional().catch(undefined),
  status: z.enum([...STATUSES, "problem"]).optional().catch(undefined),
  eventType: z.string().uuid().optional().catch(undefined),
  booking: z.string().uuid().optional().catch(undefined),
});

const PAGE_LIMIT = 200;

export default async function SfJobsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const user = await requireAdmin();
  const f = filters.parse(await searchParams);

  const jobs = await listSfJobs(user, {
    kind: f.kind ? [f.kind] : undefined,
    status: f.status === "problem" ? ["failed", "dead"] : f.status ? [f.status] : undefined,
    eventTypeId: f.eventType,
    bookingId: f.booking,
    limit: PAGE_LIMIT,
  });

  const counts = await sfJobCounts(user);
  const pauses = await salesforceLanePauses();
  const today = DateTime.now().setZone(user.timezone).toISODate() ?? "";
  const weekAgo = DateTime.now().setZone(user.timezone).minus({ days: 7 }).toISODate() ?? "";
  const skipName = (reason: string) => (Object.hasOwn(OWNER_SYNC_SKIP_LABELS, reason) ? OWNER_SYNC_SKIP_LABELS[reason as OwnerSyncSkipReason] : reason);

  // Failed or dead lead create jobs the requeue button would re-queue: all of them, or the filtered booking's.
  const [problems] = await withSessionUser(user, (tx) => tx<{ n: number }[]>`
    select count(*)::int as n from app.sf_lead_jobs
    where status in ('failed', 'dead') ${f.booking ? tx`and booking_id = ${f.booking}` : tx``}
  `);

  // Display names for the listed jobs (the outbox view carries ids only).
  const bookingIds = [...new Set(jobs.map((j) => j.bookingId).filter((v): v is string => Boolean(v)))];
  const eventTypeIds = [...new Set(jobs.map((j) => j.eventTypeId).filter((v): v is string => Boolean(v)))];
  const names = await withSessionUser(user, async (tx) => {
    const invitees = bookingIds.length
      ? await tx<{ id: string; invitee_name: string }[]>`select id, invitee_name from app.bookings where id = any(${bookingIds}::uuid[])`
      : [];
    const types = eventTypeIds.length
      ? await tx<{ id: string; name: string; language: string }[]>`select id, name, language from app.event_types where id = any(${eventTypeIds}::uuid[])`
      : [];
    return {
      invitee: new Map(invitees.map((b) => [b.id, b.invitee_name])),
      eventType: new Map(types.map((t) => [t.id, `${t.name} (${t.language.toUpperCase()})`])),
    };
  });

  return (
    <>
      <PageHeader
        title="Salesforce jobs"
        description="Lead create jobs (one per booking sent to Salesforce, and per reschedule unless the lead handling is Always create), owner syncs after host changes, and rep no-show checks and Tasks. Jobs retry with backoff for more than a day; dead jobs need a manual retry."
        actions={
          problems.n > 0 ? (
            <ConfirmAction
              action={requeueSfJobsAction}
              hidden={f.booking ? { bookingId: f.booking } : undefined}
              trigger={f.booking ? "Retry this booking's failed lead jobs" : `Retry all ${problems.n} failed lead jobs`}
              triggerVariant="primary"
              triggerSize="sm"
              title={f.booking ? "Retry this booking's failed jobs?" : `Retry ${problems.n} failed or dead jobs?`}
              description={`Each job gets a full set of attempts. The jobs run again one every ${SF_REQUEUE_SPACING_SECONDS} seconds, oldest first, so other outbox work is not held up. Jobs of bookings that were rescheduled are skipped; the new booking's job handles the lead. Fix the cause first (for example the n8n signing secret), or the jobs fail again.`}
              confirmLabel="Retry now"
              variant="primary"
            />
          ) : null
        }
      />
      <N8nLeadNotice className="mb-4" />
      {pauses.map((p) => (
        <Notice key={p.name} tone="warning" title={`${p.label} are paused until ${formatDateTime(p.openUntil, user.timezone)}`} className="mb-4">
          n8n failed five times in a row. The jobs wait without using attempts and run again after the pause.
        </Notice>
      ))}
      <ul className="mb-4 flex flex-wrap gap-2 text-sm" aria-label="Jobs needing attention by kind">
        {counts.byKind.map((k) => (
          <li key={k.kind}>
            <Badge tone={k.dead ? "danger" : k.failed ? "warning" : "neutral"}>
              {`${SF_JOB_KIND_LABELS[k.kind]}: ${k.dead} dead, ${k.failed} retrying, ${k.waiting} waiting`}
            </Badge>
          </li>
        ))}
        <li>
          <Badge tone={counts.ownerNotApplied.total ? "warning" : "neutral"} title={counts.ownerNotApplied.byReason.map((r) => `${skipName(r.reason)}: ${r.count}`).join("; ")}>
            {`Salesforce owner changes not applied, last ${OWNER_NOT_APPLIED_DAYS} days: ${counts.ownerNotApplied.total}`}
          </Badge>
        </li>
      </ul>
      <form method="get" className="mb-4 flex flex-col gap-3 rounded-brand border border-border bg-surface p-4 sm:flex-row sm:items-end" aria-label="Filter jobs">
        {f.eventType ? <input type="hidden" name="eventType" value={f.eventType} /> : null}
        {f.booking ? <input type="hidden" name="booking" value={f.booking} /> : null}
        <Select
          label="Kind"
          name="kind"
          defaultValue={f.kind ?? ""}
          placeholder="All kinds"
          options={SALESFORCE_JOB_KINDS.map((k) => ({ value: k, label: SF_JOB_KIND_LABELS[k] }))}
          wrapperClassName="sm:w-56"
        />
        <Select
          label="Status"
          name="status"
          defaultValue={f.status ?? ""}
          placeholder="All statuses"
          options={[
            { value: "problem", label: "Failed or dead" },
            { value: "pending", label: "Pending" },
            { value: "running", label: "Running" },
            { value: "succeeded", label: "Succeeded" },
            { value: "failed", label: "Failed (retrying)" },
            { value: "dead", label: "Dead" },
          ]}
          wrapperClassName="sm:w-64"
        />
        <Button type="submit">Apply</Button>
        {f.kind || f.status || f.eventType || f.booking ? (
          <ButtonLink href="/admin/salesforce/jobs" variant="secondary">
            Clear filters
          </ButtonLink>
        ) : null}
      </form>

      {jobs.length === 0 ? (
        <EmptyState title="No Salesforce jobs" description="Jobs appear when bookings are made on booking pages that send bookings to Salesforce, and when hosts change on pages that sync the Lead owner." />
      ) : (
        <Card>
          <Table caption="Salesforce lead jobs" stickyActions>
            <THead>
              <TR>
                <TH>Created</TH>
                <TH>Booking</TH>
                <TH>Status</TH>
                <TH className="text-right">Attempts</TH>
                <TH>Lead</TH>
                <TH className="min-w-40">Last error and history</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {jobs.map((j) => (
                <JobRow key={j.id} job={j} zone={user.timezone} invitee={j.bookingId ? names.invitee.get(j.bookingId) : undefined} eventType={j.eventTypeId ? names.eventType.get(j.eventTypeId) : undefined} />
              ))}
            </TBody>
          </Table>
        </Card>
      )}
      {jobs.length === PAGE_LIMIT ? <p className="mt-3 text-sm text-muted">Showing the newest {PAGE_LIMIT} jobs. Filter by kind or status to narrow the list.</p> : null}

      <Card className="mt-6" aria-labelledby="bulk-retry-h">
        <div className="px-5 py-4">
          <h2 id="bulk-retry-h" className="text-base font-semibold text-navy">
            Retry dead jobs in bulk
          </h2>
          <p className="mt-1 text-sm text-muted">
            For example after an n8n outage, or once a workflow is active. Retries up to 500 dead jobs of one kind created between the two dates (your time zone). Each job is checked as a single retry would be: owner syncs of bookings that are no longer live, and Tasks of cleared rep no-shows, are not retried.
          </p>
          <ActionForm action={retrySfJobsBulkAction} className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
            <Select
              label="Kind"
              name="kind"
              defaultValue={f.kind ?? "sf_lead_owner_sync"}
              options={SALESFORCE_JOB_KINDS.map((k) => ({ value: k, label: SF_JOB_KIND_LABELS[k] }))}
              wrapperClassName="sm:w-56"
            />
            <Input label="Created from" name="from" type="date" defaultValue={weekAgo} />
            <Input label="Created to" name="to" type="date" defaultValue={today} />
            <SubmitButton variant="secondary" pendingLabel="Retrying…">
              Retry dead jobs
            </SubmitButton>
          </ActionForm>
        </div>
      </Card>
    </>
  );
}

function JobRow({ job: j, zone, invitee, eventType }: { job: SfJobView; zone: string; invitee?: string; eventType?: string }) {
  // Per kind: skip reasons, n8n problems, partner extras (docs/partner-extras.md), owner sync and rep no-show outcomes.
  const resultLines = laneJobResultLines(j.kind, j.result);
  return (
    <TR>
      <TD className="whitespace-nowrap">
        {formatDateTime(new Date(j.createdAt), zone)}
        <div className="text-xs font-semibold text-navy">{SF_JOB_KIND_LABELS[j.kind]}</div>
      </TD>
      <TD>
        {j.bookingId ? (
          <Link href={`/bookings/${j.bookingId}`} className="font-medium text-primary hover:underline">
            {invitee ?? "Booking"}
          </Link>
        ) : (
          "—"
        )}
        {eventType ? <div className="text-xs text-muted">{eventType}</div> : null}
        {j.bookingId ? (
          <Link href={`/admin/salesforce/jobs?booking=${j.bookingId}`} className="text-xs text-muted hover:text-primary hover:underline">
            Jobs of this booking
          </Link>
        ) : null}
      </TD>
      <TD>
        <StatusBadge status={j.status} />
        {j.status === "pending" || j.status === "failed" ? <div className="mt-1 text-xs text-muted">Next run {formatDateTime(new Date(j.runAt), zone)}</div> : null}
      </TD>
      <TD className="text-right tabular-nums">
        {j.attempts}/{j.maxAttempts}
      </TD>
      <TD>
        {j.sfLeadStatus ? <StatusBadge status={j.sfLeadStatus} /> : null}
        {j.sfLeadId ? <div className="mt-1 font-mono text-xs text-muted">{j.sfLeadId}</div> : null}
        {resultLines.length ? (
          <ul className="mt-1 space-y-0.5 break-words text-xs text-muted" aria-label="Job result">
            {resultLines.map((line, i) => (
              <li key={i}>{line}</li>
            ))}
          </ul>
        ) : null}
      </TD>
      <TD className="max-w-sm">
        {j.lastError ? <p className="break-words text-xs text-danger">{j.lastError}</p> : <span className="text-muted">—</span>}
        {j.attemptLog.length ? (
          <details className="mt-1">
            <summary className="cursor-pointer text-xs font-semibold text-primary">
              {j.attemptLog.length} attempt{j.attemptLog.length === 1 ? "" : "s"}
            </summary>
            <ol className="mt-2 space-y-1.5 text-xs">
              {j.attemptLog.map((a) => (
                <li key={`${a.attemptNo}-${a.createdAt}`} className="rounded-md bg-surface-alt px-2 py-1.5">
                  <span className="font-semibold text-navy">#{a.attemptNo}</span> {formatDateTime(new Date(a.createdAt), zone)}
                  {a.responseCode !== null ? <span className="ml-1 font-mono">HTTP {a.responseCode}</span> : null}
                  {a.durationMs !== null ? <span className="ml-1 text-muted">{a.durationMs} ms</span> : null}
                  {a.error ? <p className="mt-0.5 break-words text-danger">{a.error}</p> : <p className="mt-0.5 text-success">OK</p>}
                </li>
              ))}
            </ol>
          </details>
        ) : null}
      </TD>
      <TD>
        {j.status === "failed" || j.status === "dead" ? (
          <ActionButton action={retrySfJobAction} hidden={{ jobId: j.id }} size="sm" pendingLabel="Retrying…">
            Retry
          </ActionButton>
        ) : j.status === "succeeded" ? (
          <Badge tone="success">Done</Badge>
        ) : null}
      </TD>
    </TR>
  );
}
