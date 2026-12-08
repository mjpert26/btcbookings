import { DateTime } from "luxon";
import type { HardBlock, SoftConflict } from "@/lib/host-swap";

/**
 * Words of the Change host dialog on the booking page (spec 2.1, 2.2 and 2.7). Internal UI,
 * English only. Pure: safe in client and server code.
 */

/** Why a host change can never go ahead, in plain words. */
export const HARD_BLOCK_TEXT: Record<HardBlock, string> = {
  imported: "This booking was imported from Calendly. Change its host in Calendly.",
  not_live: "This booking is no longer live: it was cancelled or rescheduled.",
  already_started: "The meeting has already started. Hosts cannot be changed after the start.",
  host_not_on_booking: "The host you chose to replace is not on this booking.",
  host_changed: "The host changed since this dialog opened. Reload the page and try again.",
  target_inactive: "This person's account is deactivated.",
  target_already_host: "This person is already a host of this meeting.",
  target_no_calendar: "This person has no working Outlook connection.",
  host_double_booked: "This person has another BTC Scheduler meeting at this time.",
};

const OTHER_ERROR_TEXT: Record<string, string> = {
  invalid_request: "Check the form and try again.",
  from_required: "Choose the host to replace.",
  forbidden: "You cannot give this meeting to this person.",
  not_found: "The booking or the person was not found.",
  host_unavailable: "The new host is not free at this time. Check availability again.",
  idempotency_conflict: "This change was already requested with different details. Reload the page and try again.",
};

/** A swap error code (SWAP_ERROR_STATUS) in plain words. */
export function swapErrorText(code: string): string {
  return (HARD_BLOCK_TEXT as Record<string, string>)[code] ?? OTHER_ERROR_TEXT[code] ?? "The host could not be changed. Try again.";
}

/** "Thu, Dec 10, 10:00 AM – 10:30 AM EST", or both days when the range crosses midnight. */
function rangeText(startIso: string, endIso: string, zone: string): string {
  const s = DateTime.fromISO(startIso, { zone });
  const e = DateTime.fromISO(endIso, { zone });
  const sameDay = s.hasSame(e, "day");
  return sameDay
    ? `${s.toFormat("ccc, LLL d, h:mm a")} – ${e.toFormat("h:mm a ZZZZ")}`
    : `${s.toFormat("ccc, LLL d, h:mm a")} – ${e.toFormat("ccc, LLL d, h:mm a ZZZZ")}`;
}

const SHOW_AS: Record<"busy" | "tentative" | "workingElsewhere", string> = {
  busy: "Busy",
  tentative: "Tentative",
  workingElsewhere: "Working elsewhere",
};

/** One soft conflict as a line of the dialog. Times are shown in `zone` (the viewer's). */
export function conflictLine(c: SoftConflict, zone: string): string {
  switch (c.code) {
    case "outlook_busy":
      return `${SHOW_AS[c.showAs] ?? "Busy"} in Outlook: ${rangeText(c.start, c.end, zone)}`;
    case "outlook_not_verified":
      return "Could not check Outlook live; the last saved calendar was used";
    case "time_off":
      return `Time off: ${rangeText(c.start, c.end, zone)}`;
    case "out_of_office":
      return `Out of office: ${rangeText(c.start, c.end, zone)}`;
    case "unavailable":
      return "Unavailable (time off or out of office)";
    case "outside_working_hours":
      return "Outside working hours";
  }
}

/** Why the new host is not checked for a rep no-show on this meeting (A13). */
export function repNoShowNote(name: string, why: "late" | "forced"): string {
  return why === "late"
    ? `${name} will not be checked for a rep no-show on this meeting, because it starts in less than 2 hours.`
    : `If you assign anyway, ${name} will not be checked for a rep no-show on this meeting.`;
}

/** Shown only when the change would enqueue a Salesforce owner sync (spec 3.7). */
export function salesforceOwnerNote(name: string): string {
  return `The Salesforce Lead owner will change to ${name}.`;
}

export const SHORT_NOTICE_NOTE = "The meeting starts in less than 15 minutes. The merchant may not see the new invitation in time.";
