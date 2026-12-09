import { z } from "zod";
import { can, type Role } from "@/lib/permissions";

/**
 * Quick search (Ctrl+K): shared by GET /api/search (src/app/api/search/route.ts),
 * src/server/search.ts and the dialog (src/components/app/CommandDialog.tsx). Client-safe.
 */

export const PEOPLE_LIMIT = 5;
export const PAGES_LIMIT = 8;
/** The dialog asks the server this long after the last keystroke. */
export const SEARCH_DEBOUNCE_MS = 200;

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/**
 * Whether `text` contains a control character (U+0000 to U+001F, U+007F). Search text with one
 * is refused before it reaches a query: Postgres rejects U+0000 in a text parameter, which would
 * otherwise fail the request and log an error.
 */
export function hasControlCharacters(text: string): boolean {
  return CONTROL_CHARACTERS.test(text);
}

const querySchema = z
  .string()
  .trim()
  .min(2)
  .max(100)
  .refine((text) => !hasControlCharacters(text));

/**
 * The trimmed search text, or null when it is missing, not a string, not 2 to 100 characters,
 * or contains a control character.
 */
export function parseSearchQuery(raw: unknown): string | null {
  const parsed = querySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** `text` for a LIKE pattern in which %, _ and \ match themselves (as on Admin > Users). */
export function escapeLike(text: string): string {
  return text.replace(/[%_\\]/g, (c) => `\\${c}`);
}

/** A person (admins only): what the dialog shows and what opening needs. */
export type SearchPerson = { id: string; name: string; email: string; role: Role; active: boolean };

/**
 * A booking page. Opening it goes to `href` (bookingPageHref()); publicPath is copied with the
 * app's base URL. Null for a shared meeting type not assigned to the viewer (it has one address
 * per assigned person).
 */
export type SearchPage = { id: string; name: string; publicPath: string | null; teamName: string | null; href: string };

/** The id of a booking page's card on the Booking pages list, the target of `/event-types#page-<id>`. */
export function bookingPageElementId(id: string): string {
  return `page-${id}`;
}

/**
 * Where quick search opens a booking page. Only people who can change any booking page
 * (pages.manage_all: admins) open the editor at /event-types/<id>. Everyone else opens the
 * Booking pages list on the page's card (`/event-types#page-<id>`), which takes focus and shows
 * the public link and Copy link: the editor sends anyone else back to the list with an "admins
 * only" notice.
 */
export function bookingPageHref(role: Role, id: string): string {
  return can(role, "pages.manage_all") ? `/event-types/${id}` : `/event-types#${bookingPageElementId(id)}`;
}

export type SearchResponse = { people: SearchPerson[]; pages: SearchPage[] };

export const EMPTY_SEARCH: SearchResponse = { people: [], pages: [] };

/**
 * What quick search announces in its live region: a copied link first, then "Searching…" or a
 * failure while people and booking pages load, else the number of results. Every non-empty
 * query is counted, including one character, which matches only the Go to links.
 */
export function searchStatus(s: { term: string; options: number; loading: boolean; failed: boolean; copied: boolean | null }): string {
  if (s.copied !== null) return s.copied ? "Link copied to clipboard" : "Could not copy the link";
  if (!s.term) return "";
  if (s.loading) return "Searching…";
  if (s.failed) return "Could not load people and booking pages";
  return `${s.options} result${s.options === 1 ? "" : "s"}`;
}

/** A navigation link quick search can open. navLinks() in src/lib/nav.ts returns these. */
export type CommandNavItem = { id: string; label: string; href: string; trail: string[] };

/** The links whose label or headings contain every word of `query`; all of them for an empty query. */
export function matchNavItems<T extends CommandNavItem>(items: readonly T[], query: string): T[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...items];
  return items.filter((item) => {
    const text = [...item.trail, item.label].join(" ").toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** The option index after moving by `delta`, wrapping; -1 when there are no options. */
export function moveActive(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return (((current + delta) % count) + count) % count;
}

/** The keys of a keydown event that decide whether it is the quick search shortcut. */
export type ShortcutKeyEvent = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** The part of `navigator` that tells Apple platforms apart (userAgentData is Chromium only). */
export type PlatformInfo = { platform?: string; userAgentData?: { platform?: string } };

/** Whether the browser runs on macOS, iOS or iPadOS, where the shortcut is Cmd+K. */
export function isApplePlatform(nav: PlatformInfo | undefined): boolean {
  const platform = nav?.userAgentData?.platform || nav?.platform || "";
  return /mac|iphone|ipad|ipod/i.test(platform);
}

/**
 * Quick search opens with Cmd+K on Apple platforms and Ctrl+K elsewhere. On Apple platforms
 * Ctrl+K is left alone: in a text field it deletes to the end of the line.
 */
export function isQuickSearchShortcut(e: ShortcutKeyEvent, apple: boolean): boolean {
  if (e.altKey || e.shiftKey || e.key.toLowerCase() !== "k") return false;
  return apple ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** The shortcut as the search button shows it (`hint`) and announces it (aria-keyshortcuts). */
export function quickSearchShortcut(apple: boolean): { hint: string; aria: string } {
  return apple ? { hint: "\u2318K", aria: "Meta+K" } : { hint: "Ctrl K", aria: "Control+K" };
}
