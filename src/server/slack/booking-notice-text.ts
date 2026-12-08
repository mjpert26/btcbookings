import { DateTime } from "luxon";
import { slackEscape, slackLink } from "@/server/slack/dm";
import type { BookingNoticeEvent } from "@/server/jobs/kinds";

/**
 * Text of the internal Slack booking notifications: the bookings channel post, the host's
 * direct message when a booking changes, and the host's 5-minute reminder. English only.
 * Pure, so it is unit-tested directly.
 *
 * Content follows the Calendly notification flow these messages replace (n8n workflow
 * "Calendly — Notifications"): what the meeting is, who hosts it, when, who booked it and
 * where it takes place, plus a link to the booking in the app. Invitee email, phone (except
 * as the location of a phone meeting) and question answers other than the company are left
 * out, and manage links are never included.
 *
 * Every value that comes from a person (names, company, event and location text) goes
 * through slackText(): Slack's control characters (&, <, >) are escaped, so a value cannot
 * form a link, a user or channel mention or an @here, and line breaks are flattened, so a
 * value cannot start a line of its own and pose as another field.
 */

export type { BookingNoticeEvent };

/** Minutes before the start at which the host's reminder message is sent. */
export const HOST_DM_REMINDER_OFFSET_MIN = 5;

/** Longest value shown for any single field. */
const MAX_VALUE = 200;
/** Slack accepts up to 40,000 characters; keep messages well inside one screen. */
const MAX_MESSAGE = 3000;

export type NoticeLocation = { text: string; url: string | null };

export type BookingNoticeData = {
  eventName: string;
  /** Team (partner) name for team pages, like the Calendly ISO name; null for individual pages. */
  partnerName: string | null;
  /** Current hosts, primary first. */
  hostNames: string[];
  /** IANA zone the times are shown in: the recipient host's, or the primary host's for the channel. */
  timezone: string;
  start: Date;
  /** Start of the booking this one replaced (reschedules only). */
  previousStart: Date | null;
  inviteeName: string;
  company: string | null;
  location: NoticeLocation;
  /** "invitee", "host" or "system" for cancelled bookings. */
  cancelledBy: string | null;
  bookingUrl: string;
  /** The host most recently removed from the booking (reassigned notices show "previously"). */
  previousHostName?: string | null;
};

/** Escapes a person-provided value for Slack mrkdwn and keeps it on one line. */
export function slackText(value: string, max = MAX_VALUE): string {
  // Control characters (including line breaks and tabs) become spaces, then runs of spaces collapse.
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/ {2,}/g, " ").trim();
  const cut = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
  return slackEscape(cut);
}

/** "Tue, Dec 8, 2026, 10:00 AM EST": the time in `zone` with the zone abbreviation. */
export function formatNoticeTime(at: Date, zone: string): string {
  const d = DateTime.fromJSDate(at, { zone }).setLocale("en-US");
  const valid = d.isValid ? d : DateTime.fromJSDate(at, { zone: "UTC" }).setLocale("en-US");
  return valid.toFormat("ccc, LLL d, yyyy, h:mm a ZZZZ");
}

/** Where the meeting takes place. A Teams meeting without a join link yet points to the Outlook invitation. */
export function describeLocation(b: {
  location_type: "teams" | "phone" | "in_person" | "custom";
  location_detail: string | null;
  online_meeting_url: string | null;
  invitee_phone: string | null;
}): NoticeLocation {
  switch (b.location_type) {
    case "teams":
      return b.online_meeting_url
        ? { text: "Join Microsoft Teams meeting", url: b.online_meeting_url }
        : { text: "Microsoft Teams (link in the Outlook invitation)", url: null };
    case "phone":
      return { text: b.invitee_phone ? `Phone call to ${b.invitee_phone}` : b.location_detail ? `Phone: ${b.location_detail}` : "Phone call", url: null };
    case "in_person":
    case "custom":
      return { text: b.location_detail ?? "See the booking", url: null };
  }
}

