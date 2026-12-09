"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { OwnerResyncError, resyncSalesforceOwner } from "@/server/salesforce/owner-resync";
import type { ActionState } from "@/lib/form-state";
import { bool, fail, isUuid, ok, str } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";

/**
 * "Re-sync Salesforce owner" on the booking page's Salesforce card (spec 3.6). Admins only:
 * resyncSalesforceOwner() checks the role, the booking, the page settings and the switch, and
 * writes the audit entries in the same transaction as the job.
 */

const schema = z.object({ override: z.boolean(), reason: z.string().max(2000) });

export async function resyncSalesforceOwnerAction(bookingId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (!isUuid(bookingId)) return fail("Booking not found.");
  const parsed = schema.safeParse({ override: bool(fd, "override"), reason: str(fd, "reason") });
  if (!parsed.success) return fail("Give a reason of 3 to 500 characters.", { reason: "Give a reason of 3 to 500 characters." });
  const { override, reason } = parsed.data;
  try {
    await audited(() => resyncSalesforceOwner(user, { bookingId, override, reason: override ? reason : null }), user);
  } catch (err) {
    if (err instanceof OwnerResyncError) return fail(err.message, err.code === "reason_required" ? { reason: err.message } : undefined);
    throw err;
  }
  revalidatePath(`/bookings/${bookingId}`);
  revalidatePath("/bookings");
  revalidatePath("/dashboard");
  return ok(
    override
      ? "Re-sync queued with the override. The Salesforce Lead owner is updated within a few minutes."
      : "Re-sync queued. The Salesforce Lead owner is updated within a few minutes.",
  );
}
