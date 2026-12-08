import type { ReactNode } from "react";
import { CancelBooking } from "./CancelBooking";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Cancel booking". Work package H adds the cancellation-after-start rule (spec
 * 6.8): after the start only admins see it, with a required reason.
 */
export function CancelBookingSlot({ booking, user }: BookingSlotProps): ReactNode {
  void user;
  const imported = booking.importSource === "calendly";
  const cancellable = !imported && (booking.status === "confirmed" || booking.status === "flagged") && booking.endAt > new Date();
  return cancellable ? <CancelBooking bookingId={booking.id} inviteeName={booking.inviteeName} /> : null;
}
