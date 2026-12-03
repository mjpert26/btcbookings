import "server-only";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { service, serviceTx, type Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { randomToken, sha256Hex } from "@/server/crypto/random";
import { hashIp } from "@/server/http/ip";
import { authCookieDeletion, authCookieOptions, impersonationCookieName, sessionCookieName } from "@/server/auth/cookies";
import { IMPERSONATION_MINUTES, impersonationRefusal, type StartRefusal } from "@/lib/impersonation";
import type { Role } from "@/lib/permissions";

/**
 * Admin "Sign in as". A row in app.impersonations, bound to the admin's own session, makes
 * getSessionUser() return the target user for up to 60 minutes. The admin's session cookie and
 * session row are never changed. The impersonation cookie holds a random token whose SHA-256
 * hex is the row id. Every write uses the service connection; start and end are audited as the
 * admin. The user is not notified (spec D3).
 *
 * Lock order. Deactivating an admin (setUserActive(), updateUser()) locks the active admins'
 * app.users rows FOR UPDATE and then deletes the admin's sessions, whose impersonation rows
 * cascade. Inserting an impersonation row or an audit entry for the admin locks the admin's
 * users row FOR KEY SHARE through the foreign keys. Every transaction here that writes those
 * therefore locks the admin's users row first (lockUserRows()), then the session row, then the
 * impersonation rows, so it cannot deadlock with a deactivation: whichever comes second waits.
 * destroySession() follows the same order. A transaction that locks several users rows locks
 * them in one statement in id order, so two of them cannot cross either: the maintenance cron
 * here, and the active admins in setUserActive(), updateUser() and setRoleAction(). Those three
 * then lock the user they change only FOR NO KEY UPDATE (an explicit lock or their UPDATE),
 * which does not conflict with FOR KEY SHARE, so a cron run, a Sign in as or a foreign key
 * check that holds that user's row never waits for them while they wait for it.
 */

export type StartResult = { ok: true; targetUserId: string; expiresAt: Date } | { ok: false; reason: StartRefusal };

export type ActiveImpersonation = { id: string; adminUserId: string; adminName: string; targetUserId: string; expiresAt: Date };

type EndReason = "returned" | "signed_out" | "expired" | "replaced";

type EndedRow = { admin_user_id: string; target_user_id: string; duration_seconds: number };

/** A raw token from a cookie, or null when it is missing or implausibly long. */
function readToken(value: string | undefined): string | null {
  return value && value.length <= 100 ? value : null;
}

/**
 * Locks these app.users rows FOR KEY SHARE, in id order: the first lock of every transaction
 * that writes impersonation rows, their audit entries or deletes a session (see "Lock order"
 * above). It does not block other key-share locks or updates of non-key columns, only a
 * deactivation's FOR UPDATE, which then waits for this transaction (or this one for it).
 */
export async function lockUserRows(tx: Tx, userIds: string[]): Promise<void> {
  if (!userIds.length) return;
  await tx`select 1 from app.users where id = any(${userIds}::uuid[]) order by id for key share`;
}

async function auditEnd(tx: Tx, row: EndedRow, reason: EndReason): Promise<void> {
  await writeAudit(tx, {
    actorUserId: row.admin_user_id,
    action: "user.impersonate_end",
    entityType: "user",
    entityId: row.target_user_id,
    after: { reason, durationSeconds: row.duration_seconds },
    via: "web",
  });
}

/**
 * Starts signing `admin` in as `targetUserId` for 60 minutes. The request must carry the
 * admin's own valid session; the target must be an active agent or manager other than the
 * admin. In one transaction it locks the admin's users row (lock order, above) and then the
 * admin's session row, so that starts in one session run one at a time (two quick clicks or
 * two tabs), closes expired rows of the session, ends any
 * other open row of the session ('replaced'), inserts the new row and writes
 * user.impersonate_start. A unique index allows one open row per session. Then it sets the
 * impersonation cookie. Call only from a server action or route handler.
 */
export async function startImpersonation(admin: { id: string; role: Role; impersonator: unknown }, targetUserId: string): Promise<StartResult> {
  const sql = service();
  const [found] = z.string().uuid().safeParse(targetUserId).success
    ? await sql<{ id: string; role: Role; is_active: boolean }[]>`select id, role, is_active from app.users where id = ${targetUserId}`
    : [];
  const target = found ? { id: found.id, role: found.role, isActive: found.is_active } : null;
  const refusal = impersonationRefusal(admin, target);
  if (refusal || !target) return { ok: false, reason: refusal ?? "target_not_found" };

  // The role is checked again on the request's own session: the admin must still be an active
  // admin signed in with a valid session, which the new row is bound to.
  const jar = await cookies();
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  const sessionId = sessionToken ? sha256Hex(sessionToken) : null;
  const [session] = sessionId
    ? await sql`
        select 1 from app.sessions s join app.users u on u.id = s.user_id
        where s.id = ${sessionId} and s.user_id = ${admin.id} and s.expires_at > now() and u.is_active and u.role = 'admin'
      `
    : [];
  if (!session || !sessionId) return { ok: false, reason: "not_admin" };

  const h = await headers();
  const ipHash = hashIp(h);
  const userAgent = (h.get("user-agent") ?? "").slice(0, 300);
  const token = randomToken(32);
  const expiresAt = await serviceTx(async (tx) => {
    // The admin's users row first: a deactivation that got there first has finished (and
    // deleted the session) by the time this returns; one that comes later waits for this.
    await lockUserRows(tx, [admin.id]);
    // Serializes starts in this session; destroySession() takes the same locks in this order.
    const [locked] = await tx`select 1 from app.sessions where id = ${sessionId} for update`;
    if (!locked) return null;
    await closeExpiredImpersonations(tx, { adminSessionId: sessionId });
    const replaced = await tx<EndedRow[]>`
      update app.impersonations set ended_at = now(), end_reason = 'replaced'
      where admin_session_id = ${sessionId} and ended_at is null
      returning admin_user_id, target_user_id,
                extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
    `;
    for (const r of replaced) await auditEnd(tx, r, "replaced");
    const [row] = await tx<{ expires_at: Date }[]>`
      insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, expires_at, ip_hash, user_agent)
      values (${sha256Hex(token)}, ${admin.id}, ${sessionId}, ${target.id},
              now() + make_interval(mins => ${IMPERSONATION_MINUTES}), ${ipHash}, ${userAgent})
      returning expires_at
    `;
    await writeAudit(tx, {
      actorUserId: admin.id,
      action: "user.impersonate_start",
      entityType: "user",
      entityId: target.id,
      after: { targetRole: target.role, expiresAt: row.expires_at.toISOString() },
      ipHash,
      via: "web",
    });
    return row.expires_at;
  });
  if (!expiresAt) return { ok: false, reason: "not_admin" };

  jar.set(impersonationCookieName(), token, authCookieOptions(IMPERSONATION_MINUTES * 60));
  return { ok: true, targetUserId: target.id, expiresAt };
}

/**
 * The impersonation this request is signed in with, or null. A row counts only while it is
 * open and unexpired, its session is this request's own valid session, the admin is still an
 * active admin and the target still an active agent or manager. An expired row is ended once
 * ('expired', with a user.impersonate_end entry); any other invalid row is ended as 'invalid'
 * without an entry. Never sets cookies, because it runs in server components: a stale cookie is
 * ignored until endImpersonation() or the next start replaces it.
 */
export async function currentImpersonation(): Promise<ActiveImpersonation | null> {
  const jar = await cookies();
  const token = readToken(jar.get(impersonationCookieName())?.value);
  if (!token) return null;
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  const sql = service();
  const [row] = await sql<
    {
      id: string;
      admin_user_id: string;
      admin_name: string;
      admin_session_id: string;
      target_user_id: string;
      expires_at: Date;
      expired: boolean;
      admin_ok: boolean;
      target_ok: boolean;
      session_ok: boolean;
    }[]
  >`
    select i.id, i.admin_user_id, a.name as admin_name, i.admin_session_id, i.target_user_id, i.expires_at,
           i.expires_at <= now() as expired,
           (a.is_active and a.role = 'admin') as admin_ok,
           (t.is_active and t.role in ('user', 'manager')) as target_ok,
           exists (
             select 1 from app.sessions s
             where s.id = i.admin_session_id and s.user_id = i.admin_user_id and s.expires_at > now()
           ) as session_ok
    from app.impersonations i
    join app.users a on a.id = i.admin_user_id
    join app.users t on t.id = i.target_user_id
    where i.id = ${sha256Hex(token)} and i.ended_at is null
  `;
  if (!row) return null;
  if (row.expired) {
    await endById(row.id, "expired");
    return null;
  }
  const sameSession = sessionToken !== null && sha256Hex(sessionToken) === row.admin_session_id;
  if (!sameSession || !row.session_ok || !row.admin_ok || !row.target_ok) {
    await sql`update app.impersonations set ended_at = now(), end_reason = 'invalid' where id = ${row.id} and ended_at is null`;
    return null;
  }
  return { id: row.id, adminUserId: row.admin_user_id, adminName: row.admin_name, targetUserId: row.target_user_id, expiresAt: row.expires_at };
}

/**
 * Ends the request's impersonation ('returned' from the banner, 'signed_out' from sign-out),
 * writes user.impersonate_end and deletes the cookie. Only the session that started it can end
 * it. Idempotent: returns false when nothing was open. Call only from a server action or route
 * handler.
 */
export async function endImpersonation(reason: "returned" | "signed_out"): Promise<boolean> {
  const jar = await cookies();
  const token = readToken(jar.get(impersonationCookieName())?.value);
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  jar.delete(authCookieDeletion(impersonationCookieName()));
  if (!token || !sessionToken) return false;
  return endById(sha256Hex(token), reason, sha256Hex(sessionToken));
}

/**
 * Ends every open impersonation past its expiry ('expired', one user.impersonate_end each).
 * The cookie expires with the row, so a browser usually drops it before any request sees the
 * expired row; this closes those rows. Called by the daily maintenance cron, by sign-out and
 * before a new start. `adminSessionId` limits it to one session.
 */
export async function closeExpiredImpersonations(tx: Tx, opts: { adminSessionId?: string } = {}): Promise<number> {
  const ofSession = () => (opts.adminSessionId ? tx`and admin_session_id = ${opts.adminSessionId}` : tx``);
  // Lock order (above): the admins' users rows before the impersonation rows. Callers that
  // pass a session already hold its admin's row; taking it again is harmless.
  const admins = await tx<{ admin_user_id: string }[]>`
    select distinct admin_user_id from app.impersonations
    where ended_at is null and expires_at <= now() ${ofSession()}
  `;
  if (!admins.length) return 0;
  const adminIds = admins.map((a) => a.admin_user_id);
  await lockUserRows(tx, adminIds);
  // Only rows of the locked admins; a row that expires meanwhile is closed next time.
  const ended = await tx<EndedRow[]>`
    update app.impersonations set ended_at = now(), end_reason = 'expired'
    where ended_at is null and expires_at <= now() ${ofSession()}
      and admin_user_id = any(${adminIds}::uuid[])
    returning admin_user_id, target_user_id,
              extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
  `;
  for (const r of ended) await auditEnd(tx, r, "expired");
  return ended.length;
}

/** Ends one open row with `reason` and writes user.impersonate_end. False when nothing was open. */
async function endById(id: string, reason: EndReason, adminSessionId?: string): Promise<boolean> {
  return serviceTx(async (tx) => {
    // Lock order (above): the admin's users row before the impersonation row.
    const [open] = await tx<{ admin_user_id: string }[]>`select admin_user_id from app.impersonations where id = ${id} and ended_at is null`;
    if (!open) return false;
    await lockUserRows(tx, [open.admin_user_id]);
    const [row] = await tx<EndedRow[]>`
      update app.impersonations set ended_at = now(), end_reason = ${reason}
      where id = ${id} and ended_at is null
        ${adminSessionId ? tx`and admin_session_id = ${adminSessionId}` : tx``}
      returning admin_user_id, target_user_id,
                extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
    `;
    if (!row) return false;
    await auditEnd(tx, row, reason);
    return true;
  });
}
