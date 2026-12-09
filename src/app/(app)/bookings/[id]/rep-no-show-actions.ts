"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import type { ActionState } from "@/lib/form-state";
import { fail, invalid, ok, str } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";
import { clearReasonSchema, clearRepNoShow, keepNoteSchema, keepRepNoShow, RepNoShowActionError } from "@/server/no-shows/rep-actions";

/**
 * Clear and Keep on the booking page's rep no-show notice (spec 6.5). Admins only: the database
 * functions refuse everyone else, including an admin signed in as someone who is not an admin.
 * The audit entry (by the record's mode) records the request's ip hash.
 */

const ADMINS_ONLY = "Only admins can clear or keep a rep no-show.";

const clearSchema = z.object({ bookingId: z.uuid(), reason: clearReasonSchema });
const keepSchema = z.object({ bookingId: z.uuid(), note: keepNoteSchema });

function revalidate(bookingId: string): void {
  revalidatePath(`/bookings/${bookingId}`);
  revalidatePath("/bookings");
  revalidatePath("/dashboard");
}

function failed(err: unknown, field: string): ActionState {
  if (err instanceof RepNoShowActionError) {
    if (err.code === "forbidden") return fail(ADMINS_ONLY);
    return fail(err.message, err.code === "invalid_request" ? { [field]: err.message } : undefined);
  }
  throw err;
}

export async function clearRepNoShowAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (user.role !== "admin") return fail(ADMINS_ONLY);
  const parsed = clearSchema.safeParse({ bookingId: str(fd, "bookingId"), reason: str(fd, "reason") });
  if (!parsed.success) return invalid(parsed.error);
  try {
    await audited(() => clearRepNoShow(user, parsed.data.bookingId, parsed.data.reason), user);
  } catch (err) {
    return failed(err, "reason");
  }
  revalidate(parsed.data.bookingId);
  return ok("Rep no-show cleared. The record stays visible with your reason.");
}

export async function keepRepNoShowAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  if (user.role !== "admin") return fail(ADMINS_ONLY);
  const parsed = keepSchema.safeParse({ bookingId: str(fd, "bookingId"), note: str(fd, "note") || null });
  if (!parsed.success) return invalid(parsed.error);
  try {
    await audited(() => keepRepNoShow(user, parsed.data.bookingId, parsed.data.note), user);
  } catch (err) {
    return failed(err, "note");
  }
  revalidate(parsed.data.bookingId);
  return ok("Rep no-show kept. The dispute is closed.");
}