function locationLine(loc: NoticeLocation): string {
  const value = loc.url && /^https:\/\//i.test(loc.url) ? slackLink(loc.url, loc.text) : slackText(loc.text);
  return `*Location:* ${value}`;
}

function inviteeLine(d: BookingNoticeData): string {
  const company = d.company?.trim();
  return `*Invitee:* ${slackText(d.inviteeName)}${company ? ` (${slackText(company)})` : ""}`;
}

function hostLine(d: BookingNoticeData): string {
  const names = d.hostNames.map((n) => slackText(n)).filter(Boolean);
  return `*${names.length > 1 ? "Hosts" : "Host"}:* ${names.length ? names.join(", ") : "Unassigned"}`;
}

function title(d: BookingNoticeData): string {
  const name = slackText(d.eventName) || "Meeting";
  return d.partnerName ? `${name} (${slackText(d.partnerName)})` : name;
}

const HEADERS: Record<BookingNoticeEvent, string> = {
  created: ":calendar: *New booking:",
  rescheduled: ":arrows_counterclockwise: *Booking rescheduled:",
  cancelled: ":x: *Booking cancelled:",
  reassigned: ":twisted_rightwards_arrows: *Booking reassigned:",
};

const CANCELLED_BY: Record<string, string> = { invitee: "the invitee", host: "the host", system: "the system" };

/**
 * The channel post and the host's direct message for a booking change. The same text serves
 * both; only `timezone` differs (the recipient host's zone for a direct message).
 */
export function bookingNoticeText(event: BookingNoticeEvent, d: BookingNoticeData): string {
  const lines = [
    `${HEADERS[event]} ${title(d)}*`,
    hostLine(d),
    ...(event === "reassigned" && d.previousHostName?.trim() ? [`*Previously:* ${slackText(d.previousHostName)}`] : []),
    `*When:* ${formatNoticeTime(d.start, d.timezone)}`,
    ...(event === "rescheduled" && d.previousStart ? [`*Was:* ${formatNoticeTime(d.previousStart, d.timezone)}`] : []),
    inviteeLine(d),
    ...(event === "cancelled"
      ? d.cancelledBy && CANCELLED_BY[d.cancelledBy]
        ? [`*Cancelled by:* ${CANCELLED_BY[d.cancelledBy]}`]
        : []
      : [locationLine(d.location)]),
    slackLink(d.bookingUrl, "Open booking"),
  ];
  return lines.join("\n").slice(0, MAX_MESSAGE);
}

/** The host's direct message shortly before the meeting (HOST_DM_REMINDER_OFFSET_MIN). */
export function hostReminderText(d: BookingNoticeData, minutesLeft: number): string {
  const left = Math.max(1, Math.round(minutesLeft));
  const lines = [
    `:alarm_clock: *Meeting in ${left} minute${left === 1 ? "" : "s"}: ${title(d)}*`,
    `*When:* ${formatNoticeTime(d.start, d.timezone)}`,
    inviteeLine(d),
    locationLine(d.location),
    slackLink(d.bookingUrl, "Open booking"),
  ];
  return lines.join("\n").slice(0, MAX_MESSAGE);
}

/** What the removed host's direct message needs. No invitee details (spec 9, A7). */
export type BookingRemovedData = {
  eventName: string;
  start: Date;
  /** The recipient's IANA zone. */
  timezone: string;
  /** The host who took the booking over, or null when none is found. */
  newHostName: string | null;
};

/** "You were removed from <page> on <time>. New host: <name>." */
export function bookingRemovedText(d: BookingRemovedData): string {
  const name = slackText(d.eventName) || "a meeting";
  const newHost = d.newHostName?.trim() ? ` New host: ${slackText(d.newHostName)}.` : "";
  return `You were removed from ${name} on ${formatNoticeTime(d.start, d.timezone)}.${newHost}`.slice(0, MAX_MESSAGE);
}
