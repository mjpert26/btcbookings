import "server-only";
import { z } from "zod";
import { service, type Db, type Sql } from "@/server/db/client";
import { env } from "@/server/env";
import { integrationSettings } from "@/server/settings/integrations";
import { launchSwitches, type LaunchSwitches } from "@/server/settings/switches";
import { signRequest } from "@/server/crypto/hmac";
import { enqueue } from "@/server/jobs/queue";
import {
  DeferJobError,
  PermanentJobError,
  RetryAfterError,
  type JobContext,
  type JobHandler,
  type JobRow,
} from "@/server/jobs/types";
import { reportN8nOutcome } from "@/server/salesforce/circuit-breaker";
import { n8nLeadUrl } from "@/server/salesforce/readiness";
import { sfLeadMaxAttempts, sfLeadRetryDelaySeconds } from "@/server/salesforce/retry";
import {
  buildLeadPayload,
  getEffectiveSfSettings,
  ID_PREFIX,
  isSalesforceId,
  SfSettingsError,
  type LeadPayload,
  type SfSettingsRow,
} from "@/server/salesforce/settings";
import { latestRescheduledBooking, leadPartner, loadAnswers, loadBooking, loadPrimaryHost } from "@/server/salesforce/booking-data";
import { decidePartnerEmails, type PartnerCheck, type PartnerLeadStatus } from "@/server/salesforce/partner-extras";
import { answerMatchedBy, leadLinkOutcome, type LeadMatchedBy } from "@/server/salesforce/lead-link";
import { LEAD_ID_NOT_HONOURED } from "@/lib/launch-reasons";

/**
 * sf_lead_create: sends one booking to the n8n lead workflow, which matches, updates or
 * creates the Lead in Salesforce according to the event type's lead_mode. The app never
 * talks to Salesforce directly.
 *
 * Payload: { bookingId, isReschedule? }. isReschedule marks the job of a rescheduled
 * booking; n8n then only updates an existing open Lead.
 *
 * Reschedule chains: the newest booking's job owns the Salesforce work for the invitee.
 *   - A job of an earlier booking that runs after the reschedule (a retry, or a job that
 *     was already running) ends with result.skipped = 'superseded_by_reschedule'.
 *   - Before it calls n8n, the newest booking's job supersedes earlier jobs still waiting
 *     to run, and waits (without using an attempt) while one is running.
 *   - When an earlier booking's first-booking job never produced a Lead (superseded, or
 *     dead after failing), an isReschedule job takes over its intent and is sent as a
 *     first booking, so the invitee is still matched or created once.
 *
 * Outcomes (bookings.sf_lead_status):
 *   created    n8n returned created or existing; sf_lead_id is stored.
 *   updated    An existing open Lead was matched and marked Meeting Booked; its Id is stored.
 *   duplicate  Salesforce rejected the Lead as a duplicate; the matched Lead Id is stored
 *              when n8n supplies one. Not retried.
 *   failed     Permanent rejection, or retries exhausted.
 *   skipped    Booking cancelled before the send, lead creation disabled since enqueue, or
 *              n8n skipped the booking (converted Lead, or no open Lead in update-only mode
 *              or on a reschedule; the job result holds reason and matchedConvertedId).
 *
 * Partner emails (docs/partner-extras.md): when the page has a partner email option on, the
 * created, updated, skipped and duplicate outcomes enqueue partner_email jobs in the same
 * transaction that records the outcome (recordOutcome). The job result then holds
 * partnerCheck (what the n8n duplicate check found) and partnerEmails (one note per option).
 * A reschedule job sends no check; it carries the Lead the first booking's check protected
 * (options.partnerProtectLeadId, chainProtectedLeadId), so n8n keeps that Lead's owner and
 * ISO again.
 *
 * Requested Lead Id (spec 4.3, A11): an admin's API booking may name its Lead
 * (bookings.sf_lead_id_requested, copied along the reschedule chain). While SF_LEAD_ID_MATCH
 * is on, the job sends it as a top-level leadId with contract 2, and n8n matches that Lead by
 * Id or skips; it never creates a Lead in its place. While the switch is off the booking is
 * sent exactly as a booking without the field. The answer to such a request is recorded only
 * when it is an update matched by that Id (sf_lead_matched_by 'lead_id') or a skip with
 * lead_id_not_found, converted_lead or lead_contact_mismatch (result.leadLink holds the
 * reason; no partner email for a contact mismatch). Any other answer fails the job with
 * lead_id_not_honoured and links no Lead (src/server/salesforce/lead-link.ts).
 */

