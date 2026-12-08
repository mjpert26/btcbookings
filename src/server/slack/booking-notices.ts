import "server-only";
import { z } from "zod";
import { service, type Db, type Sql } from "@/server/db/client";
import { env } from "@/server/env";
import { enqueue } from "@/server/jobs/queue";
import type { BookingNoticeEvent, JobPayloads } from "@/server/jobs/kinds";
import { DeferJobError, PermanentJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import { bookingById, eventInfo, type BookingRow } from "@/server/booking/view";
import { partnerNameForEventType } from "@/server/email/partner";
import { effectiveLeadMin } from "@/server/email/reminder-rules";
import {
  bookingNoticeText,
  describeLocation,
  HOST_DM_REMINDER_OFFSET_MIN,
  hostReminderText,
  type BookingNoticeData,
} from "@/server/slack/booking-notice-text";
import { deliverSlackDm, postToSlackChannel, skipped, slackClientOrNull, type SlackDeliveryDeps } from "@/server/slack/deliver";

/**
 * Slack booking notifications, the in-app replacement for the n8n "Calendly — Notifications"
 * flow:
 *
 * 1. A post to the bookings channel (SLACK_BOOKINGS_CHANNEL) when a booking is created,
 *    rescheduled, cancelled or reassigned (job kind slack_channel_post).
 * 2. A direct message to the assigned host at the same moments, when SLACK_HOST_DMS is "on"
 *    (slack_dm_send, template booking_notice). A reassignment messages the new host.
 * 3. A direct message to each host HOST_DM_REMINDER_OFFSET_MIN minutes before a booking, when
 *    SLACK_HOST_DMS is "on". It is an ordinary agent reminder job (slack_dm_send, template
 *    booking_reminder) with the same idempotency key as a Slack agent reminder set on the
 *    page, so a page that already has a Slack reminder at that offset gets one message, not
 *    two. Like every reminder it is cancelled on cancel, reschedule and reassignment
 *    (cancelPendingReminders) and recreated for the new booking or host.
 *
 * Both settings are unset by default, so nothing is queued until an admin sets them in
 * Admin > Settings. They are read in the caller's transaction when the jobs are queued, and
 * again when a job runs, so turning a setting off also stops messages already queued.
 *
 * A created, rescheduled or reassigned notice that has not gone out by the time the booking is
 * cancelled or rescheduled is skipped as superseded, so it never follows the newer notice.
 *
 * Every job carries the booking id, so the jobs_skip_imported_bookings trigger drops them
 * for bookings imported from Calendly (Calendly sent their notifications).
 *
 * Idempotency keys (unique per job kind):
 *   slack_channel_post  <bookingId>:slack_post:<event>[:<suffix>]
 *   slack_dm_send       <bookingId>:slack_notice:<event>:<userId>[:<suffix>]
 *                       <bookingId>:slack_dm:<userId>:<offsetMin>[:<suffix>]   (reminder; same format as
 *                                                                              enqueueAgentReminders)
 * A host reassignment passes its booking_reassign job id as the suffix.
 */

export type BookingNotifyConfig = {
  /** Slack channel id for booking posts, or null when unset. */
  channel: string | null;
  /** Whether hosts get direct messages. */
  hostDms: boolean;
};

const NOTIFY_KEYS = ["SLACK_BOOKINGS_CHANNEL", "SLACK_HOST_DMS"] as const;

/** True only for "on" (any case). */
export function isSwitchOn(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "on";
}

/**
 * The booking notification settings: the Admin > Settings value, else the Vercel value, as
 * resolved by integrationSettings(). Read directly on `db` (normally the booking transaction)
 * rather than through the cached resolver, so queuing never waits for a second pooled
 * connection while the booking transaction holds one. Only these two plain values are read.
 */
export async function bookingNotifyConfig(db: Db): Promise<BookingNotifyConfig> {
  const rows = await db<{ key: string; value_plain: string | null }[]>`
    select key, value_plain from app.integration_settings
    where key = any(${[...NOTIFY_KEYS]}::text[]) and not is_secret
  `;
  const panel = new Map(rows.map((r) => [r.key, r.value_plain ?? undefined]));
  const e = env();
  const channel = (panel.get("SLACK_BOOKINGS_CHANNEL") ?? e.SLACK_BOOKINGS_CHANNEL)?.trim() || null;
  return { channel, hostDms: isSwitchOn(panel.get("SLACK_HOST_DMS") ?? e.SLACK_HOST_DMS) };
}

/**
 * Current hosts of the booking (not reassigned away), primary first, limited to `userIds`
 * when given. Cancelled bookings keep their hosts, inactive.
 */
async function noticeRecipients(db: Db, bookingId: string, userIds?: string[]): Promise<string[]> {
  const rows = await db<{ user_id: string }[]>`
    select user_id from app.booking_hosts
    where booking_id = ${bookingId} and reassigned_at is null
      ${userIds ? db`and user_id = any(${userIds}::uuid[])` : db``}
    order by (role = 'primary') desc, user_id
  `;
  return [...new Set(rows.map((r) => r.user_id))];
}

/**
 * The host's reminder HOST_DM_REMINDER_OFFSET_MIN minutes before the start, for each user,
 * when that time is still in the future. Call only when host messages are on.
 */
export async function enqueueHostDmReminders(
  db: Db,
  input: { bookingId: string; startMs: number; userIds: string[]; now?: number; keySuffix?: string },
): Promise<void> {
  const offset = HOST_DM_REMINDER_OFFSET_MIN;
  const runAt = input.startMs - offset * 60_000;
  if (runAt <= (input.now ?? Date.now())) return;
  const sfx = input.keySuffix ? `:${input.keySuffix}` : "";
  for (const userId of new Set(input.userIds)) {
    const payload: JobPayloads["slack_dm_send"] = { template: "booking_reminder", bookingId: input.bookingId, userId, offsetMin: offset };
    await enqueue(db, {
      kind: "slack_dm_send",
      payload,
      // Same key as enqueueAgentReminders (side-effects.ts), so a page's own Slack reminder at
      // this offset and this one are a single job.
      idempotencyKey: `${input.bookingId}:slack_dm:${userId}:${offset}${sfx}`,
      bookingId: input.bookingId,
      runAt: new Date(runAt),
      maxAttempts: 5,
    });
  }
}

/**
 * Queues the Slack notifications for one booking change, inside the transaction that makes
 * the change: the channel post (when a channel is set), a direct message to each host (when
 * host messages are on) and, except for cancellations, the hosts' 5-minute reminders.
 *
 * `hostUserIds` limits the hosts messaged (the new host of a reassignment); without it every
 * current host is. `startMs` is required for the reminders.
 */
export async function enqueueBookingSlackNotices(
  db: Db,
  input: {
    bookingId: string;
    event: BookingNoticeEvent;
    hostUserIds?: string[];
    startMs?: number;
    now?: number;
    keySuffix?: string;
  },
): Promise<void> {
  const config = await bookingNotifyConfig(db);
  if (!config.channel && !config.hostDms) return;
  const { bookingId, event } = input;
  const sfx = input.keySuffix ? `:${input.keySuffix}` : "";

  if (config.channel) {
    const payload: JobPayloads["slack_channel_post"] = { template: "booking_notice", bookingId, event };
    await enqueue(db, { kind: "slack_channel_post", payload, idempotencyKey: `${bookingId}:slack_post:${event}${sfx}`, bookingId, maxAttempts: 5 });
  }
  if (!config.hostDms) return;

  const hosts = await noticeRecipients(db, bookingId, input.hostUserIds);
  for (const userId of hosts) {
    const payload: JobPayloads["slack_dm_send"] = { template: "booking_notice", bookingId, userId, event };
    await enqueue(db, {
      kind: "slack_dm_send",
      payload,
      idempotencyKey: `${bookingId}:slack_notice:${event}:${userId}${sfx}`,
      bookingId,
      maxAttempts: 5,
    });
  }
  if (event !== "cancelled" && input.startMs !== undefined) {
    await enqueueHostDmReminders(db, { bookingId, startMs: input.startMs, userIds: hosts, now: input.now, keySuffix: input.keySuffix });
  }
}

// ---------------------------------------------------------------------------
// Message data
// ---------------------------------------------------------------------------

/** Question keys whose answer is shown as the invitee's company (as in the Salesforce lead mapping). */
export const COMPANY_QUESTION_KEYS = ["company", "company_name", "business_name", "business"];

/**
 * Message data from fresh booking state. Times are shown in the recipient's zone, or in the
 * primary host's zone without a recipient (channel posts). Returns null when the recipient
 * is not a host of the booking (with `activeOnly`, not an active host).
 */
export async function loadBookingNoticeData(
  db: Db,
  b: BookingRow,
  opts: { recipientUserId?: string; activeOnly?: boolean } = {},
): Promise<BookingNoticeData | null> {
  const hosts = await db<{ user_id: string; name: string; timezone: string; active: boolean }[]>`
    select bh.user_id, u.name, u.timezone, bh.active
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${b.id} and bh.reassigned_at is null
    order by (bh.role = 'primary') desc, u.name
  `;
  const current = hosts.some((h) => h.active) ? hosts.filter((h) => h.active) : hosts;
  let timezone = current[0]?.timezone ?? "America/New_York";
  if (opts.recipientUserId) {
    const me = (opts.activeOnly ? hosts.filter((h) => h.active) : hosts).find((h) => h.user_id === opts.recipientUserId);
    if (!me) return null;
    timezone = me.timezone;
  }
  const info = await eventInfo(db, b.event_type_id);
  const partnerName = await partnerNameForEventType(db, b.event_type_id);
  const [extra] = await db<{ cancelled_by: string | null; previous_start: Date | null; company: string | null; previous_host: string | null }[]>`
    select b.cancelled_by,
           (select p.start_at from app.bookings p where p.id = b.rescheduled_from_id) as previous_start,
           -- The host most recently removed (manual swap or automatic reassignment), for "previously".
           (select u.name from app.booking_hosts r join app.users u on u.id = r.user_id
             where r.booking_id = b.id and r.reassigned_at is not null
             order by r.reassigned_at desc, u.name limit 1) as previous_host,
           (select a.value from app.booking_answers a
             where a.booking_id = b.id and lower(a.question_key) = any(${COMPANY_QUESTION_KEYS}::text[]) and btrim(a.value) <> ''
             order by array_position(${COMPANY_QUESTION_KEYS}::text[], lower(a.question_key)) limit 1) as company
    from app.bookings b where b.id = ${b.id}
  `;
  return {
    eventName: info?.name ?? "",
    partnerName,
    hostNames: current.map((h) => h.name),
    timezone,
    start: b.start_at,
    previousStart: extra?.previous_start ?? null,
    inviteeName: b.invitee_name,
    company: extra?.company ?? null,
    location: describeLocation(b),
    cancelledBy: extra?.cancelled_by ?? null,
    bookingUrl: `${env().APP_BASE_URL}/bookings/${b.id}`,
    previousHostName: extra?.previous_host ?? null,
  };
}

// ---------------------------------------------------------------------------
// Job handlers
// ---------------------------------------------------------------------------

/** How long after a notice is queued it may wait for the Teams link from the Outlook job. */
export const TEAMS_LINK_WAIT_SECONDS = 180;
const TEAMS_LINK_RETRY_SECONDS = 20;

/**
 * True when a Teams booking has no join link yet (or, after a reassignment, may still have the
 * previous host's link) while its Outlook job is still running and the notice is young, so it
 * is worth waiting briefly instead of sending "link in the Outlook invitation". Bounded by
 * TEAMS_LINK_WAIT_SECONDS after the notice job was created.
 */
async function waitForTeamsLink(sql: Sql, jobId: string, b: BookingRow, event: BookingNoticeEvent): Promise<boolean> {
  if (b.location_type !== "teams" || event === "cancelled") return false;
  if (b.online_meeting_url && event !== "reassigned") return false;
  const [row] = await sql<{ waiting: boolean }[]>`
    select j.created_at > now() - make_interval(secs => ${TEAMS_LINK_WAIT_SECONDS})
           and exists (
             select 1 from app.jobs g
             where g.kind = 'graph_event_upsert' and g.booking_id = ${b.id} and g.status in ('pending', 'running', 'failed')
           ) as waiting
    from app.jobs j where j.id = ${jobId}
  `;
  return row?.waiting ?? false;
}

export type BookingNoticeDeps = SlackDeliveryDeps & { sql?: Sql; now?: number };

const channelPostSchema = z.object({
  template: z.literal("booking_notice"),
  bookingId: z.uuid(),
  event: z.enum(["created", "rescheduled", "cancelled", "reassigned"]),
});

export const noticeDmSchema = channelPostSchema.extend({ userId: z.uuid() });

/** Common checks before a notice is sent. Returns the booking, or a job result to stop with. */
async function noticeBooking(
  sql: Sql,
  job: Pick<JobRow, "id">,
  p: { bookingId: string; event: BookingNoticeEvent },
  now: number,
): Promise<BookingRow | JobResult> {
  const booking = await bookingById(sql, p.bookingId);
  if (!booking) return skipped("booking_not_found");
  // A notice that could not go out before the meeting ended is no longer useful.
  if (now >= booking.end_at.getTime()) return skipped("meeting_over");
  // A booking cancelled or rescheduled before this notice went out (it waited for the Teams
  // link or for a retry) has a newer notice of its own. Sending this one now would announce a
  // meeting that no longer stands, after the cancellation or reschedule notice.
  if (p.event !== "cancelled" && (booking.status === "cancelled" || booking.status === "rescheduled")) {
    return skipped("superseded");
  }
  if (await waitForTeamsLink(sql, job.id, booking, p.event)) {
    throw new DeferJobError("Waiting for the Teams link", TEAMS_LINK_RETRY_SECONDS);
  }
  return booking;
}

function isBooking(v: BookingRow | JobResult): v is BookingRow {
  return !!v && typeof v === "object" && "event_type_id" in v;
}

/** slack_channel_post: the booking notice in the bookings channel. */
export async function handleSlackChannelPost(
  job: Pick<JobRow, "id" | "payload">,
  ctx: Pick<JobContext, "log">,
  deps: BookingNoticeDeps = {},
): Promise<JobResult> {
  const parsed = channelPostSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid slack_channel_post payload");
  const p = parsed.data;
  const sql = deps.sql ?? service();
  const config = await bookingNotifyConfig(sql);
  if (!config.channel) return skipped("channel_not_set");
  const booking = await noticeBooking(sql, job, p, deps.now ?? Date.now());
  if (!isBooking(booking)) return booking;
  const data = await loadBookingNoticeData(sql, booking);
  if (!data) return skipped("booking_not_found");
  const client = await slackClientOrNull(deps, "slack_channel_post");
  if (!client) return skipped("slack_not_configured");
  return postToSlackChannel(client, config.channel, bookingNoticeText(p.event, data), ctx);
}

/** slack_dm_send with template booking_notice: the booking notice to one host. */
export async function handleBookingNoticeDm(
  job: Pick<JobRow, "id">,
  p: z.infer<typeof noticeDmSchema>,
  ctx: Pick<JobContext, "log">,
  deps: BookingNoticeDeps = {},
): Promise<JobResult> {
  const sql = deps.sql ?? service();
  const config = await bookingNotifyConfig(sql);
  if (!config.hostDms) return skipped("host_dms_off");
  const booking = await noticeBooking(sql, job, p, deps.now ?? Date.now());
  if (!isBooking(booking)) return booking;
  const data = await loadBookingNoticeData(sql, booking, { recipientUserId: p.userId });
  if (!data) return skipped("not_a_host");
  const client = await slackClientOrNull(deps, "slack_dm_send");
  if (!client) return skipped("slack_not_configured");
  return deliverSlackDm(sql, client, { userId: p.userId, text: bookingNoticeText(p.event, data), bookingId: booking.id, jobId: job.id }, ctx);
}

/**
 * The host's reminder text for a slack_dm_send booking_reminder job that the page's own
 * reminder settings do not cover: returned only for the host-message offset while host
 * messages are on and the user is an active host. Null means skip.
 */
export async function hostDmReminderText(sql: Sql, b: BookingRow, userId: string, offsetMin: number, now: number): Promise<string | null> {
  if (offsetMin !== HOST_DM_REMINDER_OFFSET_MIN) return null;
  if (!(await bookingNotifyConfig(sql)).hostDms) return null;
  const data = await loadBookingNoticeData(sql, b, { recipientUserId: userId, activeOnly: true });
  if (!data) return null;
  return hostReminderText(data, effectiveLeadMin(b.start_at, offsetMin, now));
}
