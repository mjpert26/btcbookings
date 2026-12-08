import "server-only";
import { z } from "zod";
import { DeferJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";
import { formatNoticeTime, slackText } from "@/server/slack/booking-notice-text";
import { slackLink } from "@/server/slack/dm";

/**
 * slack_dm_send template rep_no_show: the rep a notify-mode rep no-show counts against (spec
 * 6.4 and 9). Sent whenever the bot token is set, regardless of SLACK_HOST_DMS. Work package I
 * replaces the stub handler; the schema and the handler's signature stay.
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
  void job;
  void p;
  void ctx;
  void deps;
  throw new DeferJobError("The rep_no_show message is not available in this build", 3600);
}
