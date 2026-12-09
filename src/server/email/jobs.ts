import "server-only";
import { z } from "zod";
import { service, withUser, type Sql } from "@/server/db/client";
import { env } from "@/server/env";
import { decryptSecret } from "@/server/crypto/aes";
import { isLocale, pickLocalized, type Locale } from "@/i18n/locales";
import { DeferJobError, PermanentJobError, type JobContext, type JobHandler, type JobResult, type JobRow } from "@/server/jobs/types";
import { bookingById, bookingHosts, eventInfo, isActiveUser, type BookingRow } from "@/server/booking/view";
import { eventPath } from "@/server/booking/load";
import { redactEmail, sendEmail, type OutgoingEmail } from "@/server/email/send";
import {
  renderHostAssigned,
  renderHostChangedEmail,
  renderHostConflict,
  renderHostNotice,
  renderHostOutlookFailed,
  renderHostReminder,
  renderHostRemoved,
  renderInviteeEmail,
  type RenderedEmail,
} from "@/server/email/render";
import { partnerNameForEventType } from "@/server/email/partner";
import { loadAgentReminderData, reminderDisabledReason, reminderSkipReason } from "@/server/email/reminders";
import { loadReminderSettings } from "@/server/booking/side-effects";
import type { InviteeEmailData, InviteeKind } from "@/server/email/templates/invitee";
import { laterOutlookJob } from "@/server/alerts/rules";
import { handlePartnerEmail } from "@/server/email/partner-jobs";
import { hostSwapRefSchema, loadHostChange, loadRemovedHost, userNames } from "@/server/email/swap-emails";

const payloadSchema = z.object({
  template: z.enum([
    "booking_confirmed",
    "booking_rescheduled",
    "booking_cancelled",
    "booking_reminder",
    "host_conflict_flagged",
    "host_booking_notice",
    "host_booking_reminder",
    "host_outlook_failed",
    "booking_host_changed",
    "host_booking_assigned",
    "host_booking_removed",
  ]),
  bookingId: z.uuid(),
  recipient: z.union([z.literal("invitee"), z.object({ userId: z.uuid() })]),
  offsetMin: z.number().int().positive().optional(),
  outlook: z.object({ operation: z.enum(["create", "update", "remove"]), jobId: z.uuid() }).optional(),
  /** booking_host_changed, host_booking_assigned, host_booking_removed: the manual host swap. */
  swap: hostSwapRefSchema.optional(),
});

type Payload = z.infer<typeof payloadSchema>;

const INVITEE_KIND: Record<string, InviteeKind> = {
  booking_confirmed: "confirmed",
  booking_rescheduled: "rescheduled",
  booking_cancelled: "cancelled",
  booking_reminder: "reminder",
};

function skip(reason: string): JobResult {
  return { result: { skipped: reason } };
}

/**
 * Longest a Teams booking's confirmation or rescheduled email waits for its meeting link,
 * from the creation of the Outlook upsert job (for a new booking, the booking's creation).
 */
export const TEAMS_LINK_WAIT_MS = 5 * 60_000;
/** Delay between checks for the Teams meeting link. */
const TEAMS_LINK_RECHECK_SECONDS = 20;

/**
 * True while the confirmation or rescheduled email of a Teams booking should wait for its
 * meeting link: the active primary host has no Outlook event yet, and an Outlook upsert job
 * of the booking created less than TEAMS_LINK_WAIT_MS ago is still open (pending, running
 * or waiting to retry). That job creates the event and stores its link in the same
 * transaction as the event id. This covers a new booking and a round-robin reassignment,
 * where the booking still holds the link of the previous host's event, which is being
 * deleted. After that the email goes out with the link the booking has.
 */
async function awaitingTeamsLink(sql: Sql, p: Payload, b: BookingRow, now: number): Promise<boolean> {
  if (p.template !== "booking_confirmed" && p.template !== "booking_rescheduled" && p.template !== "booking_host_changed") return false;
  if (b.location_type !== "teams") return false;
  const [row] = await sql<{ open: boolean }[]>`
    select exists (
      select 1 from app.jobs
      where kind = 'graph_event_upsert' and booking_id = ${b.id} and status in ('pending', 'running', 'failed')
        and created_at > ${new Date(now - TEAMS_LINK_WAIT_MS)}
    ) and not exists (
      select 1 from app.booking_hosts
      where booking_id = ${b.id} and role = 'primary' and active and graph_event_id is not null
    ) as open
  `;
  return row.open;
}

/**
 * Decides from FRESH booking state whether an email should still go out. Exported for
 * tests. Returns a skip reason, or null to send.
 */
