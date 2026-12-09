/** Turns a display name into a URL slug: "Mike Perticone" -> "mike-perticone". */
export function slugify(input: string): string {
  const s = input
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/g, "");
  return s || "user";
}

/**
 * Words that can never be a person or team slug: top-level routes (src/app), locale codes and a
 * few words kept for future pages. People and teams share the top-level namespace (/{slug}).
 * Keep in sync with app.slug_is_reserved() (migration 20261209140000); a unit test compares them.
 */
export const RESERVED_SLUGS = new Set([
  "_next", "about", "admin", "api", "auth", "availability", "b", "book", "booking", "bookings",
  "dashboard", "embed", "en", "es", "event-types", "favicon", "favicon-ico", "health", "help",
  "icon", "icon-png", "login", "logout", "manifest", "mcp", "not-found", "oauth", "public",
  "robots", "robots-txt", "settings", "sitemap", "sitemap-xml", "static", "status", "support",
  "t", "team", "teams", "well-known",
]);

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug);
}
