import { NextResponse, type NextRequest } from "next/server";
import { lowercasePagePath, REQUEST_URL_HEADER } from "@/lib/page-paths";

/**
 * Runs before page requests, after the redirects in next.config.ts (including the
 * legacy-host redirect):
 * - Public addresses are case-insensitive. A GET or HEAD for a page path with uppercase
 *   letters moves permanently to its lowercase form, keeping the query string. Manage links,
 *   APIs and static files keep their case (lowercasePagePath).
 * - The path and query are passed to the root layout, which sets <html lang> from them.
 */
export function proxy(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  if (request.method === "GET" || request.method === "HEAD") {
    const lower = lowercasePagePath(pathname);
    if (lower) {
      const url = request.nextUrl.clone();
      url.pathname = lower;
      return NextResponse.redirect(url, 308);
    }
  }
  const headers = new Headers(request.headers);
  headers.set(REQUEST_URL_HEADER, pathname + search);
  return NextResponse.next({ request: { headers } });
}

export const config = {
  // API routes, build assets and well-known documents never render a page.
  matcher: ["/((?!api/|_next/|\\.well-known/).*)"],
};
