import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Merchant no-show notice and "Mark merchant no-show" / "Undo" (spec 6.6): active hosts
 * from the start until 7 days after the end, and admins; disabled while signed in as someone.
 * Work package H implements this slot; until then it renders nothing.
 */
export function MerchantNoShowPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
