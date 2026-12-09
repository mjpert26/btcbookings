import type { ReactNode } from "react";
import { withSessionUser } from "@/server/db/client";
import { loadBookingNoShows } from "@/server/no-shows/summary";
import { Notice } from "@/components/ui/Toast";
import { BlockedControl } from "@/components/app/BlockedControl";
import { formatDateTime } from "@/lib/format";
import { MarkMerchantNoShow, UndoMerchantNoShow } from "./MerchantNoShowControls";
import type { BookingSlotProps } from "./slot-types";

/**
 * Merchant no-show notice and "Mark merchant no-show" / "Undo" (spec 6.6): active hosts from the
 * start until 7 days after the end, and admins (app.can_mark_merchant_no_show, read under the
 * viewer's row-level security); disabled while signed in as someone. Anyone who can read the
 * booking sees an active mark. Rep no-shows and disputes are shown by RepNoShowPanel.
 */
export async function MerchantNoShowPanel({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  if (booking.importSource) return null;
  const { canMark, merchant } = await withSessionUser(user, async (tx) => {
    const [row] = await tx<{ can: boolean }[]>`select app.can_mark_merchant_no_show(${booking.id}) as can`;
    const info = (await loadBookingNoShows(tx, [booking.id])).get(booking.id);
    return { canMark: Boolean(row?.can), merchant: info?.noShows.merchant ?? null };
  });
  const blocked = Boolean(user.impersonator);

  if (merchant) {
    const when = formatDateTime(merchant.markedAt, user.timezone);
    return (
      <Notice tone="info" className="mb-6" title={merchant.markedBy ? `Merchant no-show, marked by ${merchant.markedBy.name} on ${when}` : `Merchant no-show, marked on ${when}`}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p>{merchant.note ? `Note: ${merchant.note}` : "No note."}</p>
          {canMark ? blocked ? <BlockedControl label="Undo" variant="secondary" /> : <UndoMerchantNoShow bookingId={booking.id} /> : null}
        </div>
      </Notice>
    );
  }
  if (!canMark) return null;
  return (
    <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-3 text-sm">
      <p className="text-muted">The meeting has started. If the merchant did not join, mark a merchant no-show.</p>
      {blocked ? <BlockedControl label="Mark merchant no-show" variant="secondary" /> : <MarkMerchantNoShow bookingId={booking.id} />}
    </div>
  );
}
