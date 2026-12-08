import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Change host" and its dialog (spec 2.7): admins and team admins of the
 * page's team, live bookings that have not started and are not imported; disabled while
 * signed in as someone.
 * Work package C implements this slot; until then it renders nothing.
 */
export function ChangeHostSlot({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
