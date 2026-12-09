import { Suspense, type ReactNode } from "react";
import { ownerSyncOverview, type OwnerSyncLast } from "@/server/salesforce/owner-resync";
import { formatDateTime } from "@/lib/format";
import { OWNER_SYNC_SKIP_LABELS, type OwnerSyncSkipReason } from "@/lib/launch-reasons";
import { OwnerResyncDialog } from "./OwnerResyncDialog";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the owner sync (spec 2.7, 3.4 and 3.6): the
 * last outcome in plain words with the Salesforce owner Ids, "Salesforce changed the owner after
 * the update" when n8n read back another owner, what n8n reported it could not complete (for
 * example the Meeting Booked Task move), a job that is still waiting, and "Re-sync
 * Salesforce owner" (with the override after owner_changed_elsewhere) when the booking and its
 * page allow it. Renders nothing for anyone else, and nothing on bookings that have never had an
 * owner sync and cannot get one.
 *
 * The lines load inside a Suspense boundary, so the rest of the booking page does not wait for
 * them.
 */
export function OwnerSyncPanel(props: BookingSlotProps): ReactNode {
  if (props.user.role !== "admin") return null;
  return (
    <Suspense fallback={null}>
      <OwnerSyncLines {...props} />
    </Suspense>
  );
}

const skipLabel = (reason: string | null) =>
  reason && Object.hasOwn(OWNER_SYNC_SKIP_LABELS, reason) ? OWNER_SYNC_SKIP_LABELS[reason as OwnerSyncSkipReason] : (reason ?? "no reason recorded");

/** The last outcome in plain words. */
export function ownerSyncOutcomeText(last: OwnerSyncLast): string {
  if (last.jobStatus === "dead") return `Failed: ${last.lastError ?? "no error recorded"}`;
  const via = last.overrideOwnerGuard ? " (with the override)" : "";
  switch (last.status) {
    case "updated":
      return `Lead owner changed to ${last.targetName ?? "the primary host"}${via}`;
    case "unchanged":
      return `The Lead already had the right owner (${last.targetName ?? "the primary host"})`;
    case "skipped":
      return `Not changed: ${skipLabel(last.reason)}`;
    default:
      return "Finished without a recorded outcome";
  }
}

async function OwnerSyncLines({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  const o = await ownerSyncOverview(user, booking.id);
  if (!o || (!o.last && !o.open && !o.resync.allowed)) return null;
  const last = o.last;
  const outcome = last ? ownerSyncOutcomeText(last) : null;
  return (
    <div className="mt-2 space-y-1 border-t border-border pt-2" role="group" aria-label="Salesforce owner sync">
      <p>
        <span className="font-medium text-ink">Owner sync: </span>
        {outcome ?? "No owner sync yet."}
        {last ? <span className="text-xs text-muted"> ({formatDateTime(last.at, user.timezone)})</span> : null}
      </p>
      {last && (last.previousOwnerId || last.ownerId) ? (
        <p className="font-mono text-xs text-muted">{`${last.previousOwnerId ?? "unknown"} → ${last.ownerId ?? "unknown"}`}</p>
      ) : null}
      {last?.ownerApplied === false ? <p className="text-warning-strong">Salesforce changed the owner after the update.</p> : null}
      {last?.problems.map((p, i) => (
        <p key={i} className="text-warning-strong">{`Not completed in Salesforce: ${p}`}</p>
      ))}
      {last?.taskMoved ? <p className="text-xs text-muted">{`Meeting Booked Task moved: ${last.taskMoved}`}</p> : null}
      {o.open ? (
        <p className="text-xs text-muted">
          {o.open.status === "failed"
            ? `An owner sync is retrying after an error (next try ${formatDateTime(o.open.runAt, user.timezone)}).`
            : "An owner sync is waiting to run."}
        </p>
      ) : null}
      {o.resync.allowed && o.canOverride ? (
        <p className="text-xs text-muted">Re-sync can override the Salesforce owner change, with a reason.</p>
      ) : null}
      {o.resync.allowed ? (
        <div className="pt-1">
          <OwnerResyncDialog bookingId={booking.id} lastOutcome={outcome} canOverride={o.canOverride} />
        </div>
      ) : (
        <p className="text-xs text-muted">{`Re-sync is not available: ${o.resync.message}`}</p>
      )}
    </div>
  );
}