export const SF_LEAD_JOB_KIND = "sf_lead_create";
export const SF_LEAD_TIMEOUT_MS = 20_000;
/** Delay while an earlier booking of the same reschedule chain still has a lead job in flight. */
export const SF_LEAD_PREDECESSOR_WAIT_SECONDS = 60;

export type SalesforceJobDeps = {
  fetch?: typeof fetch;
  /** Unix seconds, for signing. */
  now?: () => number;
  sql?: Sql;
  timeoutMs?: number;
  /** SF_LEAD_ID_MATCH; launchSwitches() (Admin > Settings, 30-second cache) by default. */
  switches?: () => Promise<Pick<LaunchSwitches, "sfLeadIdMatch">>;
};

const payloadSchema = z.object({
  bookingId: z.string().uuid(),
  isReschedule: z.boolean().optional(),
  /**
   * A reschedule job of a 'create'-mode page whose chain has a requested Lead Id
   * (enqueueSfLeadOnReschedule). It only sends that Id: while SF_LEAD_ID_MATCH is off it ends
   * without a request or a status change, and other jobs treat it as absent.
   */
  leadIdOnly: z.boolean().optional(),
});

const responseSchema = z.object({
  status: z.enum(["created", "existing", "updated", "skipped", "duplicate", "error"]),
  leadId: z.string().nullish(),
  matchedRecordId: z.string().nullish(),
  /** skipped: the converted Lead that matched the invitee's email. */
  matchedConvertedId: z.string().nullish(),
  /** skipped: converted_lead, no_open_lead or reschedule_no_open_lead. */
  reason: z.string().max(200).nullish(),
  error: z.string().nullish(),
  retryable: z.boolean().nullish(),
  problems: z.array(z.string()).nullish(),
  /** How the Lead was found (Lead Create step 2); older workflows send none. Unknown values read as null. */
  matchedBy: z.enum(["lead_id", "email", "created"]).nullish().catch(null),
  /** The request's contract, echoed by Lead Create step 2. */
  contract: z.number().int().nullish().catch(null),
  /** Partner duplicate check (options.partnerDuplicateCheck); null when the option is off. */
  partnerCheck: z
    .object({
      kind: z.enum(["lead_recent", "lead_stale", "opp_recent", "opp_stale", "none", "unavailable"]),
      recordType: z.enum(["lead", "opportunity"]).nullish(),
      recordId: z.string().max(18).nullish(),
      noteDays: z.number().nullish(),
      matchedBy: z.enum(["email", "phone"]).nullish(),
    })
    .nullish()
    // A malformed partnerCheck must never block recording the lead outcome.
    .catch(null),
});
export type LeadWebhookResponse = z.infer<typeof responseSchema>;

/**
 * A failure that is retried on the lead retry schedule (src/server/salesforce/retry.ts),
 * which spans more than a day, instead of the generic job backoff.
 */
class RetryableLeadError extends RetryAfterError {
  constructor(message: string, job: Pick<JobRow, "attempts" | "max_attempts">) {
    super(message, sfLeadRetryDelaySeconds(job.attempts, job.max_attempts));
    this.name = "RetryableLeadError";
  }
}

/**
 * Records the lead outcome on the booking and on the bookings rescheduled from it that have
 * no sf_lead_create job of their own (for example a reschedule in 'create' mode), so those
 * do not stay "pending" forever. A later booking with its own job keeps its own outcome,
 * and so do the bookings after it.
 */
async function setLeadStatus(
  db: Db,
  bookingId: string,
  status: string,
  leadId?: string | null,
  /** How Lead Create found `leadId`; recorded only together with a Lead Id. */
  matchedBy?: LeadMatchedBy | null,
): Promise<void> {
  await db`
    with recursive chain(id) as (
      select ${bookingId}::uuid
      union
      select b.id from app.bookings b join chain c on b.rescheduled_from_id = c.id
      where not exists (
        select 1 from app.jobs j
        where j.kind = ${SF_LEAD_JOB_KIND} and j.booking_id = b.id and coalesce(j.payload ->> 'leadIdOnly', '') <> 'true'
      )
    )
    update app.bookings set sf_lead_status = ${status}, sf_lead_id = coalesce(${leadId ?? null}, sf_lead_id),
           sf_lead_matched_by = case when ${leadId ?? null}::text is null then sf_lead_matched_by else ${matchedBy ?? null} end
    where id in (select id from chain)
  `;
}

/**
 * Records a final lead outcome (created, updated, skipped or duplicate) and, in the same
 * transaction, enqueues the partner emails the page's options and the outcome call for
 * (decidePartnerEmails). Each email job is keyed by booking and family, so an outcome that
 * is recorded again (an admin retry answered from n8n's Redis record) sends nothing twice.
 * Returns one note per enabled option for the job result.
 */
