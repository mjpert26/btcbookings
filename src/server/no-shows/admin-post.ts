import "server-only";
import { formatNoticeTime, slackText } from "@/server/slack/booking-notice-text";
import { slackLink } from "@/server/slack/dm";
import { ADMIN_POST_ZONE } from "@/server/slack/swap-admin-text";

/**
 * The admin channel post of a notify-mode rep no-show (spec 6.4 and 9), carried by
 * slack_admin_alert { text } with the key `<noShowId>:admin_post`. The text is built when the
 * record is written. It names the rep, the page and the Eastern time, never invitee details.
 */

export type RepNoShowAdminInput = { repName: string; pageName: string; startAt: Date; bookingUrl: string };

/** "Rep no-show: <rep>, <page>, <time ET>." and the booking link. */
export function repNoShowAdminText(i: RepNoShowAdminInput): string {
  return [
    `Rep no-show: ${slackText(i.repName)}, ${slackText(i.pageName)}, ${formatNoticeTime(i.startAt, ADMIN_POST_ZONE)}.`,
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}

export function repNoShowAdminPostKey(noShowId: string): string {
  return `${noShowId}:admin_post`;
}
