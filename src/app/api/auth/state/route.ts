import { NextResponse } from "next/server";
import { getSessionUser } from "@/server/auth/session";
import { signedInAsState } from "@/lib/impersonation";

export const dynamic = "force-dynamic";

/**
 * Who the app shows this browser: `{ state: signedInAsState(user) }` for the request's session
 * user (the person while an admin is signed in as them), or `{ state: null }` without a valid
 * session. SignedInAsWatcher compares it with its tab's own state when the tab is visible or
 * focused again and refreshes when they differ or when this returns null. The state holds the
 * effective user's id and role and, while signed in as someone, when that ends; nothing else
 * is returned. Never cached.
 */
export async function GET() {
  const user = await getSessionUser();
  return NextResponse.json({ state: user ? signedInAsState(user) : null }, { headers: { "Cache-Control": "no-store" } });
}