async function recordOutcome(
  sql: Sql,
  a: {
    bookingId: string;
    status: "created" | "updated" | "skipped" | "duplicate";
    leadId?: string | null;
    /** The status n8n reported: "existing" is stored as created. */
    responseStatus: PartnerLeadStatus;
    isReschedule: boolean;
    partnerCheck: PartnerCheck | null;
    settings: SfSettingsRow;
    matchedBy?: LeadMatchedBy | null;
    /** No partner email for this outcome; each enabled option notes this reason instead. */
    partnerEmailsSkipped?: string;
  },
): Promise<Record<string, unknown>[]> {
  return (await sql.begin(async (tx) => {
    await setLeadStatus(tx, a.bookingId, a.status, a.leadId, a.matchedBy);
    if (a.partnerEmailsSkipped) {
      const families = [a.settings.partner_notify_lead_created ? "lead_created" : null, a.settings.partner_duplicate_check ? "duplicate" : null];
      return families.filter((f) => f !== null).map((family) => ({ family, skipped: a.partnerEmailsSkipped }));
    }
    // The newest booking of the reschedule chain decides: a booking that was rescheduled
    // while n8n was working and whose new booking is cancelled gets no email.
    const latest = await latestRescheduledBooking(tx, a.bookingId, { forUpdate: true });
    const plans = decidePartnerEmails({
      settings: a.settings,
      status: a.responseStatus,
      isReschedule: a.isReschedule,
      leadId: a.leadId ?? null,
      partnerCheck: a.partnerCheck,
      bookingStatus: latest?.status ?? "cancelled",
    });
    const notes: Record<string, unknown>[] = [];
    for (const plan of plans) {
      if (!plan.template) {
        notes.push({ family: plan.family, skipped: plan.skipped });
        continue;
      }
      const jobId = await enqueue(tx, {
        kind: "partner_email",
        payload: { bookingId: a.bookingId, template: plan.template },
        idempotencyKey: `partner_email:${a.bookingId}:${plan.family}`,
        bookingId: a.bookingId,
      });
      notes.push({ family: plan.family, template: plan.template, jobId });
    }
    return notes;
  })) as Record<string, unknown>[];
}

/** An earlier booking of a reschedule chain and its sf_lead_create job, if any. */
export type ChainEntry = {
  booking_id: string;
  depth: number;
  sf_lead_id: string | null;
  sf_lead_status: string | null;
  job_id: string | null;
  job_status: string | null;
  job_payload: { isReschedule?: boolean } | null;
  job_result: Record<string, unknown> | null;
};

/**
 * The bookings this booking was rescheduled from, nearest first, with their lead jobs. Also used
 * by the owner sync (src/server/salesforce/owner-sync.ts) for the chain's partner protection.
 */
export async function predecessorChain(db: Db, bookingId: string): Promise<ChainEntry[]> {
  return db<ChainEntry[]>`
    with recursive chain(id, depth) as (
      select rescheduled_from_id, 1 from app.bookings where id = ${bookingId} and rescheduled_from_id is not null
      union all
      select b.rescheduled_from_id, c.depth + 1
      from app.bookings b join chain c on b.id = c.id
      where b.rescheduled_from_id is not null and c.depth < 100
    )
    select c.id as booking_id, c.depth, b.sf_lead_id, b.sf_lead_status,
           j.id as job_id, j.status::text as job_status, j.payload as job_payload, j.result as job_result
    from chain c
    join app.bookings b on b.id = c.id
    left join lateral (
      select x.id, x.status, x.payload, x.result from app.jobs x
      where x.kind = ${SF_LEAD_JOB_KIND} and x.booking_id = c.id
      order by x.created_at desc
      limit 1
    ) j on true
    order by c.depth
  `;
}

/**
 * True when an earlier booking's first-booking lead job never produced a Lead, so the
 * caller's isReschedule job should take over and send the booking as a first booking.
 * Walks back from the nearest earlier booking: a superseded reschedule job passes the
 * decision to the booking before it; a superseded first-booking job, or a dead one that
 * did not end as a duplicate, means the intent is still open. A Lead, a booking without a
 * lead job, or a job with a final outcome means the reschedule only updates.
 */
export function chainCreateIntentOpen(chain: ChainEntry[]): boolean {
  for (const p of chain) {
    if (p.sf_lead_id || !p.job_id) return false;
    const superseded = p.job_status === "succeeded" && p.job_result?.skipped === "superseded_by_reschedule";
    if (p.job_payload?.isReschedule === true) {
      if (superseded) continue;
      return false;
    }
    if (superseded) return true;
    return p.job_status === "dead" && p.sf_lead_status !== "duplicate";
  }
  return false;
}

