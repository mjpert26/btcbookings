import "server-only";
import type { Db, Tx } from "@/server/db/client";

/** What revoking a user's access ended. */
export type RevokedAccess = { sessions: number; apiKeys: number; oauthTokens: number };

/**
 * Deletes the user's web sessions and unused OAuth authorization codes, and revokes their
 * unexpired API keys and OAuth access and refresh tokens. Call inside withUser() as an admin,
 * in the same transaction as the change that requires it (app.admin_revoke_user_access).
 */
export async function revokeUserAccessAsAdmin(tx: Tx, userId: string): Promise<RevokedAccess> {
  const [row] = await tx<{ r: RevokedAccess }[]>`select app.admin_revoke_user_access(${userId}::uuid) as r`;
  return row.r;
}

/**
 * The same for work that runs with the service connection, such as a background token
 * refresh that learns the account is gone (app.revoke_user_access).
 */
export async function revokeUserAccessAsService(db: Db, userId: string): Promise<RevokedAccess> {
  const [row] = await db<{ r: RevokedAccess }[]>`select app.revoke_user_access(${userId}::uuid) as r`;
  return row.r;
}
