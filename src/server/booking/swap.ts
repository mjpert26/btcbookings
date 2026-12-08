import "server-only";
import type { SessionUser } from "@/server/auth/session";
import type { liveFreeBusyDetailed } from "@/server/graph/busy";
import type { HostCheck, Reassignment, SwapErrorCode, SwapSurface } from "@/lib/host-swap";

/**
 * Host swap service (spec 2.1 to 2.5). Work package B implements checkHostAvailability and
 * swapBookingHost here; the exported names, types and signatures below are the contract the web
 * dialog (work package C), the REST routes and the MCP tools use.
 *
 * - The permission check runs under the caller's row-level security (app.can_swap_booking_host);
 *   the swap itself runs in one service transaction that re-checks app.swap_host_role after its
 *   locks.
 * - Web callers wrap the call in audited(fn, user) after assertNotImpersonating(user); REST and
 *   MCP callers wrap it in inCallerContext(caller, fn).
 * - Refusals throw SwapError with a code of SWAP_ERROR_STATUS (src/lib/host-swap.ts);
 *   host_unavailable carries HostUnavailableDetails.
 */

/** Who asks, and on which surface (MCP can never force). */
export type SwapActor = { user: SessionUser; surface: SwapSurface };

export type HostCheckRequest = {
  bookingId: string;
  toUserId: string;
  /** Required when the booking has more than one active host (from_required otherwise). */
  fromUserId?: string | null;
};

export type SwapRequest = HostCheckRequest & {
  /** "Assign anyway" (web) or force: true (REST). Never on MCP. */
  force?: boolean;
  /** Required with force: 3 to 500 characters. Kept only in the admin-only booking_swap.detail entry. */
  reason?: string | null;
  /** REST and MCP: 8 to 200 characters, scoped with apiIdempotencyKey(). */
  idempotencyKey?: string | null;
};

export type SwapOptions = {
  /** Live Outlook free/busy (5-second timeout in production); tests inject a fake. */
  liveBusy?: typeof liveFreeBusyDetailed;
  now?: Date;
  /** Tests fix the swap id; otherwise a new uuid. */
  swapId?: string;
};

export class SwapError extends Error {
  constructor(
    readonly code: SwapErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SwapError";
  }
}

/** The availability check of one target (read-only; same permission as the swap). */
export async function checkHostAvailability(actor: SwapActor, req: HostCheckRequest, opts: SwapOptions = {}): Promise<HostCheck> {
  void actor;
  void req;
  void opts;
  throw new Error("checkHostAvailability is implemented by work package B");
}

/** Swaps one host. Returns the `reassignment` object of the REST answer. */
export async function swapBookingHost(actor: SwapActor, req: SwapRequest, opts: SwapOptions = {}): Promise<Reassignment> {
  void actor;
  void req;
  void opts;
  throw new Error("swapBookingHost is implemented by work package B");
}
