import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { requireUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { isUuid } from "@/server/ui/form";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { Notice } from "@/components/ui/Toast";
import { formatDateTime, formatRange, LOCATION_LABELS } from "@/lib/format";
import { pickLocalized } from "@/i18n/locales";
import { loadBookingHistory } from "@/server/audit-log";
import { AuditChanges } from "@/components/app/AuditChanges";
import { actionLabel, viaLabel } from "@/lib/audit-diff";
import { ActionButton } from "@/components/app/ActionButton";
import { retryDeadJobAction } from "../../admin/_actions/jobs";
import { CancelBookingSlot } from "./CancelBookingSlot";
import { ChangeHostSlot } from "./ChangeHostSlot";
import { MerchantNoShowPanel } from "./MerchantNoShowPanel";
import { RepNoShowPanel } from "./RepNoShowPanel";
import { SalesforceCard } from "./SalesforceCard";
import type { BookingSlotProps } from "./slot-types";

export const metadata: Metadata = { title: "Booking" };

type OutlookUpsertJob = { id: string; status: string; last_error: string | null };
type OutlookDeleteFailure = { id: string; user_id: string; last_error: string | null };
/** A dead Outlook job shown next to the host whose calendar it left wrong. */
type OutlookFailure = { title: string; note: string; jobId: string; lastError: string | null };

type Booking = {
  id: string;
  event_type_id: string;
  event_type_name: string;
  language: string;
  status: BookingSlotProps["booking"]["status"];
  start_at: Date;
  end_at: Date;
  invitee_name: string;
  invitee_email: string;
  invitee_phone: string | null;
  invitee_timezone: string;
  location_type: string;
  location_detail: string | null;
  online_meeting_url: string | null;
  cancel_reason: string | null;
  cancelled_by: string | null;
  cancelled_at: Date | null;
  flagged_reason: string | null;
  rescheduled_from_id: string | null;
  sf_lead_id: string | null;
  sf_lead_status: string | null;
  import_source: string | null;
  created_at: Date;
};

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1 py-2.5 sm:grid-cols-3 sm:gap-4">
      <dt className="text-sm font-medium text-muted">{label}</dt>
      <dd className="text-sm text-ink sm:col-span-2">{children}</dd>
    </div>
  );
}

