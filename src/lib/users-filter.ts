import type { Role } from "@/lib/permissions";
import { hasControlCharacters } from "@/lib/search";

/**
 * Role filter chips of Admin > Users (?role=). Pure, so the page and the unit tests share it.
 * "Needs attention" means an active user whose Outlook connection is not healthy (broken,
 * disconnected or never connected), or an inactive user who still hosts upcoming bookings.
 */
export const USER_FILTERS = ["all", "agent", "manager", "admin", "attention"] as const;
export type UserFilter = (typeof USER_FILTERS)[number];

export const USER_FILTER_LABEL: Record<UserFilter, string> = {
  all: "All",
  agent: "Agents",
  manager: "Managers",
  admin: "Admins",
  attention: "Needs attention",
};

/** "organization": no healthy delegated connection, but the Outlook organization connection serves the calendar. */
export type CalendarStatus = "healthy" | "organization" | "broken" | "disconnected" | null;

/** What the filter needs to know about one user. */
export type UserFilterRow = { role: Role; isActive: boolean; calendar: CalendarStatus; upcoming: number };

const ROLE_OF: Partial<Record<UserFilter, Role>> = { agent: "user", manager: "manager", admin: "admin" };

/** The filter named by a ?role= value; "all" for a missing, repeated or unknown value. */
export function parseUserFilter(value: unknown): UserFilter {
  return typeof value === "string" && (USER_FILTERS as readonly string[]).includes(value) ? (value as UserFilter) : "all";
}

/**
 * The Users page's search text (?q=): trimmed and at most 100 characters. Empty when it is
 * missing, repeated or contains a control character (Postgres rejects U+0000 in a query), so such
 * a search is ignored instead of failing the page.
 */
export function parseUserSearch(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim().slice(0, 100);
  return hasControlCharacters(text) ? "" : text;
}

export function needsAttention(row: UserFilterRow): boolean {
  return row.isActive ? row.calendar !== "healthy" && row.calendar !== "organization" : row.upcoming > 0;
}

export function matchesUserFilter(row: UserFilterRow, filter: UserFilter): boolean {
  if (filter === "all") return true;
  if (filter === "attention") return needsAttention(row);
  return row.role === ROLE_OF[filter];
}

/** How many rows each chip shows. */
export function countUserFilters(rows: readonly UserFilterRow[]): Record<UserFilter, number> {
  const counts = Object.fromEntries(USER_FILTERS.map((f) => [f, 0])) as Record<UserFilter, number>;
  for (const row of rows) {
    for (const f of USER_FILTERS) if (matchesUserFilter(row, f)) counts[f]++;
  }
  return counts;
}

/** The ?role= value of a filter: null for "all", which needs none. */
export function userFilterParam(filter: UserFilter): string | null {
  return filter === "all" ? null : filter;
}

export type OutlookTone = "healthy" | "warning" | "danger" | "neutral";

/** How Admin > Users shows a user's Outlook connection (tone for StatusDot, and its words). */
export function outlookState(calendar: CalendarStatus): { tone: OutlookTone; label: string } {
  switch (calendar) {
    case "healthy":
      return { tone: "healthy", label: "Connected" };
    case "organization":
      return { tone: "healthy", label: "Connected (organization)" };
    case "broken":
      return { tone: "warning", label: "Needs reconnect" };
    case "disconnected":
      return { tone: "danger", label: "Disconnected" };
    default:
      return { tone: "neutral", label: "Not connected" };
  }
}
