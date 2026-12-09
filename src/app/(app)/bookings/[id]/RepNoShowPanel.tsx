import { Suspense, type ReactNode } from "react";
import { withSessionUser } from "@/server/db/client";
import { loadRepNoShowPanel } from "@/server/no-shows/rep-view";
import { Badge } from "@/components/ui/Badge";
import { Notice } from "@/components/ui/Toast";
import { formatDateTime } from "@/lib/format";
import { RepNoShowActions } from "./RepNoShowActions";
import type { BookingSlotProps } from "./slot-types";

/**
 * Rep no-show notice, "Shadow record" label, dispute line, and the admin "Clear" and
 * "Keep" actions (spec 6.5 and 6.6). Row-level security decides which rows the viewer sees:
 * admins and managers see every row, others only notify-mode rows. A cleared record stays
 * visible with its reason.
 */
export function RepNoShowPanel(props: BookingSlotProps): ReactNode {
  // The panel streams in once its rows are loaded, so the rest of the page does not wait for it.
  return (
    <Suspense fallback={null}>
      <RepNoShowPanelContent {...props} />
    </Suspense>
  );
}

/** Loads the panel under the viewer's row-level security. */
export async function RepNoShowPanelContent({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  if (booking.importSource) return null;
  const view = await withSessionUser(user, (tx) => loadRepNoShowPanel(tx, booking.id, user));
  if (!view) return null;
  const zone = user.timezone;
  return (
    <Notice tone={view.cleared ? "info" : "warning"} title={view.cleared ? `${view.title} (cleared)` : view.title} className="mb-6">
      <div className="space-y-2">
        {view.shadow ? (
          <Badge tone="navy" title="Recorded in record mode: visible to admins and managers only. No one was notified.">
            Shadow record
          </Badge>
        ) : null}
        <p>
          Thirty minutes after the scheduled end, the Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since the
          start.
        </p>
        <p className="text-xs text-muted">Recorded on {formatDateTime(view.recordedAt, zone)}.</p>
        {view.dispute?.open ? <p className="font-medium">Disputed: the host marked the merchant as a no-show on {formatDateTime(view.dispute.at, zone)}.</p> : null}
        {view.dispute && !view.dispute.open && view.dispute.closedAt ? (
          <p className="text-xs text-muted">
            The dispute raised on {formatDateTime(view.dispute.at, zone)} was closed on {formatDateTime(view.dispute.closedAt, zone)}.
          </p>
        ) : null}
        {view.cleared ? (
          <p>
            Cleared{view.cleared.byName ? ` by ${view.cleared.byName}` : ""} on {formatDateTime(view.cleared.at, zone)}.
            {view.cleared.reason ? ` Reason: ${view.cleared.reason}` : ""}
          </p>
        ) : null}
        {view.canClear || view.canKeep ? (
          <RepNoShowActions bookingId={booking.id} repName={view.repName} notify={!view.shadow} canClear={view.canClear} canKeep={view.canKeep} />
        ) : null}
      </div>
    </Notice>
  );
}
