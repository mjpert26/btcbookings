import "server-only";
import { redirect } from "next/navigation";
import { requireUser, type SessionUser } from "@/server/auth/session";
import { can } from "@/lib/permissions";

/** The value of the list's `notice` parameter that explains why an editor page was refused. */
export const ADMINS_ONLY_NOTICE = "admins_only";

/**
 * requireUser() for the editor pages (new, edit, variants). Only admins manage booking pages;
 * anyone else, including an admin signed in as an agent, is sent back to the list, which says
 * why.
 */
export async function requirePageAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (!can(user.role, "pages.manage_all")) redirect(`/event-types?notice=${ADMINS_ONLY_NOTICE}`);
  return user;
}
