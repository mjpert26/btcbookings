import "server-only";
import { z } from "zod";
import { DeferJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";

/**
 * slack_dm_send template booking_removed: the host a manual swap removed (spec 9, gated by
 * SLACK_HOST_DMS). Work package C replaces the stub handler; the schema and the handler's
 * signature stay. Text: "You were removed from <page> on <time>. New host: <name>."
 */
export const bookingRemovedDmSchema = z.object({ template: z.literal("booking_removed"), bookingId: z.uuid(), userId: z.uuid() });
export type BookingRemovedDm = z.infer<typeof bookingRemovedDmSchema>;

export async function handleBookingRemovedDm(
  job: Pick<JobRow, "id" | "payload">,
  p: BookingRemovedDm,
  ctx: Pick<JobContext, "log">,
  deps: SlackDmDeps,
): Promise<JobResult> {
  void job;
  void p;
  void ctx;
  void deps;
  throw new DeferJobError("The booking_removed message is not available in this build", 3600);
}