export function skipReason(p: Payload, b: BookingRow, now: number): string | null {
  const live = b.status === "confirmed" || b.status === "flagged";
  switch (p.template) {
    case "booking_cancelled":
      return b.status === "cancelled" ? null : "not_cancelled";
    case "booking_confirmed":
    case "booking_rescheduled":
    case "booking_host_changed":
    case "host_booking_assigned":
      return live ? null : `status_${b.status}`;
    case "booking_reminder":
      return reminderSkipReason("merchant", b, p.offsetMin, now);
    case "host_booking_reminder":
      return reminderSkipReason("agent", b, p.offsetMin, now);
    case "host_booking_notice":
    case "host_outlook_failed":
      return null;
    case "host_conflict_flagged":
      return b.status === "flagged" ? null : `status_${b.status}`;
    case "host_booking_removed":
      return null;
  }
}

async function manageUrl(sql: Sql, bookingId: string): Promise<string | null> {
  const [row] = await sql<{ manage_token_enc: string | null }[]>`
    select manage_token_enc from app.bookings where id = ${bookingId}
  `;
  if (!row?.manage_token_enc) return null;
  try {
    return `${env().APP_BASE_URL}/b/${decryptSecret(row.manage_token_enc, bookingId)}`;
  } catch {
    return null;
  }
}

function logoUrl(): string {
  return `${env().APP_BASE_URL}/brand/btc-logo.png`;
}

const replyToSchema = z.string().trim().max(254).pipe(z.email());

/** The address when it is valid as a Reply-To; otherwise undefined, so replies go to EMAIL_FROM. */
function replyAddress(address: string | null | undefined): string | undefined {
  const parsed = replyToSchema.safeParse(address);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Reply-To of invitee emails: the email of the booking's current primary host (not
 * reassigned away; a cancelled booking keeps its hosts, inactive). Undefined when that host
 * is not an active user, so replies go to EMAIL_FROM. Never another team member.
 */
async function hostReplyTo(sql: Sql, bookingId: string): Promise<string | undefined> {
  const [row] = await sql<{ email: string; is_active: boolean }[]>`
    select u.email::text as email, u.is_active
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${bookingId} and bh.role = 'primary' and bh.reassigned_at is null
    order by bh.active desc, bh.user_id
    limit 1
  `;
  return row?.is_active ? replyAddress(row.email) : undefined;
}

export async function buildInviteeData(sql: Sql, b: BookingRow): Promise<InviteeEmailData> {
  const [info, active, all, manage, partnerName] = await Promise.all([
    eventInfo(sql, b.event_type_id),
    bookingHosts(sql, b.id, true),
    bookingHosts(sql, b.id, false),
    manageUrl(sql, b.id),
    partnerNameForEventType(sql, b.event_type_id),
  ]);
  const hosts = active.length ? active : all;
  const base = env().APP_BASE_URL;
  const bookable = info && info.is_active && info.owner_active && info.owner_slug;
  return {
    locale: (isLocale(b.language) ? b.language : "en") as Locale,
    inviteeName: b.invitee_name,
    eventName: info?.name ?? "",
    start: b.start_at,
    end: b.end_at,
    timezone: b.invitee_timezone,
    hostNames: hosts.map((h) => h.name),
    partnerName,
    locationType: b.location_type,
    locationDetail: b.location_type === "teams" ? null : b.location_detail,
    onlineMeetingUrl: b.online_meeting_url,
    manageUrl: manage,
    bookAgainUrl: bookable ? `${base}${eventPath(info.owner_kind, info.owner_slug!, info.slug, info.language)}` : null,
    logoUrl: logoUrl(),
  };
}

/**
 * Invitee emails carry no calendar file. Every booking's host has an Outlook calendar, and
 * the Outlook event lists the invitee as an attendee, so Outlook sends the invitee the
 * calendar invitation and its updates and cancellation. A separate .ics added a second
 * entry that stayed on the invitee's calendar after a cancellation.
 */
async function inviteeEmail(sql: Sql, p: Payload, b: BookingRow): Promise<RenderedEmail> {
  return renderInviteeEmail(INVITEE_KIND[p.template], await buildInviteeData(sql, b));
}

