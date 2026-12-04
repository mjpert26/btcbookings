import { describe, expect, it } from "vitest";
import {
  bookingPageElementId,
  bookingPageHref,
  EMPTY_SEARCH,
  escapeLike,
  hasControlCharacters,
  isApplePlatform,
  isQuickSearchShortcut,
  matchNavItems,
  moveActive,
  parseSearchQuery,
  quickSearchShortcut,
  searchStatus,
  type CommandNavItem,
} from "@/lib/search";

describe("parseSearchQuery", () => {
  it("trims and accepts 2 to 100 characters", () => {
    expect(parseSearchQuery("an")).toBe("an");
    expect(parseSearchQuery("  ana lopez  ")).toBe("ana lopez");
    expect(parseSearchQuery("x".repeat(100))).toBe("x".repeat(100));
  });

  it("refuses missing, short, blank, long and non-string values", () => {
    for (const v of [null, undefined, "", "a", " a ", "     ", "x".repeat(101), 42, ["an"]]) expect(parseSearchQuery(v)).toBeNull();
  });

  it("refuses control characters, which Postgres cannot take in a text parameter (U+0000)", () => {
    for (const v of ["ab\u0000cd", "\u0000\u0000", "ab\u0007", "a\u007fb", "ab\tcd", "ab\ncd", "\u0000 ana"]) expect(parseSearchQuery(v), JSON.stringify(v)).toBeNull();
    // Surrounding whitespace is trimmed first, so a trailing newline is not refused.
    expect(parseSearchQuery("ana\n")).toBe("ana");
  });
});

describe("hasControlCharacters", () => {
  it("finds U+0000 to U+001F and U+007F, and nothing else", () => {
    for (const v of ["\u0000", "a\u001fb", "\u007f", "a\tb"]) expect(hasControlCharacters(v), JSON.stringify(v)).toBe(true);
    for (const v of ["", "ana lopez", "50% off", "a_b\\c", "llamada de planificación", "\u0080", "\u00a0"]) expect(hasControlCharacters(v), JSON.stringify(v)).toBe(false);
  });
});

describe("bookingPageHref", () => {
  it("opens the editor only for people who can change any booking page (admins)", () => {
    expect(bookingPageHref("admin", "e1")).toBe("/event-types/e1");
  });

  it("opens the Booking pages list on the page's card for everyone else, whose editor access is refused", () => {
    expect(bookingPageHref("manager", "e1")).toBe("/event-types#page-e1");
    expect(bookingPageHref("user", "e1")).toBe("/event-types#page-e1");
  });

  it("points at the id of the page's card on the list", () => {
    expect(bookingPageElementId("e1")).toBe("page-e1");
    expect(bookingPageHref("user", "e1")).toBe(`/event-types#${bookingPageElementId("e1")}`);
  });
});

describe("searchStatus", () => {
  const base = { term: "", options: 0, loading: false, failed: false, copied: null };

  it("says nothing before the user types", () => {
    expect(searchStatus({ ...base, options: 7 })).toBe("");
  });

  it("announces the count for one-character queries, which only search Go to", () => {
    expect(searchStatus({ ...base, term: "a", options: 3 })).toBe("3 results");
    expect(searchStatus({ ...base, term: "a", options: 1 })).toBe("1 result");
    expect(searchStatus({ ...base, term: "q", options: 0 })).toBe("0 results");
  });

  it("announces the count, the search in progress or a failure for longer queries", () => {
    expect(searchStatus({ ...base, term: "ana", options: 2 })).toBe("2 results");
    expect(searchStatus({ ...base, term: "ana", options: 2, loading: true })).toBe("Searching…");
    expect(searchStatus({ ...base, term: "ana", options: 1, failed: true })).toBe("Could not load people and booking pages");
  });

  it("announces a copied link before anything else", () => {
    expect(searchStatus({ ...base, term: "ana", options: 2, copied: true })).toBe("Link copied to clipboard");
    expect(searchStatus({ ...base, term: "ana", options: 2, loading: true, copied: false })).toBe("Could not copy the link");
  });
});

describe("quick search shortcut", () => {
  const key = (over: Partial<Parameters<typeof isQuickSearchShortcut>[0]> = {}) => ({ key: "k", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...over });

  it("is Ctrl+K on Windows and Linux", () => {
    expect(isQuickSearchShortcut(key({ ctrlKey: true }), false)).toBe(true);
    expect(isQuickSearchShortcut(key({ ctrlKey: true, key: "K" }), false)).toBe(true);
    expect(isQuickSearchShortcut(key({ metaKey: true }), false)).toBe(false);
    expect(isQuickSearchShortcut(key({ ctrlKey: true, metaKey: true }), false)).toBe(false);
  });

  it("is Cmd+K on Apple platforms, leaving Ctrl+K to the text fields (delete to the end of the line)", () => {
    expect(isQuickSearchShortcut(key({ metaKey: true }), true)).toBe(true);
    expect(isQuickSearchShortcut(key({ ctrlKey: true }), true)).toBe(false);
    expect(isQuickSearchShortcut(key({ ctrlKey: true, metaKey: true }), true)).toBe(false);
  });

  it("ignores Alt, Shift, other keys and a bare K", () => {
    for (const apple of [false, true]) {
      const mod = apple ? { metaKey: true } : { ctrlKey: true };
      expect(isQuickSearchShortcut(key({ ...mod, altKey: true }), apple)).toBe(false);
      expect(isQuickSearchShortcut(key({ ...mod, shiftKey: true }), apple)).toBe(false);
      expect(isQuickSearchShortcut(key({ ...mod, key: "j" }), apple)).toBe(false);
      expect(isQuickSearchShortcut(key(), apple)).toBe(false);
    }
  });

  it("names the shortcut for the hint and for aria-keyshortcuts", () => {
    expect(quickSearchShortcut(false)).toEqual({ hint: "Ctrl K", aria: "Control+K" });
    expect(quickSearchShortcut(true)).toEqual({ hint: "\u2318K", aria: "Meta+K" });
  });

  it("recognises Apple platforms from userAgentData or navigator.platform", () => {
    expect(isApplePlatform({ platform: "MacIntel" })).toBe(true);
    expect(isApplePlatform({ platform: "iPhone" })).toBe(true);
    expect(isApplePlatform({ platform: "iPad" })).toBe(true);
    expect(isApplePlatform({ platform: "Linux x86_64", userAgentData: { platform: "macOS" } })).toBe(true);
    expect(isApplePlatform({ platform: "Win32" })).toBe(false);
    expect(isApplePlatform({ platform: "Linux x86_64" })).toBe(false);
    expect(isApplePlatform({ platform: "MacIntel", userAgentData: { platform: "Windows" } })).toBe(false);
    expect(isApplePlatform({ platform: "", userAgentData: { platform: "" } })).toBe(false);
    expect(isApplePlatform(undefined)).toBe(false);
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
