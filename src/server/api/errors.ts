import "server-only";
import { ApiError } from "@/server/api/context";
import { SWAP_ERROR_STATUS, type SwapErrorCode } from "@/lib/host-swap";

/**
 * Error codes of the launch API endpoints and their HTTP status (spec sections 2.6, 5, 6.2, 6.5
 * and 6.8). Every package raises these through launchApiError(), so the REST answers, the MCP
 * results and the OpenAPI document agree. The body is { error: { code, message, details } }.
 */
export const LAUNCH_API_ERRORS = {
  ...SWAP_ERROR_STATUS,
  // Time off API (spec 5).
  time_off_limit: 409,
  idempotency_key_used: 409,
  // Merchant and rep no-shows (spec 6.2, 6.5).
  not_started: 409,
  not_marked: 409,
  not_recorded: 409,
  impersonating: 403,
  // Cancellation after the start (spec 6.8).
  reason_required: 409,
} as const satisfies Record<string, number>;
export type LaunchApiErrorCode = keyof typeof LAUNCH_API_ERRORS;

export const LAUNCH_API_MESSAGES: Record<LaunchApiErrorCode, string> = {
  invalid_request: "The request is invalid.",
  from_required: "This booking has more than one active host. Say which host to replace (fromUserId).",
  forbidden: "You do not have permission to do that.",
  not_found: "Not found.",
  imported: "This booking was imported from Calendly. Change it in Calendly.",
  not_live: "This booking is cancelled or was rescheduled.",
  already_started: "This meeting has started; its host can no longer be changed.",
  host_not_on_booking: "That user is not an active host of this booking.",
  host_changed: "The host changed since this request started. Check the booking and try again.",
  target_already_host: "That user is already a host of this booking.",
  target_inactive: "That user is not active.",
  target_no_calendar: "That user has no working Outlook connection.",
  host_double_booked: "That user has another BTC Scheduler meeting at this time.",
  host_unavailable: "That user is not free at this time.",
  idempotency_conflict: "This idempotency key was used with a different request.",
  time_off_limit: "This person already has 100 upcoming time off blocks.",
  idempotency_key_used: "This idempotency key was used for time off that has since been deleted.",
  not_started: "This meeting has not started yet.",
  not_marked: "No merchant no-show is marked on this booking.",
  not_recorded: "No rep no-show is recorded on this booking.",
  impersonating: "This is not available while you are signed in as someone else.",
  reason_required: "This meeting has started. Cancelling it needs a reason of at least 3 characters.",
};

export function launchApiError(code: LaunchApiErrorCode, details?: Record<string, unknown>, message?: string): ApiError {
  return new ApiError(LAUNCH_API_ERRORS[code], code, message ?? LAUNCH_API_MESSAGES[code], details);
}

export function isSwapErrorCode(code: string): code is SwapErrorCode {
  return Object.hasOwn(SWAP_ERROR_STATUS, code);
}
