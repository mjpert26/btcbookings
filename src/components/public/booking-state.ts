import type { PublicBookingView } from "@/server/booking/types";

/** The heading of /b/[token]. */
export type BookingHeading = "cancelled" | "rescheduled" | "ended" | "booked" | "updated" | "view";

/**
 * Chooses the heading of /b/[token]. "ended" ("This meeting has already taken place") is shown
 * only after the meeting's end: a merchant who opens the page while the meeting is happening,
 * for example from the reminder text to join it, sees the booking and its join link. Cancel
 * and reschedule still close at the start (PublicBookingView.canCancel, canReschedule).
 */
export function bookingHeading(view: Pick<PublicBookingView, "status" | "hasEnded">, opts: { isNew: boolean; updated: boolean }): BookingHeading {
  if (view.status === "cancelled") return "cancelled";
  if (view.status === "rescheduled") return "rescheduled";
  if (view.hasEnded) return "ended";
  if (opts.isNew) return "booked";
  if (opts.updated) return "updated";
  return "view";
}