/**
 * Marks waiting lead jobs (pending, or failed and waiting to retry) of the given earlier
 * bookings as superseded by `newBookingId`, and those bookings' lead status 'skipped' when
 * they have no Lead. The conditional update is safe against a worker claiming a job at the
 * same moment: once a job is running it no longer matches. Returns the superseded jobs.
 */
async function supersedeWaitingJobs(
  db: Db,
  bookingIds: string[],
  newBookingId: string,
): Promise<{ booking_id: string; payload: { isReschedule?: boolean } }[]> {
  if (!bookingIds.length) return [];
  const rows = await db<{ booking_id: string; payload: { isReschedule?: boolean } }[]>`
    update app.jobs set status = 'succeeded', locked_until = null,
           result = ${db.json({ skipped: "superseded_by_reschedule", bookingId: newBookingId })}
    where kind = ${SF_LEAD_JOB_KIND} and booking_id = any(${bookingIds}::uuid[]) and status in ('pending', 'failed')
    returning booking_id, payload
  `;
  if (rows.length) {
    await db`
      update app.bookings set sf_lead_status = 'skipped'
      where id = any(${rows.map((r) => r.booking_id)}::uuid[]) and sf_lead_id is null
    `;
  }
  return rows;
}

/**
 * True when a booking rescheduled from this one (directly or later) has its own lead job. A
 * leadIdOnly job counts only while SF_LEAD_ID_MATCH is on: while the switch is off it sends
 * nothing, so this booking's job runs as it did before such jobs existed.
 */
async function laterBookingOwnsLead(db: Db, bookingId: string, deps: SalesforceJobDeps): Promise<boolean> {
  const [row] = await db<{ plain: boolean | null; lead_id_only: boolean | null }[]>`
    with recursive later(id, depth) as (
      select id, 1 from app.bookings where rescheduled_from_id = ${bookingId}
      union all
      select b.id, l.depth + 1 from app.bookings b join later l on b.rescheduled_from_id = l.id
      where l.depth < 100
    )
    select bool_or(coalesce(j.payload ->> 'leadIdOnly', '') <> 'true') as plain,
           bool_or(coalesce(j.payload ->> 'leadIdOnly', '') = 'true') as lead_id_only
    from app.jobs j
    where j.kind = ${SF_LEAD_JOB_KIND} and j.booking_id in (select id from later)
  `;
  if (row?.plain) return true;
  return row?.lead_id_only === true && (await sfLeadIdMatchOn(deps));
}

/** Summary of the request for job_attempts. Field names and flags only, never values. */
export function redactedSummary(url: string, payload: LeadPayload): Record<string, unknown> {
  return {
    method: "POST",
    url,
    mode: payload.mode,
    isReschedule: payload.isReschedule,
    leadFields: Object.keys(payload.lead).sort(),
    ownerMode: payload.owner.mode,
    autoAssign: payload.autoAssign,
    campaign: Boolean(payload.campaignId),
    options: { ...payload.options, partnerProtectLeadId: payload.options.partnerProtectLeadId !== null },
    noteText: Boolean(payload.noteText),
    // Contract 2 (spec 4.3): that a Lead Id was sent, not the Id.
    ...(payload.leadId ? { contract: 2, leadIdSent: true } : {}),
  };
}

/**
 * The Lead whose owner and ISO a reschedule job must keep (D9, docs/partner-extras.md). The
 * first booking's partner duplicate check found a recent Lead and the match path updated that
 * same Lead, so n8n kept its owner and ISO and the partner was told it stays with its current
 * owner. Reschedule jobs do not run the check, so they carry that Lead's Id instead.
 *
 * Walks back from the nearest earlier booking to the job that handled the first booking: the
 * first job without isReschedule (the original job, or a later one that took over its
 * intent). Reschedule jobs and bookings without a lead job are passed over. Returns null when
 * that job did not protect a Lead.
 */
export function chainProtectedLeadId(chain: ChainEntry[]): string | null {
  for (const p of chain) {
    if (!p.job_id || p.job_payload?.isReschedule === true) continue;
    const r = p.job_result ?? {};
    const check = r.partnerCheck && typeof r.partnerCheck === "object" ? (r.partnerCheck as Record<string, unknown>) : null;
    const protectedLead =
      r.status === "updated" &&
      check?.kind === "lead_recent" &&
      check.recordType === "lead" &&
      isSalesforceId(r.leadId, [ID_PREFIX.lead]) &&
      check.recordId === r.leadId;
    return protectedLead ? (r.leadId as string) : null;
  }
  return null;
}

