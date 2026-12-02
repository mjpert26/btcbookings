import { DEFAULT_LOCALE, isLocale, type Locale } from "@/i18n/locales";
import { isReservedSlug } from "@/server/auth/slug";
import { slugSchema, tokenSchema } from "@/server/booking/validation";

/**
 * Pure helpers for page URLs, shared by src/proxy.ts and the root layout. The proxy passes
 * each page request's path and query to the layout in this request header.
 */
export const REQUEST_URL_HEADER = "x-btc-url";

/** First path segments whose paths keep their case: manage links (/b/{token}), APIs, MCP and OAuth. */
const CASE_SENSITIVE_ROOTS = new Set(["b", "api", "mcp", "oauth"]);
const PAGE_SEGMENT = /^[A-Za-z0-9-]+$/;

/**
 * The lowercase form of a page path that contains uppercase letters, or null when the path is
 * already lowercase or keeps its case. Only paths of one to four slug-like segments qualify
 * (every public booking page has that shape), so static files, /_next, /.well-known and
 * percent-encoded paths are never changed.
 */
export function lowercasePagePath(pathname: string): string | null {
  if (!/[A-Z]/.test(pathname)) return null;
  const segments = pathname.split("/").slice(1);
  if (segments.length > 4 || !segments.every((s) => PAGE_SEGMENT.test(s))) return null;
  if (CASE_SENSITIVE_ROOTS.has(segments[0].toLowerCase())) return null;
  return pathname.toLowerCase();
}

/**
 * What decides the document language (<html lang>) of a page:
 * - url: event pages (/{user}/{event}[/es], /t/{team}/{event}[/es]) and listing pages
 *   (/{user}, /t/{team}, with ?lang=es for Spanish);
 * - visitor: the home page, which follows the btc_locale cookie and the browser language;
 * - booking: manage links, which use the booking's language;
 * - default: every other page (internal pages are English only).
 */
export type DocumentLocaleSource =
  | { kind: "url"; locale: Locale }
  | { kind: "visitor" }
  | { kind: "booking"; token: string }
  | { kind: "default" };

export function documentLocaleSource(pathname: string, searchParams: URLSearchParams): DocumentLocaleSource {
  if (pathname === "/") return { kind: "visitor" };
  const segments = pathname.split("/").slice(1);
  if (segments[0] === "b") {
    return segments.length === 2 && tokenSchema.safeParse(segments[1]).success ? { kind: "booking", token: segments[1] } : { kind: "default" };
  }
  // [owner, event?, language?] for team pages (/t/...) and user pages (/{user}/...).
  const page = segments[0] === "t" ? segments.slice(1) : isReservedSlug(segments[0]) ? [] : segments;
  if (!page.length || !page.slice(0, 2).every((s) => slugSchema.safeParse(s).success)) return { kind: "default" };
  if (page.length === 1) {
    const lang = searchParams.getAll("lang");
    return { kind: "url", locale: lang.length === 1 && isLocale(lang[0]) ? lang[0] : DEFAULT_LOCALE };
  }
  if (page.length === 2) return { kind: "url", locale: DEFAULT_LOCALE };
  if (page.length === 3 && isLocale(page[2]) && page[2] !== DEFAULT_LOCALE) return { kind: "url", locale: page[2] };
  return { kind: "default" };
}