export default async function BookingDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const isAdmin = user.role === "admin";

  const data = await withSessionUser(user, async (tx) => {
    const [b] = await tx<Booking[]>`
      select b.id, b.event_type_id, et.name as event_type_name, b.language, b.status, b.start_at, b.end_at,
             b.invitee_name, b.invitee_email, b.invitee_phone, b.invitee_timezone, b.location_type, b.location_detail,
             b.online_meeting_url, b.cancel_reason, b.cancelled_by, b.cancelled_at, b.flagged_reason,
             b.rescheduled_from_id, b.sf_lead_id, b.sf_lead_status, b.import_source, b.created_at
      from app.bookings b join app.event_types et on et.id = b.event_type_id
      where b.id = ${id}
    `;
    if (!b) return null;
    const hosts = await tx<{ user_id: string; name: string; email: string; role: string; active: boolean; has_event: boolean }[]>`
      select bh.user_id, u.name, u.email, bh.role, bh.active, (bh.graph_event_id is not null) as has_event
      from app.booking_hosts bh join app.users u on u.id = bh.user_id
      where bh.booking_id = ${id}
      order by bh.role, u.name
    `;
    const answers = await tx<{ question_key: string; value: string; label: Record<string, string> | null; position: number | null }[]>`
      select a.question_key, a.value, q.label, q.position
      from app.booking_answers a
      left join app.event_type_questions q on q.id = a.question_id
      where a.booking_id = ${id}
      order by q.position nulls last, a.question_key
    `;
    // Read under RLS: the same people who can read the booking can read its history.
    const history = await loadBookingHistory(tx, id);
    // Latest Outlook event write for the primary host. app.jobs is admin-only, so this goes
    // through a function that returns it to anyone who can read the booking.
    const [upsert] = await tx<OutlookUpsertJob[]>`select id, status, last_error from app.booking_outlook_upsert_job(${id})`;
    // Dead Outlook removals, per host (FB-08).
    const deleteFailures = await tx<OutlookDeleteFailure[]>`select id, user_id, last_error from app.booking_outlook_delete_failures(${id})`;
    return { b, hosts, answers, history, upsert: upsert ?? null, deleteFailures };
  });
  if (!data) notFound();
  const { b, hosts, answers, history, upsert, deleteFailures } = data;
  // A dead upsert left the primary host's calendar without the event (create) or with old details (update).
  const failedUpsert = upsert?.status === "dead" ? upsert : null;
  const outlookFailure = (h: { user_id: string; role: string; active: boolean; has_event: boolean }): OutlookFailure | null => {
    // app.booking_outlook_delete_failures() returns only removals that still apply. For a host
    // on the live booking that is the old organizer event of a former primary host who is
    // back as a collective co-host (spec 2.5), so active hosts are not filtered again here.
    const removal = deleteFailures.find((f) => f.user_id === h.user_id);
    if (removal) {
      const note = h.active ? "The old event for this meeting is still on this calendar." : "The meeting is still on this calendar.";
      return { title: "Outlook could not remove the event", note, jobId: removal.id, lastError: removal.last_error };
    }
    if (!failedUpsert || !h.active || h.role !== "primary") return null;
    return h.has_event
      ? { title: "Outlook update failed", note: "The event on this calendar may show old details.", jobId: failedUpsert.id, lastError: failedUpsert.last_error }
      : { title: "Outlook event failed", note: "The meeting is not on this calendar.", jobId: failedUpsert.id, lastError: failedUpsert.last_error };
  };
  const zone = user.timezone;
  const imported = b.import_source === "calendly";
  // Each slot belongs to one work package and loads what else it needs (slot-types.ts).
  const slot: BookingSlotProps = {
    booking: {
      id: b.id,
      eventTypeId: b.event_type_id,
      status: b.status,
      startAt: new Date(b.start_at),
      endAt: new Date(b.end_at),
      inviteeName: b.invitee_name,
      importSource: b.import_source,
      sfLeadId: b.sf_lead_id,
      sfLeadStatus: b.sf_lead_status,
    },
    user,
  };

  return (
    <>
      <PageHeader
        breadcrumbs={[{ href: "/bookings", label: "Bookings" }]}
        title={b.invitee_name}
        description={`${b.event_type_name} · ${formatRange(b.start_at, b.end_at, zone)}`}
        actions={
          <>
            <StatusBadge status={b.status} />
            {imported ? (
              <Badge tone="navy" title="Copied from Calendly. Changes, reminders and cancellations still happen in Calendly.">
                From Calendly
              </Badge>
            ) : null}
            <ChangeHostSlot {...slot} />
            <CancelBookingSlot {...slot} />
          </>
        }
      />

      {b.status === "flagged" && b.flagged_reason ? (
        <Notice tone="warning" title="This booking is flagged" className="mb-6">
          {b.flagged_reason}
        </Notice>
      ) : null}
      {b.status === "cancelled" ? (
        <Notice tone="info" title="Cancelled" className="mb-6">
          Cancelled by {b.cancelled_by ?? "unknown"}
          {b.cancelled_at ? ` on ${formatDateTime(b.cancelled_at, zone)}` : ""}.{b.cancel_reason ? ` Reason: ${b.cancel_reason}` : ""}
        </Notice>
      ) : null}
      <MerchantNoShowPanel {...slot} />
      <RepNoShowPanel {...slot} />

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2" aria-labelledby="details-h">
          <CardHeader id="details-h" title="Details" />
          <CardBody>
            <dl className="divide-y divide-border">
              <Row label="When (your time)">{formatRange(b.start_at, b.end_at, zone)}</Row>
              <Row label="Invitee's time zone">
                {b.invitee_timezone} ({formatRange(b.start_at, b.end_at, b.invitee_timezone)})
              </Row>
              <Row label="Email">
                <a className="text-primary underline" href={`mailto:${b.invitee_email}`}>
                  {b.invitee_email}
                </a>
              </Row>
              {b.invitee_phone ? <Row label="Phone">{b.invitee_phone}</Row> : null}
              <Row label="Location">
                {LOCATION_LABELS[b.location_type] ?? b.location_type}
                {b.location_detail ? ` · ${b.location_detail}` : ""}
                {b.online_meeting_url ? (
                  <>
                    {" · "}
                    <a href={b.online_meeting_url} className="text-primary underline" target="_blank" rel="noopener noreferrer">
                      Join link
                    </a>
                  </>
                ) : null}
              </Row>
              <Row label="Language">{b.language === "es" ? "Spanish" : b.language === "en" ? "English" : b.language}</Row>
              <Row label="Booked">{formatDateTime(b.created_at, zone)}</Row>
            </dl>
          </CardBody>
        </Card>

        <div className="flex flex-col gap-6">
          <Card aria-labelledby="hosts-h">
            <CardHeader id="hosts-h" title="Hosts and Outlook" />
            <CardBody flush>
              <ul className="divide-y divide-border">
                {hosts.map((h) => {
                  const failure = outlookFailure(h);
                  return (
                    <li key={h.user_id} className="px-5 py-3 text-sm">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-navy">{h.name}</span>
                        {h.role === "collective" ? <Badge>Collective</Badge> : <Badge tone="primary">Primary</Badge>}
                      </div>
                      {failure ? (
                        <div className="mt-1 space-y-2">
                          <p className="font-medium text-danger">{failure.title}</p>
                          {!h.active ? <p className="text-xs text-muted">Removed from this booking</p> : null}
                          {failure.lastError ? <p className="break-words text-xs text-muted">{failure.lastError}</p> : null}
                          {isAdmin ? (
                            <ActionButton action={retryDeadJobAction} hidden={{ jobId: failure.jobId }} size="sm" pendingLabel="Retrying…">
                              Retry Outlook change
                            </ActionButton>
                          ) : (
                            <p className="text-xs text-muted">{failure.note} An admin can retry it from this page or the Admin overview.</p>
                          )}
                        </div>
                      ) : (
                        <p className="mt-1 text-muted">
                          {!h.active ? "Removed from this booking" : h.has_event ? "Outlook event created" : "Outlook event pending"}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </CardBody>
          </Card>

          <SalesforceCard {...slot} />
        </div>

        <Card className="lg:col-span-2" aria-labelledby="answers-h">
          <CardHeader id="answers-h" title="Invitee answers" />
          <CardBody>
            {answers.length === 0 ? (
              <p className="text-sm text-muted">No additional questions were answered.</p>
            ) : (
              <dl className="divide-y divide-border">
                {answers.map((a) => (
                  <Row key={a.question_key} label={a.label ? pickLocalized(a.label, "en") : a.question_key}>
                    <span className="whitespace-pre-wrap">{a.value}</span>
                  </Row>
                ))}
              </dl>
            )}
          </CardBody>
        </Card>

        <Card className="lg:col-span-2" aria-labelledby="history-h">
          <CardHeader id="history-h" title="History" description="Every change to this booking: when, what, who and through which channel." />
          <CardBody>
            {history.length === 0 ? (
              <p className="text-sm text-muted">{imported ? "Imported from Calendly. Its earlier history is kept in Calendly." : "No history recorded for this booking."}</p>
            ) : (
              <ol className="relative space-y-5 border-l border-border pl-5">
                {history.map((h) => (
                  <li key={h.id} className="relative">
                    <span aria-hidden="true" className="absolute -left-[1.6rem] top-1 size-2.5 rounded-full border-2 border-surface bg-primary" />
                    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-sm">
                      <span className="font-semibold text-navy">{actionLabel(h.action)}</span>
                      {h.rescheduledFromId ? (
                        <Link href={`/bookings/${h.rescheduledFromId}`} className="text-xs font-medium text-primary hover:underline">
                          from an earlier booking
                        </Link>
                      ) : null}
                      <span className="text-muted">
                        <time dateTime={h.at}>{formatDateTime(h.at, zone)}</time> · {h.actorLabel} · {viaLabel(h.via)}
                      </span>
                    </div>
                    <div className="mt-1.5">
                      <AuditChanges changes={h.changes} zone={zone} />
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </CardBody>
        </Card>
      </div>
    </>
  );
}
