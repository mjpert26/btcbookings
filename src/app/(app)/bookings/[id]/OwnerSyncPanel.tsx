import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the owner sync (spec 2.7 and 3.6): last
 * outcome, "Salesforce changed the owner after the update", and "Re-sync Salesforce owner".
 * Work package F implements this slot; until then it renders nothing.
 */
export function OwnerSyncPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
