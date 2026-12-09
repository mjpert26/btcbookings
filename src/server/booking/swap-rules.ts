import type { HardBlock, HostCheck, SoftConflict, SwapCallerRole, SwapSurface } from "@/lib/host-swap";

/**
 * Pure rules of the host swap (spec 2.2, A3, A4, A26): how a host check is shown to its
 * caller and what the caller may force. Used by src/server/booking/swap.ts.
 *
 * - Callers who are not managers (app.is_manager() false, so team admins) see time off and
 *   out of office as one "unavailable" conflict without times, matching the time_off_select
 *   policy.
 * - Admins may override every soft conflict; team admins every one except time off and out
 *   of office; nobody on MCP; hard blocks never.
 */

/** Hard blocks in the order a refused swap reports them: the booking first, the double booking last. */
export const HARD_BLOCK_ORDER: readonly HardBlock[] = [
  "imported",
  "not_live",
  "already_started",
  "target_inactive",
  "host_not_on_booking",
  "host_changed",
  "target_already_host",
  "target_no_calendar",
  "host_double_booked",
];

/** Distinct hard blocks in HARD_BLOCK_ORDER. */
export function orderHardBlocks(blocks: readonly HardBlock[]): HardBlock[] {
  const present = new Set(blocks);
  return HARD_BLOCK_ORDER.filter((b) => present.has(b));
}

/** The hard block a swap answers with (409), or null. */
export function firstHardBlock(blocks: readonly HardBlock[]): HardBlock | null {
  return orderHardBlocks(blocks)[0] ?? null;
}

const UNAVAILABLE_KINDS = new Set<SoftConflict["code"]>(["time_off", "out_of_office", "unavailable"]);

/**
 * Conflicts as the caller may see them. For non-managers, time off and out of office become one
 * { code: "unavailable" } at the place of the first of them.
 */
export function conflictsForViewer(conflicts: readonly SoftConflict[], viewer: { manager: boolean }): SoftConflict[] {
  if (viewer.manager) return [...conflicts];
  const out: SoftConflict[] = [];
  let unavailable = false;
  for (const c of conflicts) {
    if (!UNAVAILABLE_KINDS.has(c.code)) out.push(c);
    else if (!unavailable) {
      unavailable = true;
      out.push({ code: "unavailable" });
    }
  }
  return out;
}

/** Whether `role` may override every one of `conflicts` on `surface` (A3, A4). */
export function canOverride(conflicts: readonly Pick<SoftConflict, "code">[], role: SwapCallerRole | null, surface: SwapSurface): boolean {
  if (surface === "mcp" || !role) return false;
  if (role === "admin") return true;
  return !conflicts.some((c) => UNAVAILABLE_KINDS.has(c.code));
}

export type SwapViewer = { role: SwapCallerRole | null; manager: boolean; surface: SwapSurface };

/**
 * The HostCheck a caller receives. canForce is true only when there is something to force
 * (no hard block, at least one conflict) and the caller may override all of it.
 */
export function presentHostCheck(
  raw: { hardBlocks: readonly HardBlock[]; conflicts: readonly SoftConflict[]; checkedLive: boolean },
  viewer: SwapViewer,
): HostCheck {
  const hardBlocks = orderHardBlocks(raw.hardBlocks);
  const conflicts = conflictsForViewer(raw.conflicts, viewer);
  return {
    free: hardBlocks.length === 0 && conflicts.length === 0,
    checkedLive: raw.checkedLive,
    canForce: hardBlocks.length === 0 && conflicts.length > 0 && canOverride(raw.conflicts, viewer.role, viewer.surface),
    hardBlocks,
    conflicts,
  };
}

export const FORCE_REASON_MIN = 3;
export const FORCE_REASON_MAX = 500;

/** The trimmed force reason when it has 3 to 500 characters, else null (A4). */
export function forceReason(reason: string | null | undefined): string | null {
  const r = (reason ?? "").trim();
  return r.length >= FORCE_REASON_MIN && r.length <= FORCE_REASON_MAX ? r : null;
}
