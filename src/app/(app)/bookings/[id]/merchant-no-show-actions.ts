"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { codePointLength } from "@/lib/code-points";
import { requireUser } from "@/server/auth/session";
import { markMerchantNoShow, MerchantNoShowError, undoMerchantNoShow } from "@/server/no-shows/service";
import type { LaunchApiErrorCode } from "@/server/api/errors";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import type { ActionState } from "@/lib/form-state";
import { fail, invalid, ok, str } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";

/**
 * "Mark merchant no-show" and "Undo" on the booking page (spec 6.6). The service checks who may
 * act (active hosts from the start until 7 days after the end, admins any time) under the
 * caller's row-level security; both are refused while an admin is signed in as someone (A23).
 */

const markSchema = z.object({
  bookingId: z.uuid("Booking not found."),
  note: z.string().refine((v) => codePointLength(v) <= 500, "Keep the note under 500 characters.").optional(),
});
const undoSchema = z.object({
  bookingId: z.uuid("Booking not found."),
  reason: z.string().refine((v) => codePointLength(v) <= 500, "Keep the reason under 500 characters.").optional(),
});

const MESSAGES: Partial<Record<LaunchApiErrorCode, string>> = {
  not_found: "Booking not found.",
  forbidden: "Only the meeting's hosts, until 7 days after it ends, and admins can mark or undo a merchant no-show.",
  impersonating: IMPERSONATION_BLOCKED,
};

async function run(user: { impersonator: unknown }, bookingId: string, fn: () => Promise<string>): Promise<ActionState> {
  if (user.impersonator) return fail(IMPERSONATION_BLOCKED);
  try {
    const message = await fn();
    revalidatePath(`/bookings/${bookingId}`);
    revalidatePath("/bookings");
    revalidatePath("/dashboard");
    return ok(message);
  } catch (err) {
    if (err instanceof MerchantNoShowError) return fail(MESSAGES[err.code] ?? err.message);
    throw err;
  }
}

export async function markMerchantNoShowAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  const parsed = markSchema.safeParse({ bookingId: str(fd, "bookingId"), note: str(fd, "note") || undefined });
  if (!parsed.success) return invalid(parsed.error);
  const { bookingId, note } = parsed.data;
  return run(user, bookingId, async () => {
    const res = await audited(() => markMerchantNoShow({ user, surface: "web" }, bookingId, note ?? null), user);
    return res.created ? "Merchant marked as a no-show." : "The merchant was already marked as a no-show.";
  });
}

export async function undoMerchantNoShowAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  const parsed = undoSchema.safeParse({ bookingId: str(fd, "bookingId"), reason: str(fd, "reason") || undefined });
  if (!parsed.success) return invalid(parsed.error);
  const { bookingId, reason } = parsed.data;
  return run(user, bookingId, async () => {
    await audited(() => undoMerchantNoShow({ user, surface: "web" }, bookingId, reason ?? null), user);
    return "Merchant no-show undone.";
  });
}
