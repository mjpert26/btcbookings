import "server-only";
import { withUser, type Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { revokeUserAccessAsAdmin, type RevokedAccess } from "@/server/auth/offboarding";

export class ForbiddenError extends Error {}

export type SetUserActiveResult = {
  name: string;
  /** False when the user already had the requested state. */
  changed: boolean;
  /** Sessions and tokens a deactivation ended; null otherwise. */
  revoked: RevokedAccess | null;
  /** Upcoming bookings the user still hosts. Deactivating does not move or cancel them. */
  upcomingBookings: number;
};

/**
 * Upcoming confirmed or flagged bookings each user hosts, keyed by user id. Users without any
 * are left out. Runs under RLS, so call it as an admin or manager to count everyone's.
 */
export async function upcomingHostedBookings(tx: Tx, userIds: string[]): Promise<Map<string, number>> {
  if (!userIds.length) return new Map();
  const rows = await tx<{ user_id: string; n: number }[]>`
    select bh.user_id, count(distinct b.id)::int as n
    from app.booking_hosts bh
    join app.bookings b on b.id = bh.booking_id
    where bh.user_id = any(${userIds}::uuid[]) and bh.active
      and b.status in ('confirmed', 'flagged') and b.start_at >= now()
    group by bh.user_id
  `;
  return new Map(rows.map((r) => [r.user_id, r.n]));
}

/**
 * Deactivates or reactivates a user. Admin only; audited in the same transaction.
 *
 * Deactivation ends the user's web sessions and revokes their API keys and OAuth access and
 * refresh tokens in that transaction. An inactive user cannot sign in, round-robin skips
 * them and their personal pages stop taking bookings. Bookings they already host stay as
 * they are; the result reports how many are upcoming so an admin can reassign them.
 * Reactivation does not restore revoked keys or tokens. It also revokes whatever exists at
 * that point: nothing can be issued to an inactive user, so anything left was created by a
 * request already in flight when the user was deactivated (an API key or a sign-in), and it
 * must not start working again.
 */
export async function setUserActive(actor: { id: string }, userId: string, active: boolean): Promise<SetUserActiveResult> {
  return withUser(actor.id, async (tx) => {
    const [me] = await tx<{ ok: boolean }[]>`select app.is_admin() as ok`;
    if (!me?.ok) throw new ForbiddenError("Only admins can deactivate users.");
    if (userId === actor.id && !active) throw new ForbiddenError("You cannot deactivate yourself.");
    // Lock the active admins so that two admins deactivating each other cannot both succeed.
    // In id order, like every lock of several users rows (see src/server/auth/impersonation.ts).
    const admins = await tx<{ id: string }[]>`select id from app.users where role = 'admin' and is_active order by id for update`;
    if (!admins.some((a) => a.id === actor.id)) throw new ForbiddenError("Only admins can deactivate users.");
    // FOR NO KEY UPDATE, the lock the UPDATE below takes anyway: it serializes changes to this
    // user (other deactivations, sign-in) but not FOR KEY SHARE, which the maintenance cron,
    // Sign in as and foreign keys take on users rows in their own order. FOR UPDATE here could
    // deadlock with them (see "Lock order" in src/server/auth/impersonation.ts).
    const [before] = await tx<{ is_active: boolean; name: string }[]>`
      select is_active, name from app.users where id = ${userId} for no key update
    `;
    if (!before) throw new ForbiddenError("User not found.");

    let revoked: RevokedAccess | null = null;
    const changed = before.is_active !== active;
    if (changed) {
      await tx`update app.users set is_active = ${active} where id = ${userId}`;
      const ended = await revokeUserAccessAsAdmin(tx, userId);
      if (!active) revoked = ended;
      const counted = !active || ended.sessions + ended.apiKeys + ended.oauthTokens > 0;
      await writeAudit(tx, {
        actorUserId: actor.id,
        action: active ? "user.reactivate" : "user.deactivate",
        entityType: "user",
        entityId: userId,
        before: { isActive: before.is_active },
        after: counted
          ? { isActive: active, sessionsEnded: ended.sessions, apiKeysRevoked: ended.apiKeys, oauthTokensRevoked: ended.oauthTokens }
          : { isActive: active },
      });
    }
    const upcomingBookings = (await upcomingHostedBookings(tx, [userId])).get(userId) ?? 0;
    return { name: before.name, changed, revoked, upcomingBookings };
  });
}
