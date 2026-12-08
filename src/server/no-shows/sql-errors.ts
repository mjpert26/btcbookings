import "server-only";
import type { LaunchApiErrorCode } from "@/server/api/errors";

/**
 * SQLSTATEs raised by the no-show functions of migration 20261209120300_no_shows.sql, and the
 * API error code each one maps to. BTC23 ("nothing to undo, clear or keep") maps by context.
 */
export const NO_SHOW_SQLSTATE = {
  notFound: "P0002",
  notAllowed: "BTC20",
  notStarted: "BTC21",
  notLive: "BTC22",
  nothingActive: "BTC23",
  impersonating: "BTC24",
  imported: "BTC25",
  adminOnly: "42501",
  invalid: "22023",
} as const;

/**
 * The API error code for a database error from a no-show function, or null when it is not one
 * of the codes above. `nothingActive` names the BTC23 meaning for the caller.
 */
export function noShowErrorCode(err: unknown, nothingActive: "not_marked" | "not_recorded"): LaunchApiErrorCode | null {
  switch ((err as { code?: string } | null)?.code) {
    case NO_SHOW_SQLSTATE.notFound:
      return "not_found";
    case NO_SHOW_SQLSTATE.notAllowed:
    case NO_SHOW_SQLSTATE.adminOnly:
      return "forbidden";
    case NO_SHOW_SQLSTATE.notStarted:
      return "not_started";
    case NO_SHOW_SQLSTATE.notLive:
      return "not_live";
    case NO_SHOW_SQLSTATE.nothingActive:
      return nothingActive;
    case NO_SHOW_SQLSTATE.impersonating:
      return "impersonating";
    case NO_SHOW_SQLSTATE.imported:
      return "imported";
    case NO_SHOW_SQLSTATE.invalid:
      return "invalid_request";
    default:
      return null;
  }
}