/**
 * The requested Lead Id this job sends to Lead Create (contract 2, spec 4.3), or null for
 * today's request. Only bookings with sf_lead_id_requested read SF_LEAD_ID_MATCH, at run time,
 * so turning the switch off stops sending the Id at once, also for jobs already queued. A
 * switch that cannot be read yet (IntegrationSettingUnavailableError) fails the attempt before
 * anything is sent, and the job retries.
 */
async function leadIdToSend(sql: Sql, bookingId: string, deps: SalesforceJobDeps): Promise<string | null> {
  const [row] = await sql<{ sf_lead_id_requested: string | null }[]>`
    select sf_lead_id_requested from app.bookings where id = ${bookingId}
  `;
  if (!row?.sf_lead_id_requested) return null;
  return (await sfLeadIdMatchOn(deps)) ? row.sf_lead_id_requested : null;
}

/** SF_LEAD_ID_MATCH, read when the job runs. */
async function sfLeadIdMatchOn(deps: SalesforceJobDeps): Promise<boolean> {
  const { sfLeadIdMatch } = await (deps.switches ?? (() => launchSwitches()))();
  return sfLeadIdMatch;
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(1, Math.min(3600, Math.ceil((at - Date.now()) / 1000)));
}

export function createSalesforceHandlers(deps: SalesforceJobDeps = {}): Record<string, JobHandler> {
  const handler: JobHandler = async (job: JobRow, ctx: JobContext) => {
    const sql = deps.sql ?? service();
    const isFinalAttempt = job.attempts >= job.max_attempts;

    const parsed = payloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new PermanentJobError("Invalid sf_lead_create payload");
    const { bookingId } = parsed.data;
    let isReschedule = parsed.data.isReschedule === true;

    const booking = await loadBooking(sql, bookingId);
    if (!booking) throw new PermanentJobError("Booking not found");
    // The jobs_skip_imported_bookings trigger keeps these jobs out; this is a second guard.
    if (booking.import_source) return { result: { skipped: "imported_booking" } };

    // A 'create'-mode reschedule job that exists only to send the requested Lead Id: while
    // SF_LEAD_ID_MATCH is off it calls nothing and changes nothing, so the booking is handled
    // exactly as before (when no such job existed).
    let leadId: string | null | undefined;
    if (parsed.data.leadIdOnly === true) {
      leadId = await leadIdToSend(sql, bookingId, deps);
      if (!leadId) return { result: { skipped: "lead_id_match_off" } };
    }

    // A transient n8n failure: retried, and counted by the Salesforce lane's circuit breaker
    // (reportN8nOutcome; the definite answers below report "answered").
    const fail = async (err: Error): Promise<never> => {
      reportN8nOutcome("transient");
      if (isFinalAttempt) await setLeadStatus(sql, bookingId, "failed");
      throw err;
    };

    // A reschedule updates the Lead the booking already carries, so only a first booking
    // stops here once it has a Lead.
    if (booking.sf_lead_id && !isReschedule) {
      // A retried job for a booking that already has a Lead must not create another one.
      await sql`
        update app.bookings set sf_lead_status = 'created'
        where id = ${bookingId} and coalesce(sf_lead_status, 'pending') in ('pending', 'failed')
      `;
      return { result: { skipped: "already_has_lead", leadId: booking.sf_lead_id } };
    }
    // The booking was rescheduled and a later booking's job owns the Salesforce work. Only
    // this booking's own status is touched; the later bookings keep their own outcomes.
    if (booking.status === "rescheduled" && (await laterBookingOwnsLead(sql, bookingId, deps))) {
      await sql`
        update app.bookings set sf_lead_status = 'skipped'
        where id = ${bookingId} and sf_lead_id is null and coalesce(sf_lead_status, 'pending') = 'pending'
      `;
      return { result: { skipped: "superseded_by_reschedule" } };
    }
    if (booking.status === "cancelled") {
      await setLeadStatus(sql, bookingId, "skipped");
      return { result: { skipped: "booking_cancelled" } };
    }

    const effective = await getEffectiveSfSettings(booking.event_type_id, sql);
    if (!effective.settings || !effective.settings.create_sf_lead) {
      await setLeadStatus(sql, bookingId, "skipped");
      return { result: { skipped: "lead_creation_disabled" } };
    }
    let tookOver = false;
    let protectLeadId: string | null = null;
    if (booking.rescheduled_from_id) {
      let chain = await predecessorChain(sql, bookingId);
      // Earlier jobs still waiting to run are superseded now rather than after their backoff.
      const superseded = await supersedeWaitingJobs(
        sql,
        chain.filter((p) => p.job_status === "pending" || p.job_status === "failed").map((p) => p.booking_id),
        bookingId,
      );
      if (superseded.length) chain = await predecessorChain(sql, bookingId);
      // Wait for a running earlier job, so an update never overtakes the Lead it creates.
      // The wait does not use up this job's attempts.
      if (chain.some((p) => p.job_status === "running")) {
        throw new DeferJobError("Waiting for the Salesforce job of the original booking", SF_LEAD_PREDECESSOR_WAIT_SECONDS);
      }
      if (isReschedule && !booking.sf_lead_id && chainCreateIntentOpen(chain)) {
        // The original booking never got its Lead: send this booking as a first booking.
        isReschedule = false;
        tookOver = true;
        await sql`update app.jobs set payload = payload - 'isReschedule' where id = ${job.id}`;
      }
      if (isReschedule) protectLeadId = chainProtectedLeadId(chain);
    }
    if (leadId === undefined) leadId = await leadIdToSend(sql, bookingId, deps);
    if (isReschedule && effective.settings.lead_mode === "create" && !leadId) {
      // The settings changed to "always create" after the reschedule; that mode sends a
      // reschedule only to update the Lead the booking requested by Id (spec 4.3).
      await setLeadStatus(sql, bookingId, "skipped");
      return { result: { skipped: "reschedule_in_create_mode" } };
    }

    const { answers, questions } = await loadAnswers(sql, bookingId);
    const partner = leadPartner(booking);

    let payload: LeadPayload;
    try {
      payload = buildLeadPayload({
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
        host: await loadPrimaryHost(sql, bookingId),
        answers,
        questions,
        partner,
        isReschedule,
        partnerProtectLeadId: protectLeadId,
        leadId,
        settings: effective.settings,
      });
    } catch (err) {
      if (err instanceof SfSettingsError) {
        await setLeadStatus(sql, bookingId, "failed");
        throw new PermanentJobError(`Invalid Salesforce settings: ${err.message}`);
      }
      throw err;
    }

    // The n8n URL is environment-only; the signing secret can also be set in Admin > Settings.
    const url = n8nLeadUrl(env());
    ctx.log({ request: redactedSummary(url, payload) });

    const signingSecret = (await integrationSettings()).N8N_SIGNING_SECRET;
    if (!signingSecret) return fail(new RetryableLeadError("N8N_SIGNING_SECRET is not configured", job));

    const rawBody = JSON.stringify(payload);
    const headers: Record<string, string> = {
      "content-type": "application/json",
      "idempotency-key": bookingId,
      ...signRequest(signingSecret, rawBody, deps.now?.()),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? SF_LEAD_TIMEOUT_MS);
    let res: Response;
    let text: string;
    try {
      res = await (deps.fetch ?? fetch)(url, { method: "POST", headers, body: rawBody, signal: controller.signal });
      text = await res.text();
    } catch (err) {
      const reason = (err as Error).name === "AbortError" ? "timed out" : (err as Error).message;
      return fail(new RetryableLeadError(`n8n request failed: ${reason}`, job));
    } finally {
      clearTimeout(timer);
    }
    ctx.log({ responseCode: res.status });

    // 401: n8n could not verify the signature (the secrets differ, or the clocks are skewed).
    // Its contract body says retryable:false, but this is configuration that gets fixed, so
    // the job keeps retrying on the lead schedule instead of failing on the first attempt.
    if (res.status === 401) {
      return fail(
        new RetryableLeadError(
          "n8n rejected the request signature (HTTP 401). Check that N8N_SIGNING_SECRET matches BTC_SCHEDULER_N8N_SIGNING_SECRET in n8n.",
          job,
        ),
      );
    }

    let body: LeadWebhookResponse | null = null;
    try {
      const json = responseSchema.safeParse(JSON.parse(text));
      if (json.success) body = json.data;
    } catch {
      body = null;
    }

    if (!body) {
      if (res.status === 429) {
        const after = parseRetryAfter(res.headers.get("retry-after"));
        if (after !== null) return fail(new RetryAfterError("n8n rate limited the request", after));
      }
      // 400, 413 and 422 without a contract body mean the request itself is unacceptable.
      if ([400, 413, 422].includes(res.status)) {
        reportN8nOutcome("answered");
        await setLeadStatus(sql, bookingId, "failed");
        throw new PermanentJobError(`n8n rejected the request (HTTP ${res.status})`);
      }
      // 5xx, 429 without Retry-After, 404 (workflow inactive): retry until fixed.
      return fail(new RetryableLeadError(`n8n returned HTTP ${res.status} without a valid response body`, job));
    }
    // A contract answer. A retryable error is reported as transient by fail() below.
    if (body.status !== "error" || body.retryable === false) reportN8nOutcome("answered");

    const result: Record<string, unknown> = {
      status: body.status,
      leadId: body.leadId ?? null,
      mode: payload.mode,
      ...(leadId ? { leadIdSent: true } : {}),
      ...(body.matchedBy ? { matchedBy: body.matchedBy } : {}),
      ...(body.contract ? { contract: body.contract } : {}),
      ...(isReschedule ? { isReschedule: true } : {}),
      ...(tookOver ? { tookOverOriginal: true } : {}),
      // Admin-only: the Lead whose owner and ISO this reschedule asked n8n to keep.
      ...(payload.options.partnerProtectLeadId ? { partnerProtectLeadId: payload.options.partnerProtectLeadId } : {}),
      ...(body.matchedRecordId ? { matchedRecordId: body.matchedRecordId } : {}),
      ...(isSalesforceId(body.matchedConvertedId, [ID_PREFIX.lead]) ? { matchedConvertedId: body.matchedConvertedId } : {}),
      ...(body.reason ? { reason: body.reason } : {}),
      ...(body.error ? { error: body.error } : {}),
      ...(body.problems?.length ? { problems: body.problems } : {}),
    };
    const partnerCheck: PartnerCheck | null = body.partnerCheck
      ? {
          kind: body.partnerCheck.kind,
          recordType: body.partnerCheck.recordType ?? null,
          recordId: body.partnerCheck.recordId ?? null,
          noteDays: body.partnerCheck.noteDays ?? null,
          matchedBy: body.partnerCheck.matchedBy ?? null,
        }
      : null;
    // Admin-only (Admin > Salesforce jobs): what the duplicate check found.
    if (partnerCheck) result.partnerCheck = partnerCheck;
    const outcome = async (
      status: "created" | "updated" | "skipped" | "duplicate",
      responseStatus: PartnerLeadStatus,
      outcomeLeadId?: string | null,
      extra: { matchedBy?: LeadMatchedBy | null; partnerEmailsSkipped?: string } = {},
    ) => {
      const notes = await recordOutcome(sql, {
        bookingId,
        status,
        leadId: outcomeLeadId,
        responseStatus,
        isReschedule,
        partnerCheck,
        settings: effective.settings!,
        matchedBy: extra.matchedBy ?? (outcomeLeadId ? answerMatchedBy(body) : null),
        partnerEmailsSkipped: extra.partnerEmailsSkipped,
      });
      if (notes.length) result.partnerEmails = notes;
    };

    // A request with a requested Lead Id (contract 2): only an update of that Lead matched by
    // its Id, or one of the three skips, is recorded (spec 4.3). Anything else came from a
    // workflow that did not use the Id: the job fails and no Lead is linked.
    if (leadId) {
      const link = leadLinkOutcome(leadId, body);
      switch (link.kind) {
        case "linked":
          await outcome("updated", "updated", link.leadId, { matchedBy: "lead_id" });
          return { result };
        case "skipped":
          result.leadLink = link.reason;
          // The Lead found by Id may belong to someone else: the partner hears nothing about it.
          await outcome("skipped", "skipped", null, {
            partnerEmailsSkipped: link.reason === "lead_contact_mismatch" ? link.reason : undefined,
          });
          return { result };
        case "not_honoured":
          result.leadLink = LEAD_ID_NOT_HONOURED;
          await setLeadStatus(sql, bookingId, "failed");
          throw new PermanentJobError(`${LEAD_ID_NOT_HONOURED}: ${link.detail}`, result);
        case "error":
          break;
      }
    }

    switch (body.status) {
      case "created":
      case "existing": {
        if (!isSalesforceId(body.leadId, [ID_PREFIX.lead])) {
          await setLeadStatus(sql, bookingId, "failed");
          throw new PermanentJobError(`n8n returned ${body.status} without a valid Lead Id`, result);
        }
        await outcome("created", body.status, body.leadId);
        return { result };
      }
      case "updated": {
        if (!isSalesforceId(body.leadId, [ID_PREFIX.lead])) {
          await setLeadStatus(sql, bookingId, "failed");
          throw new PermanentJobError("n8n returned updated without a valid Lead Id", result);
        }
        await outcome("updated", "updated", body.leadId);
        return { result };
      }
      case "skipped": {
        // A converted Lead, or no open Lead to update. A final outcome, not an error.
        await outcome("skipped", "skipped");
        return { result };
      }
      case "duplicate": {
        const leadId = isSalesforceId(body.leadId, [ID_PREFIX.lead]) ? body.leadId : null;
        // The outcome and any partner email commit before the job is marked dead.
        await outcome("duplicate", "duplicate", leadId);
        throw new PermanentJobError(`Duplicate in Salesforce: ${body.error ?? "matched an existing record"}`, result);
      }
      case "error": {
        const message = `Salesforce lead create failed: ${body.error ?? "unknown error"}`;
        if (body.retryable === false) {
          await setLeadStatus(sql, bookingId, "failed");
          throw new PermanentJobError(message, result);
        }
        return fail(new RetryableLeadError(message, job));
      }
    }
  };
  return { [SF_LEAD_JOB_KIND]: handler };
}

