import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Rep no-show notice, "Shadow record" label, dispute line, and the admin "Clear" and
 * "Keep" actions (spec 6.5 and 6.6). Row-level security decides which rows the viewer sees.
 * Work package I implements this slot; until then it renders nothing.
 */
export function RepNoShowPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
