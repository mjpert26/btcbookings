"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { endImpersonation, startImpersonation } from "@/server/auth/impersonation";
import { START_REFUSAL_MESSAGE } from "@/lib/impersonation";
import type { ActionState } from "@/lib/form-state";
import { fail, str } from "@/server/ui/form";

const startSchema = z.object({ userId: z.string().uuid() });

/**
 * Admin > Users "Sign in as": starts a 60-minute impersonation of an active agent or manager
 * and opens their dashboard. startImpersonation() checks the admin role on the request's own
 * session (requireAdmin() cannot: it sees the effective user) and audits the start.
 */
export async function startImpersonationAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  const parsed = startSchema.safeParse({ userId: str(fd, "userId") });
  if (!parsed.success) return fail("Invalid request.");
  const res = await startImpersonation(user, parsed.data.userId);
  if (!res.ok) return fail(START_REFUSAL_MESSAGE[res.reason]);
  revalidatePath("/", "layout");
  redirect("/dashboard");
}

/** The banner's "Return to admin": ends the impersonation (audited) and opens Admin > Users. */
export async function returnToAdminAction(): Promise<void> {
  await endImpersonation("returned");
  revalidatePath("/", "layout");
  redirect("/admin/users");
}