/** Job handlers owned by the salesforce module. Keys are job kinds. */
export const salesforceHandlers: Record<string, JobHandler> = createSalesforceHandlers();

/**
 * Called by the booking module inside its booking transaction. When the event type's
 * effective settings enable lead creation, marks the booking pending and enqueues one
 * sf_lead_create job keyed by the booking id. Returns the job id, or null when disabled
 * or already enqueued.
 */
export async function enqueueSfLeadIfEnabled(tx: Db, bookingId: string, eventTypeId: string): Promise<string | null> {
  const effective = await getEffectiveSfSettings(eventTypeId, tx);
  if (!effective.settings?.create_sf_lead) return null;
  const jobId = await enqueue(tx, {
    kind: SF_LEAD_JOB_KIND,
    payload: { bookingId },
    idempotencyKey: bookingId,
    maxAttempts: sfLeadMaxAttempts(),
    bookingId,
  });
  if (jobId) await tx`update app.bookings set sf_lead_status = 'pending' where id = ${bookingId} and sf_lead_id is null`;
  return jobId;
}

/**
 * Salesforce work for a reschedule. Call inside the reschedule transaction, after the new
 * booking is inserted. `settings` are the effective settings of the event type (after
 * variant inheritance).
 *
 * - Lead creation off: nothing.
 * - lead_mode 'create': nothing (reschedules never call Salesforce in that mode, as before),
 *   unless the booking has a requested Lead Id (spec 4.3). Then one job for the new booking
 *   with isReschedule and leadIdOnly, which sends the Id while SF_LEAD_ID_MATCH is on and
 *   otherwise ends without a request or status change. Nothing is superseded and the status
 *   is not set to pending here: the handler decides when it runs.
 * - The original booking is imported from Calendly: nothing.
 * - The original booking's own lead job has not run yet (pending, or waiting to retry) and
 *   it has no Lead: that job is superseded (marked succeeded with
 *   result.skipped = 'superseded_by_reschedule') and the new booking's job takes over its
 *   intent, so the booking is matched or created once, with the new time. The same holds
 *   when an earlier first-booking job is dead without a Lead (chainCreateIntentOpen).
 * - Otherwise: one job for the new booking with isReschedule = true, which n8n treats as
 *   update only. If the original job is still running, the new job waits for it and then
 *   decides again when it runs (see the handler).
 *
 * The job is keyed by the new booking's id, so it is enqueued once. Returns the job id, or
 * null when nothing was enqueued.
 */
