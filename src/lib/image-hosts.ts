/**
 * Remote hosts that may serve images on app pages. The Content-Security-Policy img-src
 * directive in next.config.ts is built from REMOTE_IMAGE_SOURCES, and the Salesforce headshot
 * sync (src/server/salesforce/headshots.ts) accepts only URLs that isAllowedRemoteImageHost()
 * allows, so a stored photo always renders. Keep this file free of path aliases and
 * server-only imports: next.config.ts imports it.
 */

/** Host suffixes, each matching any subdomain (CSP "https://*.<suffix>"), never the bare suffix. */
export const REMOTE_IMAGE_HOST_SUFFIXES: readonly string[] = ["supabase.co"];

/** The img-src sources for the suffixes above, https only. */
export const REMOTE_IMAGE_SOURCES: readonly string[] = REMOTE_IMAGE_HOST_SUFFIXES.map((s) => `https://*.${s}`);

/** Whether an https URL's hostname (lowercase, no port) is covered by REMOTE_IMAGE_SOURCES. */
export function isAllowedRemoteImageHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return REMOTE_IMAGE_HOST_SUFFIXES.some((suffix) => host.endsWith(`.${suffix}`) && host.length > suffix.length + 1);
}
