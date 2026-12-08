import "server-only";
import { formatNoticeTime, slackText } from "@/server/slack/booking-notice-text";
import { slackLink } from "@/server/slack/dm";
import type { CollapsedConflictCode } from "@/lib/host-swap";

/**
 * Admin channel texts of host swaps (spec 9), carried by slack_admin_alert { text }. The swap
 * (work package B) builds them when it enqueues; work package C owns the wording and its tests.
 * No invitee details and no reason text, ever. Times are shown in Eastern Time.
 */

export const ADMIN_POST_ZONE = "America/New_York";

const CONFLICT_WORDS: Record<CollapsedConflictCode, string> = {
  outlook_busy: "Outlook busy",
  outlook_not_verified: "Outlook not checked live",
  unavailable: "unavailable (time off or out of office)",
  outside_working_hours: "outside working hours",
};

export type ForcedSwapAdminInput = {
  pageName: string;
  startAt: Date;
  fromName: string;
  toName: string;
  actorName: string;
  overriddenConflictCodes: CollapsedConflictCode[];
  bookingUrl: string;
};

/** "Host change with Assign anyway: <page>, <time ET>, <from> to <to> by <actor>. Overridden: <kinds>." */
export function forcedSwapAdminText(i: ForcedSwapAdminInput): string {
  const kinds = i.overriddenConflictCodes.map((c) => CONFLICT_WORDS[c]).join(", ") || "none";
  return [
    `Host change with Assign anyway: ${slackText(i.pageName)}, ${formatNoticeTime(i.startAt, ADMIN_POST_ZONE)}, ` +
      `${slackText(i.fromName)} to ${slackText(i.toName)} by ${slackText(i.actorName)}. Overridden: ${kinds}.`,
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}

export type SelfAssignAdminInput = { pageName: string; startAt: Date; teamAdminName: string; fromName: string; bookingUrl: string };

/** "Team admin <name> assigned a meeting to themselves: <page>, <time ET>, previously <from>." */
export function selfAssignAdminText(i: SelfAssignAdminInput): string {
  return [
    `Team admin ${slackText(i.teamAdminName)} assigned a meeting to themselves: ${slackText(i.pageName)}, ` +
      `${formatNoticeTime(i.startAt, ADMIN_POST_ZONE)}, previously ${slackText(i.fromName)}.`,
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}
