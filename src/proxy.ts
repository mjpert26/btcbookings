import { NextResponse, type NextRequest } from "next/server";
import { REQUEST_PATH_HEADER, requestPath } from "@/server/auth/request-path";

/**
 * Records the requested path and query in a request header for requireUser(), so a signed-out
 * visitor returns to the same internal page after sign-in. A value sent by the client is
 * replaced. It does no authentication: every page and server action checks the session itself.
 */
export function proxy(request: NextRequest) {
  const headers = new Headers(request.headers);
  headers.set(REQUEST_PATH_HEADER, requestPath(request.nextUrl));
  return NextResponse.next({ request: { headers } });
}

// Internal pages only. Public booking pages, APIs, webhooks and static files are untouched.
export const config = {
  matcher: [
    "/dashboard/:path*",
    "/bookings/:path*",
    "/event-types/:path*",
    "/availability/:path*",
    "/teams/:path*",
    "/settings/:path*",
    "/admin/:path*",
  ],
};