async function hostEmail(sql: Sql, p: Payload, b: BookingRow, userId: string, now: number): Promise<{ rendered: RenderedEmail; to: string } | null> {
  if (p.template === "host_booking_reminder") {
    const data = await loadAgentReminderData(sql, b, userId, p.offsetMin ?? 0, now);
    if (!data) return null;
    return { to: data.hostEmail, rendered: await renderHostReminder({ ...data, logoUrl: logoUrl() }) };
  }
  const hosts = await bookingHosts(sql, b.id, false);
  const host = hosts.find((h) => h.user_id === userId);
  if (!host) return null;
  const info = await eventInfo(sql, b.event_type_id);
  const dashboardUrl = `${env().APP_BASE_URL}/dashboard`;
  if (p.template === "host_outlook_failed") {
    if (!p.outlook) throw new PermanentJobError("host_outlook_failed needs payload.outlook");
    // A host removed from the booking can no longer open it, so they get the dashboard link.
    const canOpen = await withUser(userId, async (tx) => (await tx<{ ok: boolean }[]>`select app.can_read_booking(${b.id}) as ok`)[0]?.ok ?? false);
    return {
      to: host.email,
      rendered: await renderHostOutlookFailed({
        operation: p.outlook.operation,
        removeReason:
          p.outlook.operation !== "remove" ? null : b.status === "cancelled" ? "cancelled" : b.status === "rescheduled" ? "rescheduled" : "host_removed",
        hostName: host.name,
        eventName: info?.name ?? "",
        start: b.start_at,
        end: b.end_at,
        timezone: host.timezone,
        inviteeName: b.invitee_name,
        bookingUrl: canOpen ? `${env().APP_BASE_URL}/bookings/${b.id}` : null,
        dashboardUrl,
        logoUrl: logoUrl(),
      }),
    };
  }
  if (p.template === "host_conflict_flagged") {
    const [row] = await sql<{ flagged_reason: string | null }[]>`select flagged_reason from app.bookings where id = ${b.id}`;
    return {
      to: host.email,
      rendered: await renderHostConflict({
        hostName: host.name,
        eventName: info?.name ?? "",
        start: b.start_at,
        end: b.end_at,
        timezone: host.timezone,
        inviteeName: b.invitee_name,
        reason: row?.flagged_reason ?? null,
        dashboardUrl,
        logoUrl: logoUrl(),
      }),
    };
  }
  const answers = await sql<{ label: Record<string, string> | null; question_key: string; value: string }[]>`
    select q.label, a.question_key, a.value
    from app.booking_answers a left join app.event_type_questions q on q.id = a.question_id
    where a.booking_id = ${b.id}
    order by q.position nulls last, a.question_key
  `;
  if (p.template === "host_booking_assigned") {
    if (!p.swap) throw new PermanentJobError("host_booking_assigned needs payload.swap");
    // Merchant details go only to a current host: one swapped away again gets nothing.
    if (!host.active) return null;
    const [actor] = await sql<{ name: string }[]>`select name from app.users where id = ${p.swap.actorUserId}`;
    return {
      to: host.email,
      rendered: await renderHostAssigned({
        hostName: host.name,
        actorName: actor?.name ?? "an admin",
        selfAssigned: p.swap.actorUserId === userId,
        eventName: info?.name ?? "",
        start: b.start_at,
        end: b.end_at,
        timezone: host.timezone,
        inviteeName: b.invitee_name,
        inviteeEmail: b.invitee_email,
        inviteePhone: b.invitee_phone,
        inviteeTimezone: b.invitee_timezone,
        answers: answers.map((a) => ({ label: pickLocalized(a.label, "en") || a.question_key, value: a.value })),
        bookingUrl: `${env().APP_BASE_URL}/bookings/${b.id}`,
        logoUrl: logoUrl(),
      }),
    };
  }
  return {
    to: host.email,
    rendered: await renderHostNotice({
      kind: b.status === "cancelled" ? "cancelled" : b.rescheduled_from_id ? "rescheduled" : "created",
      hostName: host.name,
      eventName: info?.name ?? "",
      start: b.start_at,
      end: b.end_at,
      timezone: host.timezone,
      inviteeName: b.invitee_name,
      inviteeEmail: b.invitee_email,
      inviteePhone: b.invitee_phone,
      inviteeTimezone: b.invitee_timezone,
      answers: answers.map((a) => ({ label: pickLocalized(a.label, "en") || a.question_key, value: a.value })),
      cancelReason: b.cancel_reason,
      dashboardUrl,
      logoUrl: logoUrl(),
    }),
  };
}

/**
 * host_booking_removed: page, time, new host and actor only (A7). Null while the recipient is
 * on the booking (swapped back).
 */
async function removedHostEmail(
  sql: Sql,
  b: BookingRow,
  userId: string,
  swap: NonNullable<Payload["swap"]>,
): Promise<{ rendered: RenderedEmail; to: string } | null> {
  const host = await loadRemovedHost(sql, b.id, userId);
  if (!host) return null;
  const [info, names] = await Promise.all([eventInfo(sql, b.event_type_id), userNames(sql, [swap.toUserId, swap.actorUserId])]);
  return {
    to: host.email,
    rendered: await renderHostRemoved({
      hostName: host.name,
      eventName: info?.name ?? "",
      start: b.start_at,
      end: b.end_at,
      timezone: host.timezone,
      newHostName: names.get(swap.toUserId) ?? null,
      actorName: names.get(swap.actorUserId) ?? "an admin",
      dashboardUrl: `${env().APP_BASE_URL}/dashboard`,
      logoUrl: logoUrl(),
    }),
  };
}

