import { Suspense, type ReactNode } from "react";
import { BlockedControl } from "@/components/app/BlockedControl";
import { loadChangeHostOptions } from "@/server/booking/swap-dialog";
import { ChangeHost } from "./ChangeHost";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Change host" and its dialog (spec 2.7): admins and team admins of the page's
 * team, on live bookings that have not started and were not imported; disabled with the
 * impersonation hint while an admin is signed in as someone (A23). The server actions refuse
 * the same cases.
 */
export function ChangeHostSlot(props: BookingSlotProps): ReactNode {
  // The button streams in once its permission and candidates are loaded.
  return (
    <Suspense fallback={null}>
      <ChangeHostButton {...props} />
    </Suspense>
  );
}

/** Loads the dialog's options under the viewer's row-level security. */
export async function ChangeHostButton({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  if (booking.importSource !== null || (booking.status !== "confirmed" && booking.status !== "flagged")) return null;
  // Also null after the start, and for people who cannot change the host.
  const options = await loadChangeHostOptions(user, booking.id);
  if (!options) return null;
  if (options.blocked === "impersonating") return <BlockedControl label="Change host" size="md" variant="secondary" />;
  return <ChangeHost bookingId={booking.id} hosts={options.hosts} candidates={options.candidates} />;
}
