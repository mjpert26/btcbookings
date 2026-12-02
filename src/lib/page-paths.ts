/** Pure helpers for page URLs, used by src/proxy.ts. */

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
