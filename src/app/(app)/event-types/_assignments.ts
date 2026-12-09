"use server";

import { revalidatePath } from "next/cache";
import { requireUser } from "@/server/auth/session";
import type { ActionState } from "@/lib/form-state";
import { can } from "@/lib/permissions";
import { PAGES_ADMIN_ONLY } from "@/lib/event-types";
import { fail, isUuid, ok, str } from "@/server/ui/form";
import { AssignmentError, assignPerson, setAssignmentActive, unassignPerson } from "@/server/event-types/assignments";

/**
 * People of a shared meeting type (Booking pages > meeting type > People). Admins only; while an
 * admin is signed in as someone else, that person's role applies. Each change is audited by
 * src/server/event-types/assignments.ts in the same transaction.
 */

async function run(eventTypeId: string, fn: (user: Awaited<ReturnType<typeof requireUser>>) => Promise<string>): Promise<ActionState> {
  const user = await requireUser();
  if (!can(user.role, "pages.manage_all")) return fail(PAGES_ADMIN_ONLY);
  if (!isUuid(eventTypeId)) return fail("Meeting type not found.");
  try {
    const message = await fn(user);
    revalidatePath(`/event-types/${eventTypeId}`);
    revalidatePath("/event-types");
    return ok(message);
  } catch (err) {
    if (err instanceof AssignmentError) return fail(err.message, err.code === "inactive_user" || err.code === "slug_taken" ? { userId: err.message } : undefined);
    throw err;
  }
}

export async function assignPersonAction(eventTypeId: string, _prev: ActionState, fd: FormData): Promise<ActionState> {
  const userId = str(fd, "userId");
  if (!isUuid(userId)) return fail("Choose a person.", { userId: "Choose a person." });
  return run(eventTypeId, async (user) => `${(await assignPerson(user, eventTypeId, userId)).name} can now be booked for this meeting type.`);
}

export async function setAssignmentAction(eventTypeId: string, userId: string, on: boolean): Promise<ActionState> {
  if (!isUuid(userId)) return fail("Person not found.");
  return run(eventTypeId, async (user) => {
    const r = await setAssignmentActive(user, eventTypeId, userId, on);
    return on ? `${r.name} is on for this meeting type.` : `${r.name} is off for this meeting type. Their link shows the not found page.`;
  });
}

export async function unassignPersonAction(eventTypeId: string, userId: string): Promise<ActionState> {
  if (!isUuid(userId)) return fail("Person not found.");
  return run(eventTypeId, async (user) => `${(await unassignPerson(user, eventTypeId, userId)).name} was removed from this meeting type.`);
}
