import type { ChangeHostCheck } from "./change-host-actions";

/** A "Check availability" result with the choices it was run for. */
export type HeldCheck = { fromUserId: string; toUserId: string; result: ChangeHostCheck };

/**
 * What the Change host dialog shows and offers for the current choices (spec 2.7). A result
 * counts only for the host to replace and the new host it was run for: an answer that arrives
 * after the user picked someone else is not shown and offers no button.
 */
export function changeHostView(held: HeldCheck | null, fromUserId: string, toUserId: string) {
  const result = held && held.fromUserId === fromUserId && held.toUserId === toUserId ? held.result : null;
  const checked = result?.status === "checked" ? result : null;
  const blocked = !!checked && checked.hardBlocks.length > 0;
  return {
    result,
    checked,
    blocked,
    free: !!checked && !blocked && checked.free,
    /** "Assign anyway" is offered when there are conflicts and every one may be overridden. */
    forceable: !!checked && !blocked && !checked.free && checked.canForce,
  };
}
