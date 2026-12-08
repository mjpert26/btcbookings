"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertNotImpersonating, ImpersonationBlockedError, requireUser } from "@/server/auth/session";
import { checkHostAvailability, swapBookingHost, SwapError } from "@/server/booking/swap";
import { changeHostNotes } from "@/server/booking/swap-dialog";
import type { ActionState } from "@/lib/form-state";
import type { HostUnavailableDetails } from "@/lib/host-swap";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { conflictLine, HARD_BLOCK_TEXT, repNoShowNote, salesforceOwnerNote, SHORT_NOTICE_NOTE, swapErrorText } from "@/lib/change-host-text";
import { audited } from "@/server/ui/admin";
import { fail, ok, str } from "@/server/ui/form";

/**
 * Server actions of the Change host dialog (spec 2.1 and 2.7). The availability check and the
 * swap are src/server/booking/swap.ts; the swap re-runs the check and never trusts the result
 * the dialog showed. Both actions are refused while an admin is signed in as someone (A23).
 */

const hostsSchema = z.object({
  bookingId: z.uuid(),
  fromUserId: z.uuid(),
  toUserId: z.uuid(),
});

/** The worded result of "Check availability". */
export type ChangeHostCheck =
  | { status: "error"; message: string }
  | {
      status: "checked";
      free: boolean;
      /** "Assign anyway" is offered when there are conflicts and every one may be overridden. */
      canForce: boolean;
      checkedLive: boolean;
      hardBlocks: string[];
      conflicts: string[];
      newHostName: string;
      /** Salesforce owner, rep no-show (late change) and short-notice notes. */
      notes: string[];
      /** Shown next to "Assign anyway": a forced change is never checked for a rep no-show. */
      forcedNote: string;
    };

function refusal(err: unknown): string | null {
  if (err instanceof ImpersonationBlockedError) return IMPERSONATION_BLOCKED;
  if (err instanceof SwapError) return swapErrorText(err.code);
  return null;
}

export async function checkChangeHostAction(input: { bookingId: string; fromUserId: string; toUserId: string }): Promise<ChangeHostCheck> {
  const user = await requireUser();
  const parsed = hostsSchema.safeParse(input);
  try {
    assertNotImpersonating(user);
    if (!parsed.success) return { status: "error", message: "Choose the host to replace and the new host." };
    // Permission for this person first (under the user's row-level security), then the notes.
    const notes = await changeHostNotes(user, parsed.data);
    const check = await checkHostAvailability({ user, surface: "web" }, parsed.data);
    return {
      status: "checked",
      free: check.free,
      canForce: check.canForce,
      checkedLive: check.checkedLive,
      hardBlocks: check.hardBlocks.map((b) => HARD_BLOCK_TEXT[b] ?? swapErrorText(b)),
      conflicts: check.conflicts.map((c) => conflictLine(c, user.timezone)),
      newHostName: notes.newHostName,
      notes: [
        ...(notes.salesforceOwnerChange ? [salesforceOwnerNote(notes.newHostName)] : []),
        ...(notes.repNoShowExempt ? [repNoShowNote(notes.newHostName, "late")] : []),
        ...(notes.shortNotice ? [SHORT_NOTICE_NOTE] : []),
      ],
      forcedNote: repNoShowNote(notes.newHostName, "forced"),
    };
  } catch (err) {
    const message = refusal(err);
    if (message) return { status: "error", message };
    throw err;
  }
}

const REASON_HINT = "Give a reason of 3 to 500 characters. Only admins can read it.";

const swapSchema = hostsSchema.extend({
  // The value of the submit button that sent the form: "false" from "Change host", "true" from
  // "Assign anyway". A form sent without one (Enter in the search box before a check) is refused.
  force: z.enum(["true", "false"]).transform((v) => v === "true"),
  reason: z.string(),
});

export async function changeHostAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  try {
    assertNotImpersonating(user);
  } catch (err) {
    return fail(refusal(err) ?? IMPERSONATION_BLOCKED);
  }
  const parsed = swapSchema.safeParse({
    bookingId: str(fd, "bookingId"),
    fromUserId: str(fd, "fromUserId"),
    toUserId: str(fd, "toUserId"),
    force: fd.get("force"),
    reason: str(fd, "reason"),
  });
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0];
    if (field === "fromUserId") return fail("Choose the host to replace.", { fromUserId: "Choose the host to replace." });
    if (field === "toUserId") return fail("Choose the new host.", { toUserId: "Choose the new host." });
    return fail("Reload the page and try again.");
  }
  const { bookingId, fromUserId, toUserId, force, reason } = parsed.data;
  if (force && (reason.length < 3 || reason.length > 500)) return fail(REASON_HINT, { reason: REASON_HINT });

  try {
    const result = await audited(
      () => swapBookingHost({ user, surface: "web" }, { bookingId, fromUserId, toUserId, force, reason: force ? reason : null }),
      user,
    );
    revalidatePath(`/bookings/${bookingId}`);
    revalidatePath("/bookings");
    revalidatePath("/dashboard");
    return ok(result.changed ? "Host changed. The invitee and both hosts will be notified." : "This host change had already been made. Nothing else was changed.");
  } catch (err) {
    if (err instanceof SwapError && err.code === "host_unavailable") {
      const details = err.details as Partial<HostUnavailableDetails> | undefined;
      const lines = (details?.conflicts ?? []).map((c) => conflictLine(c, user.timezone));
      return fail(lines.length ? `${swapErrorText(err.code)} ${lines.join("; ")}.` : swapErrorText(err.code));
    }
    const message = refusal(err);
    if (message) return fail(message);
    throw err;
  }
}
