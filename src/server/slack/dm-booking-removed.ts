import "server-only";
import { z } from "zod";
import { service } from "@/server/db/client";
import type { JobContext, JobResult, JobRow } from "@/server/jobs/types";
import { bookingById, eventInfo } from "@/server/booking/view";
import { bookingNotifyConfig } from "@/server/slack/booking-notices";
import { bookingRemovedText } from "@/server/slack/booking-notice-text";
import { deliverSlackDm, skipped, slackClientOrNull } from "@/server/slack/deliver";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";

/**
 * slack_dm_send template booking_removed: the host a manual swap removed (spec 9, gated by
 * SLACK_HOST_DMS). Text: "You were removed from <page> on <time>. New host: <name>." in the
 * recipient's zone, with no invitee details.
 *
 * The message goes out only while it is still true: SLACK_HOST_DMS is on (re-read when the job
 * runs), the recipient is still off the booking (a swap back makes it skip as not_removed) and
 * the meeting has not ended. A deactivated recipient is skipped by deliverSlackDm.
 */
export const bookingRemovedDmSchema = z.object({ template: z.literal("booking_removed"), bookingId: z.uuid(), userId: z.uuid() });
export type BookingRemovedDm = z.infer<typeof bookingRemovedDmSchema>;

export async function handleBookingRemovedDm(
  job: Pick<JobRow, "id" | "payload">,
  p: BookingRemovedDm,
  ctx: Pick<JobContext, "log">,
  deps: SlackDmDeps,
): Promise<JobResult> {
  const sql = deps.sql ?? service();
  if (!(await bookingNotifyConfig(sql)).hostDms) return skipped("host_dms_off");
  const booking = await bookingById(sql, p.bookingId);
  if (!booking) return skipped("booking_not_found");

  // The recipient's row: removed from the booking (reassigned_at set). A host swapped back
  // has a fresh row without reassigned_at.
  const [removed] = await sql<{ role: string; reassigned_at: Date | null; timezone: string }[]>`
    select bh.role::text as role, bh.reassigned_at, u.timezone
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${booking.id} and bh.user_id = ${p.userId}
  `;
  if (!removed?.reassigned_at) return skipped("not_removed");
  if ((deps.now ?? Date.now()) >= booking.end_at.getTime()) return skipped("meeting_over");

  // The new host: an active host in the removed host's role, assigned when the removal happened
  // (the swap writes both rows in one transaction).
  const [newHost] = await sql<{ name: string }[]>`
    select u.name
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${booking.id} and bh.active and bh.reassigned_at is null and bh.user_id <> ${p.userId}
    order by (bh.role::text = ${removed.role}) desc,
             abs(extract(epoch from (bh.assigned_at - ${removed.reassigned_at}::timestamptz))) asc nulls last,
             (bh.role = 'primary') desc, u.name
    limit 1
  `;
  const info = await eventInfo(sql, booking.event_type_id);
  const text = bookingRemovedText({
    eventName: info?.name ?? "",
    start: booking.start_at,
    timezone: removed.timezone,
    newHostName: newHost?.name ?? null,
  });

  const client = await slackClientOrNull(deps, "slack_dm_send");
  if (!client) return skipped("slack_not_configured");
  return deliverSlackDm(sql, client, { userId: p.userId, text, bookingId: booking.id, jobId: job.id }, ctx);
}