export async function handleEmailSend(
  job: Pick<JobRow, "id" | "payload" | "idempotency_key">,
  ctx: Pick<JobContext, "log">,
  opts: { sql?: Sql; now?: number } = {},
): Promise<JobResult> {
  const parsed = payloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid email_send payload");
  const p = parsed.data;
  const sql = opts.sql ?? service();
  const booking = await bookingById(sql, p.bookingId);
  if (!booking) return skip("booking_not_found");
  const now = opts.now ?? Date.now();
  const reason = skipReason(p, booking, now);
  if (reason) return skip(reason);
  if (p.template === "booking_reminder" || p.template === "host_booking_reminder") {
    // Turning a channel or reminder time off also stops reminders already queued.
    const audience = p.template === "booking_reminder" ? "merchant" : "agent";
    const disabled = reminderDisabledReason(await loadReminderSettings(sql, p.bookingId), audience, "email", p.offsetMin);
    if (disabled) return skip(disabled);
  }

  let email: OutgoingEmail & { to: string };
  const idempotencyKey = `email_send:${job.idempotency_key ?? job.id}`;
  if (p.recipient === "invitee") {
    if (p.template.startsWith("host_")) {
      throw new PermanentJobError("Host template addressed to the invitee");
    }
    let change: Awaited<ReturnType<typeof loadHostChange>> = null;
    if (p.template === "booking_host_changed") {
      if (!p.swap) throw new PermanentJobError("booking_host_changed needs payload.swap");
      change = await loadHostChange(sql, booking.id, p.swap);
      // A later swap replaced this swap's new host and sends its own email.
      if (!change) return skip("superseded");
    }
    if (await awaitingTeamsLink(sql, p, booking, now)) {
      // Does not use up an attempt; the job runs again after the delay.
      throw new DeferJobError("Waiting for the Teams meeting link", TEAMS_LINK_RECHECK_SECONDS);
    }
    const rendered = change ? await renderHostChangedEmail({ ...(await buildInviteeData(sql, booking)), ...change }) : await inviteeEmail(sql, p, booking);
    // Replies to a host change reach the new host (spec 9).
    const replyTo = replyAddress(change?.newHostEmail) ?? (await hostReplyTo(sql, booking.id));
    email = { to: booking.invitee_email, ...(replyTo ? { replyTo } : {}), ...rendered, idempotencyKey, tag: p.template };
  } else {
    if (p.template === "booking_host_changed") throw new PermanentJobError("Invitee template addressed to a host");
    if (p.template === "host_booking_removed" && !p.swap) throw new PermanentJobError("host_booking_removed needs payload.swap");
    if (p.template === "host_outlook_failed" && p.outlook) {
      // An admin may have retried the job, or a later job (the reconcile cron) repaired the
      // calendar, before this email went out. A job still in progress may die again, so the
      // email goes out then.
      const [state] = await sql<{ recovered: boolean }[]>`
        select (j.status = 'succeeded' or ${laterOutlookJob(sql, ["succeeded"])}) as recovered from app.jobs j where j.id = ${p.outlook.jobId}
      `;
      if (state?.recovered) return skip("outlook_job_recovered");
    }
    if (!(await isActiveUser(sql, p.recipient.userId))) return skip("host_inactive");
    let host: { rendered: RenderedEmail; to: string } | null;
    if (p.template === "host_booking_removed" && p.swap) {
      host = await removedHostEmail(sql, booking, p.recipient.userId, p.swap);
      // Back on the booking after a later swap: the notice no longer applies.
      if (!host) return skip("not_removed");
    } else {
      host = await hostEmail(sql, p, booking, p.recipient.userId, now);
      if (!host) return skip("not_a_host");
    }
    // Replies reach the merchant. The Outlook failure alert and the removal notice can go to a
    // host who is no longer on the booking, so they keep the default (EMAIL_FROM).
    const internal = p.template === "host_outlook_failed" || p.template === "host_booking_removed";
    const replyTo = internal ? undefined : replyAddress(booking.invitee_email);
    email = { to: host.to, ...(replyTo ? { replyTo } : {}), ...host.rendered, idempotencyKey, tag: p.template };
  }

  ctx.log({ request: { template: p.template, to: redactEmail(email.to), locale: booking.language } });
  const sent = await sendEmail(email);
  ctx.log({ responseCode: sent.skipped ? 0 : 200 });
  return { result: { sent: !sent.skipped, providerId: sent.id } };
}

/** Job handlers owned by the email module. Keys are job kinds. */
export const emailHandlers: Record<string, JobHandler> = {
  email_send: (job, ctx) => handleEmailSend(job, ctx),
  partner_email: (job, ctx) => handlePartnerEmail(job, ctx),
};
