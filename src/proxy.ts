import { NextResponse, type NextRequest } from "next/server";
import { lowercasePagePath } from "@/lib/page-paths";

/**
 * Runs before page requests, after the redirects in next.config.ts (including the
 * legacy-host redirect). Public addresses are case-insensitive: a GET or HEAD for a page path
 * with uppercase letters moves permanently to its lowercase form, keeping the query string.
 * Manage links, APIs and static files keep their case (lowercasePagePath).
 */
export function proxy(request: NextRequest) {
  if (request.method !== "GET" && request.method !== "HEAD") return NextResponse.next();
  const lower = lowercasePagePath(request.nextUrl.pathname);
  if (!lower) return NextResponse.next();
  const url = request.nextUrl.clone();
  url.pathname = lower;
  return NextResponse.redirect(url, 308);
}

export const config = {
  // API routes, build assets and well-known documents never render a page.
  matcher: ["/((?!api/|_next/|\\.well-known/).*)"],
};
