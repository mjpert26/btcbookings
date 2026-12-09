import "server-only";
import { z } from "zod";
import { actorId, withUser, type Db, type DbActor } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { normalizeSalesforceId } from "@/lib/salesforce-id";

/**
 * Admin-set Salesforce User overrides (spec 3.2, A20): app.salesforce_user_links holds one
 * Salesforce User Id per BTC user whose email differs between the two systems. The owner sync
 * sends it as sfUserId (src/server/salesforce/owner-sync.ts): n8n then checks that Id instead of
 * resolving the new owner by email, and adds it to the acceptable current owners.
 *
 * The table is admin-only for every command (row-level security). The audit entry
 * user.salesforce_link records whether a link exists, never the Id: managers can read the audit
 * log, and Salesforce Ids are shown to admins only.
 */

export type SalesforceUserLinkErrorCode = "forbidden" | "not_found" | "invalid";

export class SalesforceUserLinkError extends Error {
  constructor(
    readonly code: SalesforceUserLinkErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SalesforceUserLinkError";
  }
}

export const SALESFORCE_USER_ID_MESSAGE = "Use a Salesforce User Id that starts with 005 (15 or 18 characters).";

export type SalesforceUserLink = { userId: string; sfUserId: string; setBy: string | null; setAt: Date };

/** The links of the given users. Read in an admin's transaction; anyone else reads none. */
export async function salesforceUserLinks(db: Db, userIds: readonly string[]): Promise<Map<string, SalesforceUserLink>> {
  if (!userIds.length) return new Map();
  const rows = await db<SalesforceUserLink[]>`
    select user_id as "userId", sf_user_id as "sfUserId", set_by as "setBy", set_at as "setAt"
    from app.salesforce_user_links where user_id = any(${[...userIds]}::uuid[])
  `;
  return new Map(rows.map((r) => [r.userId, r]));
}

export type SetSalesforceUserLinkResult = { changed: boolean; sfUserId: string | null; name: string };

/**
 * Sets (a 005 Id, 15 or 18 characters, stored as 18) or clears (null or empty) the override of
 * one user, for an admin, with the audit entry in the same transaction. Saving the stored value
 * again changes nothing and writes no entry.
 */
export async function setSalesforceUserLink(actor: DbActor, userId: string, raw: string | null): Promise<SetSalesforceUserLinkResult> {
  if (!z.uuid().safeParse(userId).success) throw new SalesforceUserLinkError("not_found", "User not found.");
  const text = raw?.trim() ?? "";
  const sfUserId = text ? normalizeSalesforceId(text, "005") : null;
  if (text && !sfUserId) throw new SalesforceUserLinkError("invalid", SALESFORCE_USER_ID_MESSAGE);

  return withUser(actor, async (tx) => {
    const [{ admin }] = await tx<{ admin: boolean }[]>`select app.is_admin() as admin`;
    if (!admin) throw new SalesforceUserLinkError("forbidden", "Only admins can set a Salesforce user.");
    const [user] = await tx<{ name: string }[]>`select name from app.users where id = ${userId}`;
    if (!user) throw new SalesforceUserLinkError("not_found", "User not found.");
    const [before] = await tx<{ sf_user_id: string }[]>`select sf_user_id from app.salesforce_user_links where user_id = ${userId} for update`;
    const previous = before?.sf_user_id ?? null;
    if (previous === sfUserId) return { changed: false, sfUserId, name: user.name };

    if (sfUserId) {
      await tx`
        insert into app.salesforce_user_links (user_id, sf_user_id, set_by, set_at)
        values (${userId}, ${sfUserId}, ${actorId(actor)}, now())
        on conflict (user_id) do update set sf_user_id = excluded.sf_user_id, set_by = excluded.set_by, set_at = excluded.set_at
      `;
    } else {
      await tx`delete from app.salesforce_user_links where user_id = ${userId}`;
    }
    await writeAudit(tx, {
      actorUserId: actorId(actor),
      action: "user.salesforce_link",
      entityType: "user",
      entityId: userId,
      before: { linked: previous !== null },
      after: { linked: sfUserId !== null, ...(previous && sfUserId ? { replaced: true } : {}) },
    });
    return { changed: true, sfUserId, name: user.name };
  });
}
