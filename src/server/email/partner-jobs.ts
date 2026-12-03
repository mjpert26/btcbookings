import "server-only";
import { z } from "zod";
import { DateTime } from "luxon";
import { service, type Db } from "@/server/db/client";
import { PermanentJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import { sendEmail } from "@/server/email/send";
import { renderPartnerEmail } from "@/server/email/templates/partner-notices";
import { latestRescheduledBooking, leadPartner, loadAnswers, loadBooking, loadPrimaryHost, type LeadBookingRow } from "@/server/salesforce/booking-data";
import { PARTNER_EMAIL_TEMPLATES, type PartnerEmailTemplate } from "@/server/salesforce/partner-extras";
import {
  buildLeadPayload,
  COMPANY_QUESTION_KEYS,
  getEffectiveSfSettings,
  SF_TIMEZONE,
  SfSettingsError,
  type SfSettingsRow,
} from "@/server/salesforce/settings";

/**
 * partner_email: one partner notification (docs/partner-extras.md). Enqueued by the
 * Salesforce lead job in the transaction that records the lead outcome. The payload holds
 * the booking id and the template the outcome decided; recipients, the page's options and
 * the booking data are read fresh, so turning an option off or emptying the recipients stops
 * emails that are still queued. When the booking was rescheduled, the newest booking of the
 * chain gives the status, time and host: no email once it is cancelled, otherwise the current
 * time. Sent through Resend from EMAIL_FROM, English only.
 */

const payloadSchema = z.object({
  bookingId: z.uuid(),
  template: z.enum(PARTNER_EMAIL_TEMPLATES),
});

function skip(reason: string): JobResult {
  return { result: { skipped: reason } };
}

/** The page option that must still be on for the template. */
function optionOn(settings: SfSettingsRow, template: PartnerEmailTemplate): boolean {
  return template === "partner_lead_created" ? settings.partner_notify_lead_created : settings.partner_duplicate_check;
}

/**
 * The Company the lead payload carries (mapping, static value, company question, then
 * "Unknown"). When the page's settings can no longer build a payload, the first company-like
 * answer is used instead.
 */
async function companyFor(sql: Db, booking: LeadBookingRow, settings: SfSettingsRow, host: { email: string; name: string } | null): Promise<string> {
  const { answers, questions } = await loadAnswers(sql, booking.id);
  try {
    const payload = buildLeadPayload({
      booking: {
        id: booking.id,
        startAt: booking.start_at,
        endAt: booking.end_at,
        inviteeName: booking.invitee_name,
        inviteeEmail: booking.invitee_email,
        inviteePhone: booking.invitee_phone,
        inviteeTimezone: booking.invitee_timezone,
        language: booking.language,
      },
      eventTypeName: booking.event_type_name,
      host,
      answers,
      questions,
      partner: leadPartner(booking),
      settings,
    });
    const company = payload.lead.Company;
    if (company !== null && company !== undefined && String(company).trim()) return String(company).trim();
  } catch (err) {
    if (!(err instanceof SfSettingsError)) throw err;
  }
  const key = COMPANY_QUESTION_KEYS.find((k) => answers[k]?.trim());
  return key ? answers[key].trim() : "Unknown";
}

/** Start time as the legacy partner emails show it, e.g. "Monday, October 5, 2026 at 10:00 AM". */
export function partnerStartEt(start: Date): string {
  return DateTime.fromJSDate(start, { zone: SF_TIMEZONE }).setLocale("en-US").toFormat("cccc, LLLL d, yyyy 'at' h:mm a");
}

export async function handlePartnerEmail(
  job: Pick<JobRow, "id" | "payload" | "idempotency_key">,
  ctx: Pick<JobContext, "log">,
  /** A connection or transaction to read with (tests); the service connection by default. */
  opts: { sql?: Db } = {},
): Promise<JobResult> {
  const parsed = payloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid partner_email payload");
  const { bookingId, template } = parsed.data;
  const sql = opts.sql ?? service();

  const booking = await loadBooking(sql, bookingId);
  if (!booking) return skip("booking_not_found");
  if (booking.import_source) return skip("imported_booking");
  const latest = await latestRescheduledBooking(sql, bookingId);
  if (!latest || latest.status === "cancelled") return skip("booking_cancelled");

  const { settings } = await getEffectiveSfSettings(booking.event_type_id, sql);
  if (!settings || !optionOn(settings, template)) return skip("partner_email_disabled");
  const to = settings.partner_email_to ?? [];
  if (!to.length) return skip("no_recipients");
  const bcc = settings.partner_email_bcc ?? [];

  const host = await loadPrimaryHost(sql, latest.id);
  const rendered = renderPartnerEmail(template, {
    inviteeName: booking.invitee_name,
    inviteeEmail: booking.invitee_email.trim().toLowerCase(),
    company: await companyFor(sql, booking, settings, host),
    repName: host?.name ?? "",
    startEt: partnerStartEt(latest.start_at),
  });

  // Counts only: partner addresses and merchant data are never logged.
  ctx.log({ request: { template, recipients: to.length, bcc: bcc.length } });
  const sent = await sendEmail({
    to,
    bcc,
    ...(settings.partner_email_reply_to ? { replyTo: settings.partner_email_reply_to } : {}),
    ...rendered,
    idempotencyKey: `partner_email:${job.idempotency_key ?? job.id}`,
    tag: template,
  });
  ctx.log({ responseCode: sent.skipped ? 0 : 200 });
  return { result: { sent: !sent.skipped, providerId: sent.id } };
}
