import { describe, expect, it } from "vitest";
import { EMPTY_SEARCH, escapeLike, matchNavItems, moveActive, parseSearchQuery, type CommandNavItem } from "@/lib/search";

describe("parseSearchQuery", () => {
  it("trims and accepts 2 to 100 characters", () => {
    expect(parseSearchQuery("an")).toBe("an");
    expect(parseSearchQuery("  ana lopez  ")).toBe("ana lopez");
    expect(parseSearchQuery("x".repeat(100))).toBe("x".repeat(100));
  });

  it("refuses missing, short, blank, long and non-string values", () => {
    for (const v of [null, undefined, "", "a", " a ", "     ", "x".repeat(101), 42, ["an"]]) expect(parseSearchQuery(v)).toBeNull();
  });
});

describe("escapeLike", () => {
  it("makes %, _ and backslash match themselves", () => {
    expect(escapeLike("50%")).toBe("50\\%");
    expect(escapeLike("a_b")).toBe("a\\_b");
    expect(escapeLike("c:\\x")).toBe("c:\\\\x");
    expect(escapeLike("plain text")).toBe("plain text");
  });
});

describe("matchNavItems", () => {
  const items: CommandNavItem[] = [
    { id: "dashboard", label: "Dashboard", href: "/dashboard", trail: [] },
    { id: "admin.users", label: "Users", href: "/admin/users", trail: ["Admin", "People"] },
    { id: "admin.timeOff", label: "Time off", href: "/admin/time-off", trail: ["Admin", "People"] },
    { id: "admin.audit", label: "Audit log", href: "/admin/audit", trail: ["Admin", "System"] },
  ];
  const ids = (q: string) => matchNavItems(items, q).map((i) => i.id);

  it("returns every item, in order, for an empty query", () => {
    expect(ids("")).toEqual(["dashboard", "admin.users", "admin.timeOff", "admin.audit"]);
    expect(ids("   ")).toEqual(["dashboard", "admin.users", "admin.timeOff", "admin.audit"]);
  });

  it("matches labels without regard to case", () => {
    expect(ids("TIME")).toEqual(["admin.timeOff"]);
  });

  it("matches group and section headings", () => {
    expect(ids("people")).toEqual(["admin.users", "admin.timeOff"]);
  });

  it("needs every word", () => {
    expect(ids("admin audit")).toEqual(["admin.audit"]);
    expect(ids("people audit")).toEqual([]);
  });
});

describe("moveActive", () => {
  it("moves and wraps", () => {
    expect(moveActive(0, 1, 3)).toBe(1);
    expect(moveActive(2, 1, 3)).toBe(0);
    expect(moveActive(0, -1, 3)).toBe(2);
  });

  it("starts at an end when nothing is active, and is -1 without options", () => {
    expect(moveActive(-1, 1, 3)).toBe(0);
    expect(moveActive(-1, -1, 3)).toBe(2);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});

describe("EMPTY_SEARCH", () => {
  it("has no people and no pages", () => {
    expect(EMPTY_SEARCH).toEqual({ people: [], pages: [] });
  });
});
