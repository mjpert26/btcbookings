import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the rep no-show check (spec 6.6): last
 * outcome and reason, evidence summary and Task status.
 * Work package I implements this slot; until then it renders nothing.
 */
export function RepNoShowCheckLines({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
