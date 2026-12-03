import { NextResponse } from "next/server";
import { destroySession } from "@/server/auth/session";
import { currentImpersonation, endImpersonation } from "@/server/auth/impersonation";
import { env } from "@/server/env";

export const dynamic = "force-dynamic";

/**
 * Signs out. While an admin is signed in as someone else, "Sign out" means "stop being this
 * user": the impersonation ends (signed_out) and the admin, still signed in, returns to
 * Admin > Users.
 */
export async function POST() {
  if (await currentImpersonation()) {
    await endImpersonation("signed_out");
    return NextResponse.redirect(`${env().APP_BASE_URL}/admin/users`, { status: 303 });
  }
  await destroySession();
  return NextResponse.redirect(`${env().APP_BASE_URL}/login?signedOut=1`, { status: 303 });
}