export async function enqueueSfLeadOnReschedule(
  tx: Db,
  input: {
    oldBookingId: string;
    newBookingId: string;
    settings: Pick<SfSettingsRow, "create_sf_lead" | "lead_mode"> | null | undefined;
  },
): Promise<string | null> {
  const { settings, oldBookingId, newBookingId } = input;
  if (!settings?.create_sf_lead) return null;
  const [old] = await tx<{ import_source: string | null; sf_lead_id: string | null }[]>`
    select import_source, sf_lead_id from app.bookings where id = ${oldBookingId}
  `;
  if (!old || old.import_source) return null;

  if (settings.lead_mode === "create") {
    const [row] = await tx<{ sf_lead_id_requested: string | null }[]>`
      select sf_lead_id_requested from app.bookings where id = ${newBookingId}
    `;
    if (!row?.sf_lead_id_requested) return null;
    return enqueue(tx, {
      kind: SF_LEAD_JOB_KIND,
      payload: { bookingId: newBookingId, isReschedule: true, leadIdOnly: true },
      idempotencyKey: newBookingId,
      maxAttempts: sfLeadMaxAttempts(),
      bookingId: newBookingId,
    });
  }

  let isReschedule = true;
  if (!old.sf_lead_id) {
    const [superseded] = await supersedeWaitingJobs(tx, [oldBookingId], newBookingId);
    if (superseded) isReschedule = superseded.payload?.isReschedule === true;
    if (isReschedule && chainCreateIntentOpen(await predecessorChain(tx, newBookingId))) isReschedule = false;
  }

  const jobId = await enqueue(tx, {
    kind: SF_LEAD_JOB_KIND,
    payload: isReschedule ? { bookingId: newBookingId, isReschedule: true } : { bookingId: newBookingId },
    idempotencyKey: newBookingId,
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: newBookingId,
  });
  if (jobId) await tx`update app.bookings set sf_lead_status = 'pending' where id = ${newBookingId}`;
  return jobId;
}
