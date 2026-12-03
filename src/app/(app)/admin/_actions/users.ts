"use server";

// Owned by the internal UI. No back-end module replaces this.

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { withAuditContext, writeAudit } from "@/server/audit";
import { decideLinkRequest, linkDecisionSchema } from "@/server/auth/link-requests";
import { ForbiddenError, setUserActive, type SetUserActiveResult } from "@/server/auth/admin";
import type { ActionState } from "@/lib/form-state";
import { fail, ok, requestIpHash, str } from "@/server/ui/form";
import { ROLES, type Role } from "@/lib/permissions";

const schema = z.object({ userId: z.string().uuid(), role: z.enum(ROLES) });

/** A role with its article, as the messages say it ("an agent", "a manager", "an admin"). */
const ROLE_WITH_ARTICLE: Record<Role, string> = { user: "an agent", manager: "a manager", admin: "an admin" };

/**
 * Promotes or demotes a user. Demoting the last active admin is refused, which also stops
 * an admin from demoting themselves when nobody else holds the role. Demoting also removes
 * the user's admin seed so the next sign-in does not promote them again.
 */
export async function setRoleAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const parsed = schema.safeParse({ userId: str(fd, "userId"), role: str(fd, "role") });
  if (!parsed.success) return fail("Invalid request.");
  const { userId, role } = parsed.data;
  const ipHash = await requestIpHash();

  const res = await withSessionUser(user, async (tx) => {
    // Lock admin rows so two concurrent demotions cannot remove the last admin. In id order,
    // like every lock of several users rows (see src/server/auth/impersonation.ts).
    const admins = await tx<{ id: string }[]>`select id from app.users where role = 'admin' and is_active order by id for update`;
    const [target] = await tx<{ id: string; email: string; role: string; name: string }[]>`select id, email, role, name from app.users where id = ${userId}`;
    if (!target) return { error: "User not found." };
    if (target.role === role) return { message: `${target.name} is already ${ROLE_WITH_ARTICLE[role]}.` };
    if (target.role === "admin" && role !== "admin" && admins.filter((a) => a.id !== userId).length === 0) {
      return { error: userId === user.id ? "You are the last admin. Promote someone else before demoting yourself." : "At least one admin must remain." };
    }
    await tx`update app.users set role = ${role} where id = ${userId}`;
    if (target.role === "admin" && role !== "admin") await tx`delete from app.admin_seeds where email = ${target.email}`;
    await writeAudit(tx, {
      actorUserId: user.id,
      action: role === "admin" ? "user.promote_admin" : target.role === "admin" ? "user.demote_admin" : "user.role_change",
      entityType: "user",
      entityId: userId,
      before: { role: target.role },
      after: { role },
      ipHash,
    });
    return { message: `${target.name} is now ${ROLE_WITH_ARTICLE[role]}.` };
  });
  if ("error" in res) return fail(res.error ?? "Could not change the role.");
  revalidatePath("/admin/users");
  return ok(res.message);
}

const activeSchema = z.object({ userId: z.string().uuid(), active: z.enum(["true", "false"]) });

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * Deactivates or reactivates a user. Deactivation signs them out everywhere and revokes their
 * API keys and connected apps in the same audited transaction (setUserActive). The message
 * reports the upcoming bookings they still host, which deactivation does not move.
 */
export async function setUserActiveAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const parsed = activeSchema.safeParse({ userId: str(fd, "userId"), active: str(fd, "active") });
  if (!parsed.success) return fail("Invalid request.");
  const active = parsed.data.active === "true";
  const ipHash = await requestIpHash();
  let res: SetUserActiveResult;
  try {
    res = await withAuditContext({ ipHash }, () => setUserActive(user, parsed.data.userId, active));
  } catch (err) {
    if (err instanceof ForbiddenError) return fail(err.message);
    throw err;
  }
  revalidatePath("/admin/users");
  if (!res.changed) return ok(`${res.name} is already ${active ? "active" : "inactive"}.`);
  if (active) return ok(`${res.name} is active again. They need to sign in again and create new API keys.`);
  const r = res.revoked ?? { sessions: 0, apiKeys: 0, oauthTokens: 0 };
  const parts = [
    `${res.name} is deactivated.`,
    `Ended ${plural(r.sessions, "session", "sessions")} and revoked ${plural(r.apiKeys, "API key", "API keys")} and ${plural(r.oauthTokens, "app token", "app tokens")}.`,
  ];
  if (res.upcomingBookings) {
    parts.push(`They still host ${plural(res.upcomingBookings, "upcoming booking", "upcoming bookings")}; reassign or cancel them.`);
  }
  return ok(parts.join(" "));
}

/**
 * Approves or rejects a held sign-in that matched an imported Calendly account by display
 * name only. Audited by decideLinkRequest() in the same transaction.
 */
export async function decideLinkRequestAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireAdmin();
  const parsed = linkDecisionSchema.safeParse({ requestId: str(fd, "requestId"), decision: str(fd, "decision") });
  if (!parsed.success) return fail("Invalid request.");
  const ipHash = await requestIpHash();
  const res = await withAuditContext({ ipHash }, () => withSessionUser(user, (tx) => decideLinkRequest(tx, user.id, parsed.data)));
  if (!res.ok) return fail(res.error);
  revalidatePath("/admin/users");
  return ok(res.message);
}
