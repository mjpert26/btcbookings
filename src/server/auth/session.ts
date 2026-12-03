import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { service, serviceTx, type Db } from "@/server/db/client";
import { randomToken, sha256Hex } from "@/server/crypto/random";
import { hashIp } from "@/server/http/ip";
import { can, type Capability, type Role } from "@/lib/permissions";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { loginUrl, REQUEST_PATH_HEADER } from "@/server/auth/request-path";
import { authCookieDeletion, authCookieOptions, impersonationCookieName, sessionCookieName } from "@/server/auth/cookies";
import { closeExpiredImpersonations, currentImpersonation, lockUserRows } from "@/server/auth/impersonation";

export const SESSION_TTL_DAYS = 14;

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  slug: string;
  role: Role;
  timezone: string;
  languages: string[];
  photoUrl: string | null;
  calendarStatus: "healthy" | "broken" | "disconnected" | null;
  /**
   * The admin who is signed in as this user ("Sign in as") and when that ends. Null otherwise,
   * and always null for API and MCP token users.
   */
  impersonator: { id: string; name: string; expiresAt: Date } | null;
};

type UserRow = Omit<SessionUser, "photoUrl" | "calendarStatus" | "impersonator"> & {
  photo_url: string | null;
  calendar_status: SessionUser["calendarStatus"];
};

function toSessionUser(row: UserRow): SessionUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    slug: row.slug,
    role: row.role,
    timezone: row.timezone,
    languages: row.languages,
    photoUrl: row.photo_url,
    calendarStatus: row.calendar_status,
    impersonator: null,
  };
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomToken(32);
  const h = await headers();
  await db`
    insert into app.sessions (id, user_id, expires_at, user_agent, ip_hash)
    values (${sha256Hex(token)}, ${userId}, now() + make_interval(days => ${SESSION_TTL_DAYS}),
            ${(h.get("user-agent") ?? "").slice(0, 300)}, ${hashIp(h)})
  `;
  const jar = await cookies();
  jar.set(sessionCookieName(), token, authCookieOptions(SESSION_TTL_DAYS * 86400));
  return token;
}

/**
 * Signs the browser out: records the end of the session's expired impersonations, deletes the
 * session row (its impersonation rows cascade) and deletes both cookies.
 */
export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (token && token.length <= 100) {
    const id = sha256Hex(token);
    await serviceTx(async (tx) => {
      // Same lock order as startImpersonation(): the user's row, the session row, then its
      // impersonations. Deactivating the user locks that row first and then deletes the
      // session; this way one of the two waits for the other instead of deadlocking.
      const [owner] = await tx<{ user_id: string }[]>`select user_id from app.sessions where id = ${id}`;
      if (!owner) return;
      await lockUserRows(tx, [owner.user_id]);
      const [locked] = await tx`select 1 from app.sessions where id = ${id} for update`;
      if (!locked) return;
      await closeExpiredImpersonations(tx, { adminSessionId: id });
      await tx`delete from app.sessions where id = ${id}`;
    });
  }
  jar.delete(authCookieDeletion(sessionCookieName()));
  jar.delete(authCookieDeletion(impersonationCookieName()));
}

/**
 * Returns the signed-in user, or null. Sessions slide: last_seen_at updates at most every 5
 * minutes. While an admin is signed in as someone else (currentImpersonation()), returns that
 * user with `impersonator` set, so pages and actions see and change what that user can.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (!token || token.length > 100) return null;
  const sql = service();
  const rows = await sql<(UserRow & { last_seen_at: Date })[]>`
    select u.id, u.email, u.name, u.slug, u.role, u.timezone, u.languages, u.photo_url,
           cc.status as calendar_status, s.last_seen_at
    from app.sessions s
    join app.users u on u.id = s.user_id and u.is_active
    left join app.calendar_connections cc on cc.user_id = u.id
    where s.id = ${sha256Hex(token)} and s.expires_at > now()
  `;
  const row = rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > 5 * 60_000) {
    await sql`update app.sessions set last_seen_at = now() where id = ${sha256Hex(token)}`;
  }
  const own = toSessionUser(row);
  const active = await currentImpersonation();
  if (!active || active.adminUserId !== own.id) return own;
  const target = await loadActiveUser(sql, active.targetUserId);
  if (!target) return own;
  return { ...target, impersonator: { id: own.id, name: own.name, expiresAt: active.expiresAt } };
}

/**
 * Returns the signed-in user, or redirects to sign-in. The sign-in link returns to the page
 * being requested (recorded by src/proxy.ts, checked by safeReturnTo), so deep links such as
 * reminder links to a booking survive sign-in.
 */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect(loginUrl((await headers()).get(REQUEST_PATH_HEADER)));
  return user;
}

/** Loads an active user by id in the SessionUser shape (used for API and MCP tokens). */
export async function loadActiveUser(db: Db, userId: string): Promise<SessionUser | null> {
  const [row] = await db<UserRow[]>`
    select u.id, u.email, u.name, u.slug, u.role, u.timezone, u.languages, u.photo_url, cc.status as calendar_status
    from app.users u
    left join app.calendar_connections cc on cc.user_id = u.id
    where u.id = ${userId} and u.is_active
  `;
  return row ? toSessionUser(row) : null;
}

/** Thrown by assertNotImpersonating(). The message is the hint the UI shows. */
export class ImpersonationBlockedError extends Error {
  constructor() {
    super(IMPERSONATION_BLOCKED);
    this.name = "ImpersonationBlockedError";
  }
}

/**
 * Refuses an action that is blocked while an admin is signed in as someone else: Outlook,
 * sign-in, API keys, connected apps and OAuth consent.
 */
export function assertNotImpersonating(user: Pick<SessionUser, "impersonator">): void {
  if (user.impersonator) throw new ImpersonationBlockedError();
}

/**
 * requireUser() for actions that are blocked while an admin is signed in as someone else. Such
 * a request is sent to /dashboard?error=impersonation_blocked.
 */
export async function requireRealUser(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.impersonator) redirect("/dashboard?error=impersonation_blocked");
  return user;
}

/** Requires a signed-in user whose role grants the capability. Signed-out visitors return here after sign-in. */
export async function requireCapability(capability: Capability): Promise<SessionUser> {
  const user = await requireUser();
  if (!can(user.role, capability)) redirect("/dashboard?error=forbidden");
  return user;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.role !== "admin") redirect("/dashboard?error=forbidden");
  return user;
}
