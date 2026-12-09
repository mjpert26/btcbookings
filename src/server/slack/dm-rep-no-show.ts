import "server-only";
import { z } from "zod";
import { service } from "@/server/db/client";
import { env } from "@/server/env";
import type { JobContext, JobResult, JobRow } from "@/server/jobs/types";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";
import { formatNoticeTime, slackText } from "@/server/slack/booking-notice-text";
import { deliverSlackDm, skipped, slackClientOrNull } from "@/server/slack/deliver";
import { slackLink } from "@/server/slack/dm";
import { launchSwitches } from "@/server/settings/switches";

/**
 * slack_dm_send template rep_no_show: the rep a notify-mode rep no-show counts against (spec
 * 6.4 and 9). Sent whenever the bot token is set, regardless of SLACK_HOST_DMS, and only while
 * the record is active, in notify mode and charged to the recipient, and while REP_NO_SHOW_MODE is
 * still notify when the job runs (`skipped: mode_not_notify` otherwise), so switching to record or
 * off stops messages that are already queued. The text names the meeting
 * time in the rep's zone, the page and the invitee's name; never the invitee's email or phone.
 */
export const repNoShowDmSchema = z.object({ template: z.literal("rep_no_show"), bookingId: z.uuid(), userId: z.uuid(), noShowId: z.uuid() });
export type RepNoShowDm = z.infer<typeof repNoShowDmSchema>;

export type RepNoShowDmInput = { startAt: Date; timezone: string; pageName: string; inviteeName: string; bookingUrl: string };

/**
 * The rep's message (spec 9), with the time in the rep's zone. Names are escaped and kept on one
 * line; the invitee's email and phone are never included.
 */
export function repNoShowDmText(i: RepNoShowDmInput): string {
  return [
    `Rep no-show recorded for your meeting on ${formatNoticeTime(i.startAt, i.timezone)} (${slackText(i.pageName)}, ${slackText(i.inviteeName)}). ` +
      "Thirty minutes after the scheduled end the Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since the start. " +
      "If the meeting took place, update the Lead and tell your admin.",
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}

export async function handleRepNoShowDm(
  job: Pick<JobRow, "id" | "payload">,
  p: RepNoShowDm,
  ctx: Pick<JobContext, "log">,
  deps: SlackDmDeps,
): Promise<JobResult> {
  const sql = deps.sql ?? service();
  const [row] = await sql<
    { kind: string; mode: string | null; user_id: string | null; undone_at: Date | null; start_at: Date; invitee_name: string; page_name: string; timezone: string }[]
  >`
    select n.kind, n.mode, n.user_id, n.undone_at, b.start_at, b.invitee_name, et.name as page_name, u.timezone
    from app.booking_no_shows n
    join app.bookings b on b.id = n.booking_id
    join app.event_types et on et.id = b.event_type_id
    join app.users u on u.id = ${p.userId}
    where n.id = ${p.noShowId} and n.booking_id = ${p.bookingId}
  `;
  if (!row) return skipped("not_found");
  if (row.kind !== "rep" || row.mode !== "notify" || row.user_id !== p.userId) return skipped("not_applicable");
  if (row.undone_at) return skipped("cleared");
  if ((await launchSwitches()).repNoShowMode !== "notify") return skipped("mode_not_notify");

  const client = await slackClientOrNull(deps, "slack_dm_send");
  if (!client) return skipped("slack_not_configured");
  const text = repNoShowDmText({
    startAt: row.start_at,
    timezone: row.timezone,
    pageName: row.page_name,
    inviteeName: row.invitee_name,
    bookingUrl: `${env().APP_BASE_URL}/bookings/${p.bookingId}`,
  });
  return deliverSlackDm(sql, client, { userId: p.userId, text, bookingId: p.bookingId, jobId: job.id }, ctx);
}
