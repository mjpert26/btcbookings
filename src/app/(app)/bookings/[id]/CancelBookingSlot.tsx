import type { ReactNode } from "react";
import { CancelBooking } from "./CancelBooking";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Cancel booking", until the meeting ends. After the start only admins see it,
 * with a required reason (spec 6.8); an admin signed in as someone has that person's role. The
 * server action and the database enforce the same rule.
 */
export function CancelBookingSlot({ booking, user }: BookingSlotProps): ReactNode {
  const now = new Date();
  const imported = booking.importSource === "calendly";
  const cancellable = !imported && (booking.status === "confirmed" || booking.status === "flagged") && booking.endAt > now;
  if (!cancellable) return null;
  const afterStart = booking.startAt <= now;
  if (afterStart && user.role !== "admin") return null;
  return <CancelBooking bookingId={booking.id} inviteeName={booking.inviteeName} afterStart={afterStart} />;
}
