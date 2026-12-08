/**
 * Host swap types shared by the swap service (src/server/booking/swap.ts), the REST and MCP
 * endpoints and the Change host dialog (spec 2.1 to 2.6). Pure: safe in client and server code.
 */

/** A reason the swap can never go ahead, whoever asks and whatever they force. */
export type HardBlock =
  | "imported"
  | "not_live"
  | "already_started"
  | "host_not_on_booking"
  | "host_changed"
  | "target_inactive"
  | "target_already_host"
  | "target_no_calendar"
  | "host_double_booked";

export const HARD_BLOCKS: readonly HardBlock[] = [
  "imported",
  "not_live",
  "already_started",
  "host_not_on_booking",
  "host_changed",
  "target_inactive",
  "target_already_host",
  "target_no_calendar",
  "host_double_booked",
];

/**
 * A conflict a caller may override with a reason ("Assign anyway", REST force). time_off and
 * out_of_office are shown with times to managers and admins only; other callers get
 * "unavailable" without times (A26).
 */
export type SoftConflict =
  | { code: "outlook_busy"; start: string; end: string; showAs: "busy" | "tentative" | "workingElsewhere" }
  | { code: "outlook_not_verified" }
  | { code: "time_off"; start: string; end: string }
  | { code: "out_of_office"; start: string; end: string }
  | { code: "unavailable" }
  | { code: "outside_working_hours" };

export type SoftConflictCode = SoftConflict["code"];

export type HostCheck = {
  /** No hard blocks and no soft conflicts. */
  free: boolean;
  /** Outlook answered live for the target (source "live"). */
  checkedLive: boolean;
  /** Every conflict can be overridden by this caller on this surface (never on MCP). */
  canForce: boolean;
  hardBlocks: HardBlock[];
  conflicts: SoftConflict[];
};

/**
 * Conflict codes as the booking history and the admin channel show them: time off and out of
 * office collapse into "unavailable", because page owners, team admins and the hosts can read
 * the history.
 */
export type CollapsedConflictCode = "outlook_busy" | "outlook_not_verified" | "unavailable" | "outside_working_hours";

/** The distinct collapsed codes of `conflicts`, in a stable order. */
export function collapseConflictCodes(conflicts: readonly Pick<SoftConflict, "code">[]): CollapsedConflictCode[] {
  const order: CollapsedConflictCode[] = ["outlook_busy", "outlook_not_verified", "unavailable", "outside_working_hours"];
  const present = new Set<CollapsedConflictCode>(
    conflicts.map((c) => (c.code === "time_off" || c.code === "out_of_office" ? "unavailable" : c.code)),
  );
  return order.filter((c) => present.has(c));
}

/** Who asked, on which surface. Team admins cannot override time off or out of office (A3). */
export type SwapCallerRole = "admin" | "team_admin";
export type SwapSurface = "web" | "api" | "mcp";

/** Why a swap did not enqueue a Salesforce owner sync; final at enqueue time (spec 2.6). */
export type OwnerSyncNotApplicableReason = "not_primary" | "owner_mode" | "page_setting_off" | "imported" | "disabled";

export type SalesforceOwnerEnqueue =
  | { status: "queued"; reason: null }
  | { status: "not_applicable"; reason: OwnerSyncNotApplicableReason };

/** The swap that an earlier request already applied (changed: false). */
export type AppliedSwap = { id: string; actorUserId: string | null; at: string; forced: boolean };

/** The `reassignment` object of the REST 200 answer and the MCP result. */
export type Reassignment = {
  /** swapId */
  id: string;
  changed: boolean;
  replayed: boolean;
  appliedSwap: AppliedSwap | null;
  fromUserId: string;
  toUserId: string;
  role: "primary" | "collective";
  forced: boolean;
  checkedLive: boolean;
  overriddenConflicts: CollapsedConflictCode[];
  repNoShowCheckExempt: boolean;
  salesforceOwner: SalesforceOwnerEnqueue;
};

/** Error codes of the swap and the availability check, with their HTTP status (spec 2.6). */
export const SWAP_ERROR_STATUS = {
  invalid_request: 400,
  from_required: 400,
  forbidden: 403,
  not_found: 404,
  imported: 409,
  not_live: 409,
  already_started: 409,
  host_not_on_booking: 409,
  host_changed: 409,
  target_already_host: 409,
  target_inactive: 409,
  target_no_calendar: 409,
  host_double_booked: 409,
  host_unavailable: 409,
  idempotency_conflict: 409,
} as const;
export type SwapErrorCode = keyof typeof SWAP_ERROR_STATUS;

/** Details of a 409 host_unavailable answer. */
export type HostUnavailableDetails = { checkedLive: boolean; conflicts: SoftConflict[]; canForce: boolean };

/** Shown on MCP when a swap meets a conflict (MCP cannot force). */
export const MCP_CANNOT_FORCE_MESSAGE = "Resolve the conflict, or a person can use Assign anyway on the booking page.";
