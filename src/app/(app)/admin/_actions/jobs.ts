"use server";

import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/server/auth/session";
import { retryDeadJob } from "@/server/alerts/retry";
import type { ActionState } from "@/lib/form-state";
import { fail, isUuid, ok, pgCode, str } from "@/server/ui/form";
import { adminError, audited } from "@/server/ui/admin";

/**
 * Admin retry of a dead Outlook event or email job (Admin overview and booking page). The
 * back-end module checks the admin role again and writes the audit entry in the same
 * transaction as the change.
 */

const RETRY_ERRORS: Record<string, string> = {
  "42501": "You do not have permission to do that.",
  P0002: "Job not found.",
  "22023": "Only Outlook event and email jobs can be retried here.",
  "55000": "This job can no longer be retried. It may have been retried already, or it no longer applies.",
};

export async function retryDeadJobAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const jobId = str(fd, "jobId");
  if (!isUuid(jobId)) return fail("Invalid job.");
  let res;
  try {
    res = await audited(() => retryDeadJob(user, jobId));
  } catch (err) {
    const code = pgCode(err);
    if (code && RETRY_ERRORS[code]) return fail(RETRY_ERRORS[code]);
    return adminError(err);
  }
  revalidatePath("/admin");
  if (res.bookingId) revalidatePath(`/bookings/${res.bookingId}`);
  return ok(`Job queued for retry. It has up to ${res.maxAttempts - res.attempts} more attempts.`);
}
