import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the Lead link (spec 4.3): the requested
 * Lead Id, how the Lead was matched, and the reason of a skipped Lead Id match in plain words.
 * Work package E implements this slot; until then it renders nothing.
 */
export function LeadLinkLines({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
