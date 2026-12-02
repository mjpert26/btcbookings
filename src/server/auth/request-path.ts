// No "server-only" import: src/proxy.ts uses this module too.

import { safeReturnTo } from "@/server/http/redirects";

/**
 * Request header in which src/proxy.ts records the path and query of the page being requested,
 * so that requireUser() can send a signed-out visitor to sign-in and back to that page. Server
 * Components cannot read the request URL otherwise.
 */
export const REQUEST_PATH_HEADER = "x-btc-request-path";

/** Path and query of a request URL, without the router's internal _rsc parameter. */
export function requestPath(url: { pathname: string; search: string }): string {
  const params = new URLSearchParams(url.search);
  params.delete("_rsc");
  const query = params.toString();
  return url.pathname + (query ? `?${query}` : "");
}

/**
 * The sign-in page URL for a signed-out visitor, returning to `path` when it is a safe
 * same-origin path (safeReturnTo). Anything else, and sign-in itself, gives plain /login.
 */
export function loginUrl(path: string | null | undefined): string {
  const returnTo = safeReturnTo(path, "");
  if (!returnTo || returnTo === "/login" || returnTo.startsWith("/login?")) return "/login";
  return `/login?returnTo=${encodeURIComponent(returnTo)}`;
}
