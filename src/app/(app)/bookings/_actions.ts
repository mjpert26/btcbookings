"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { cancelBookingAsHost, CANCEL_AFTER_START_REASON_MIN, type HostCancelResult } from "@/server/booking/host-actions";
import type { ActionState } from "@/lib/form-state";
import { fail, invalid, ok, str } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";

const cancelSchema = z.object({
  bookingId: z.string().uuid(),
  reason: z.string().max(500, "Keep the reason under 500 characters.").optional(),
});

const REFUSAL: Record<Extract<HostCancelResult, { ok: false }>["reason"], string> = {
  not_found: "Booking not found.",
  imported: "This booking was imported from Calendly. Cancel or reschedule it in Calendly.",
  not_cancellable: "This booking can no longer be cancelled.",
  // Spec 6.8: after the start only admins cancel, with a reason.
  started: "This meeting has started. Ask an admin to cancel it.",
  reason_required: `This meeting has started. Cancelling it needs a reason of at least ${CANCEL_AFTER_START_REASON_MIN} characters.`,
};

export async function cancelBookingAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  const parsed = cancelSchema.safeParse({ bookingId: str(fd, "bookingId"), reason: str(fd, "reason") || undefined });
  if (!parsed.success) return invalid(parsed.error);
  // The booking.cancel audit entry records the request's ip hash.
  const res = await audited(() => cancelBookingAsHost(user, parsed.data.bookingId, parsed.data.reason ?? null), user);
  if (!res.ok) {
    const fieldErrors = res.reason === "reason_required" ? { reason: `Enter a reason of at least ${CANCEL_AFTER_START_REASON_MIN} characters.` } : undefined;
    return fail(REFUSAL[res.reason], fieldErrors);
  }
  revalidatePath(`/bookings/${parsed.data.bookingId}`);
  revalidatePath("/bookings");
  revalidatePath("/dashboard");
  return ok(res.alreadyCancelled ? "This booking was already cancelled." : "Booking cancelled. The invitee will be notified and the Outlook event removed.");
}
