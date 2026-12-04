import { describe, expect, it } from "vitest";
import {
  countUserFilters,
  matchesUserFilter,
  needsAttention,
  outlookState,
  parseUserFilter,
  parseUserSearch,
  USER_FILTER_LABEL,
  USER_FILTERS,
  userFilterParam,
  type UserFilterRow,
} from "@/lib/users-filter";

const row = (over: Partial<UserFilterRow> = {}): UserFilterRow => ({ role: "user", isActive: true, calendar: "healthy", upcoming: 0, ...over });

// Shaped like the internal e2e seed: Mike (admin, connected), Ana (agent, connected), Bob (agent,
// broken Outlook), Carla (agent, never connected), Mara (manager, never connected) and Ivan
// (inactive agent without bookings).
const SEED: UserFilterRow[] = [
  row({ role: "admin" }),
  row(),
  row({ calendar: "broken", upcoming: 2 }),
  row({ calendar: null }),
  row({ role: "manager", calendar: null }),
  row({ isActive: false, calendar: null }),
];

describe("parseUserFilter", () => {
  it("accepts the five filters", () => {
    for (const f of USER_FILTERS) expect(parseUserFilter(f)).toBe(f);
  });

  it("falls back to all for anything else", () => {
    for (const v of [undefined, null, "", "user", "Admin", "agents", ["agent", "admin"], 3]) expect(parseUserFilter(v)).toBe("all");
  });
});

describe("needsAttention", () => {
  it.each([
    ["an active user with a healthy Outlook", row(), false],
    ["an active user with a broken Outlook", row({ calendar: "broken" }), true],
    ["an active user with a disconnected Outlook", row({ calendar: "disconnected" }), true],
    ["an active user who never connected Outlook", row({ calendar: null }), true],
    ["an inactive user who still hosts bookings", row({ isActive: false, upcoming: 3 }), true],
    ["an inactive user without bookings", row({ isActive: false, calendar: "broken" }), false],
  ])("%s: %s", (_name, r, expected) => {
    expect(needsAttention(r)).toBe(expected);
  });
});

describe("matchesUserFilter", () => {
  it("filters by role, keeping inactive users in their role", () => {
    expect(matchesUserFilter(row({ isActive: false }), "agent")).toBe(true);
    expect(matchesUserFilter(row(), "manager")).toBe(false);
    expect(matchesUserFilter(row({ role: "manager" }), "manager")).toBe(true);
    expect(matchesUserFilter(row({ role: "admin" }), "admin")).toBe(true);
    expect(matchesUserFilter(row({ role: "admin" }), "agent")).toBe(false);
    expect(matchesUserFilter(row({ role: "admin", isActive: false }), "all")).toBe(true);
  });

  it("uses needsAttention for Needs attention", () => {
    expect(matchesUserFilter(row({ calendar: "broken" }), "attention")).toBe(true);
    expect(matchesUserFilter(row(), "attention")).toBe(false);
  });
});

describe("countUserFilters", () => {
  it("counts every chip", () => {
    expect(countUserFilters(SEED)).toEqual({ all: 6, agent: 4, manager: 1, admin: 1, attention: 3 });
    expect(countUserFilters([])).toEqual({ all: 0, agent: 0, manager: 0, admin: 0, attention: 0 });
  });
});

describe("labels and parameters", () => {
  it("labels the chips in order", () => {
    expect(USER_FILTERS.map((f) => USER_FILTER_LABEL[f])).toEqual(["All", "Agents", "Managers", "Admins", "Needs attention"]);
  });

  it("puts no parameter on All", () => {
    expect(USER_FILTERS.map(userFilterParam)).toEqual([null, "agent", "manager", "admin", "attention"]);
  });
});

describe("outlookState", () => {
  it("describes each connection state in words", () => {
    expect(outlookState("healthy")).toEqual({ tone: "healthy", label: "Connected" });
    expect(outlookState("broken")).toEqual({ tone: "warning", label: "Needs reconnect" });
    expect(outlookState("disconnected")).toEqual({ tone: "danger", label: "Disconnected" });
    expect(outlookState(null)).toEqual({ tone: "neutral", label: "Not connected" });
  });
});

describe("parseUserSearch", () => {
  it("trims and keeps at most 100 characters", () => {
    expect(parseUserSearch("  carla  ")).toBe("carla");
    expect(parseUserSearch("x".repeat(120))).toBe("x".repeat(100));
  });

  it("is empty for a missing, repeated or non-string parameter", () => {
    for (const v of [undefined, null, 42, ["carla", "ana"]]) expect(parseUserSearch(v)).toBe("");
  });

  it("ignores search text with control characters, which Postgres cannot take (U+0000)", () => {
    for (const v of ["ab\u0000cd", "carla\u0007", "a\tb"]) expect(parseUserSearch(v), JSON.stringify(v)).toBe("");
  });
});
