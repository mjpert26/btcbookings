import "server-only";
import { z } from "zod";
import { service, type Sql } from "@/server/db/client";
import { PermanentJobError, type JobContext, type JobHandler, type JobResult, type JobRow } from "@/server/jobs/types";
import { bookingById } from "@/server/booking/view";
import { loadAgentReminderData, reminderDisabledReason, reminderSkipReason } from "@/server/email/reminders";
import { loadReminderSettings } from "@/server/booking/side-effects";
import type { SlackClient } from "@/server/slack/client";
import { agentReminderSlackText } from "@/server/slack/dm";
import { deliverSlackDm, skipped, slackClientOrNull } from "@/server/slack/deliver";
import { handleBookingNoticeDm, handleSlackChannelPost, hostDmReminderText, noticeDmSchema } from "@/server/slack/booking-notices";
import { bookingRemovedDmSchema, handleBookingRemovedDm } from "@/server/slack/dm-booking-removed";
import { handleRepNoShowDm, repNoShowDmSchema } from "@/server/slack/dm-rep-no-show";

const reminderSchema = z.object({
  template: z.literal("booking_reminder"),
  bookingId: z.uuid(),
  userId: z.uuid(),
  offsetMin: z.number().int().positive(),
});

const payloadSchema = z.discriminatedUnion("template", [reminderSchema, noticeDmSchema, bookingRemovedDmSchema, repNoShowDmSchema]);

export type SlackDmDeps = { client?: () => SlackClient | Promise<SlackClient>; sql?: Sql; now?: number };

/**
 * slack_dm_send: a direct message from the bot to a host. The Slack user id is resolved by
 * email and cached in app.slack_identities. Without a SLACK_BOT_TOKEN setting (Admin >
 * Settings or Vercel) the job completes as skipped.
 *
 * - booking_reminder: an agent reminder. The event type's current reminder settings are
 *   re-checked before sending. A reminder the page does not cover is still sent at the host
 *   message offset while SLACK_HOST_DMS is on (src/server/slack/booking-notices.ts).
 * - booking_notice: a booking was created, rescheduled, cancelled or reassigned
 *   (booking-notices.ts).
 * - booking_removed: the host a manual swap removed (dm-booking-removed.ts).
 * - rep_no_show: a notify-mode rep no-show, to the rep (dm-rep-no-show.ts).
 */
export async function handleSlackDm(job: Pick<JobRow, "id" | "payload">, ctx: Pick<JobContext, "log">, deps: SlackDmDeps = {}): Promise<JobResult> {
  const parsed = payloadSchema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError("Invalid slack_dm_send payload");
  const p = parsed.data;
  if (p.template === "booking_notice") return handleBookingNoticeDm(job, p, ctx, deps);
  if (p.template === "booking_removed") return handleBookingRemovedDm(job, p, ctx, deps);
  if (p.template === "rep_no_show") return handleRepNoShowDm(job, p, ctx, deps);

  const sql = deps.sql ?? service();
  const booking = await bookingById(sql, p.bookingId);
  if (!booking) return skipped("booking_not_found");
  const now = deps.now ?? Date.now();
  const reason = reminderSkipReason("agent", booking, p.offsetMin, now);
  if (reason) return skipped(reason);

  let text: string;
  const disabled = reminderDisabledReason(await loadReminderSettings(sql, p.bookingId), "agent", "slack", p.offsetMin);
  if (disabled) {
    const hostText = await hostDmReminderText(sql, booking, p.userId, p.offsetMin, now);
    if (!hostText) return skipped(disabled);
    text = hostText;
  } else {
    const data = await loadAgentReminderData(sql, booking, p.userId, p.offsetMin, now);
    if (!data) return skipped("not_a_host");
    text = agentReminderSlackText(data);
  }

  const client = await slackClientOrNull(deps, "slack_dm_send");
  if (!client) return skipped("slack_not_configured");
  return deliverSlackDm(sql, client, { userId: p.userId, text, bookingId: booking.id, jobId: job.id }, ctx);
}

/** Builds the Slack message handlers. Tests inject a client backed by a mocked fetch. */
export function createSlackDmHandlers(deps: SlackDmDeps = {}): Record<string, JobHandler> {
  return {
    slack_dm_send: (job, ctx) => handleSlackDm(job, ctx, deps),
    slack_channel_post: (job, ctx) => handleSlackChannelPost(job, ctx, deps),
  };
}

/** Job handlers for Slack direct messages and booking channel posts. Keys are job kinds. */
export const slackDmHandlers: Record<string, JobHandler> = createSlackDmHandlers();
