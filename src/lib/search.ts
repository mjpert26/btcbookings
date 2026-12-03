import { z } from "zod";
import type { Role } from "@/lib/permissions";

/**
 * Quick search (Ctrl+K): shared by GET /api/search (src/app/api/search/route.ts),
 * src/server/search.ts and the dialog (src/components/app/CommandDialog.tsx). Client-safe.
 */

export const PEOPLE_LIMIT = 5;
export const PAGES_LIMIT = 8;
/** The dialog asks the server this long after the last keystroke. */
export const SEARCH_DEBOUNCE_MS = 200;

const querySchema = z.string().trim().min(2).max(100);

/** The trimmed search text, or null when it is missing, not a string, or not 2 to 100 characters. */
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

/** A booking page: opened at /event-types/<id>; publicPath is copied with the app's base URL. */
export type SearchPage = { id: string; name: string; publicPath: string; teamName: string | null };

export type SearchResponse = { people: SearchPerson[]; pages: SearchPage[] };

export const EMPTY_SEARCH: SearchResponse = { people: [], pages: [] };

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
