/**
 * Fixed values of the no-show rules (spec sections 6 and 12). Code constants, not settings.
 * Pure: safe in client and server code.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A host assigned less than this before the start is not checked for a rep no-show (A13). */
export const LATE_ASSIGNMENT_THRESHOLD_MS = 2 * HOUR;

/** Slack between a booking's creation and its hosts' assigned_at that still counts as "at creation". */
export const ASSIGNED_AT_CREATION_TOLERANCE_MS = MINUTE;

/** The rep no-show check is due this long after the scheduled end (the window W ends here). */
export const REP_NO_SHOW_DUE_AFTER_END_MS = 30 * MINUTE;

/** The follow-up read runs this long after the due time (spec 6.7). */
export const REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS = 24 * HOUR;

/** The sweep selects bookings that ended at most this long ago (no backfill). */
export const REP_NO_SHOW_SWEEP_LOOKBACK_MS = 24 * HOUR;

/** Bookings selected per sweep run. */
export const REP_NO_SHOW_SWEEP_BATCH = 200;

/** Re-checks follow merchant no-shows undone at most this long ago. */
export const REP_NO_SHOW_RECHECK_MAX_AGE_MS = 30 * 24 * HOUR;

/** While a lead job is open, the check defers until this long after its due time. */
export const REP_NO_SHOW_LEAD_WAIT_MS = 24 * HOUR;

/** Hosts can mark or undo a merchant no-show until this long after the end (A12). */
export const MERCHANT_NO_SHOW_HOST_WINDOW_MS = 7 * 24 * HOUR;

/** The Lead Status Detail value BTC writes when a meeting is booked. */
export const BTC_MEETING_STATUS_DETAIL = "Meeting Booked";

/** Lead fields whose change by a user inside the window counts as activity (A17, Q1). */
export const ACTIVITY_FIELDS = ["Status", "csbs__Status_Detail__c"] as const;

/** Swaps answer with a dialog warning when the start is closer than this. */
export const SWAP_SHORT_NOTICE_MS = 15 * MINUTE;

/**
 * True when a host's assignment is "late" for the rep no-show rule (spec 6.3 step 7): the
 * assignment happened more than a minute after the booking was created and less than 2 hours
 * before the start. A null assignedAt (rows that existed before the host swap migration) means
 * "assigned when the booking was created", which is never late.
 */
export function isLateAssignment(input: { assignedAt: Date | null; bookingCreatedAt: Date; startAt: Date }): boolean {
  if (!input.assignedAt) return false;
  const assigned = input.assignedAt.getTime();
  return (
    assigned > input.bookingCreatedAt.getTime() + ASSIGNED_AT_CREATION_TOLERANCE_MS &&
    assigned > input.startAt.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS
  );
}

/**
 * True when a host who gets a booking now is not checked for a rep no-show on it: the swap is
 * forced, or it happens less than 2 hours before the start (A13). Used for the swap response's
 * repNoShowCheckExempt and the Change host dialog note.
 */
export function swapExemptFromRepNoShowCheck(input: { forced: boolean; now: Date; startAt: Date }): boolean {
  return input.forced || input.now.getTime() > input.startAt.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS;
}
