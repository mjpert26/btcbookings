import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { ActionState } from "@/lib/form-state";

/**
 * Admin "Sign in as" (docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md) against
 * the test database. The real session, impersonation, action and audit code runs; only the
 * request is stood in: a cookie jar and request headers behind next/headers, and redirect()
 * throws "redirect:<url>".
 */

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  set: [] as { name: string; value: string; options: Record<string, unknown> }[],
  deleted: [] as string[],
  /** Each deletion's argument, as an options object ({ name } for delete(name)). */
  deletedWith: [] as Record<string, unknown>[],
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.values.set(name, value);
      jar.set.push({ name, value, options });
    },
    delete: (arg: string | { name: string }) => {
      const options = typeof arg === "string" ? { name: arg } : arg;
      jar.values.delete(options.name);
      jar.deleted.push(options.name);
      jar.deletedWith.push(options);
    },
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { writeAudit, withAuditContext } = await import("@/server/audit");
const { startImpersonation, currentImpersonation, endImpersonation } = await import("@/server/auth/impersonation");
const { getSessionUser, requireAdmin } = await import("@/server/auth/session");
const { setRoleAction } = await import("@/app/(app)/admin/_actions/users");
const { createSpanishVariantAction } = await import("@/app/(app)/event-types/_actions");
const { cancelBookingAction } = await import("@/app/(app)/bookings/_actions");
const { addTimeOffAction } = await import("@/app/(app)/availability/_actions");
const { setMemberStatusAction } = await import("@/app/(app)/teams/_actions");
const { startImpersonationAction, returnToAdminAction } = await import("@/app/(app)/_actions/impersonation");
const { POST: logoutPOST } = await import("@/app/api/auth/logout/route");
const { GET: maintenanceGET } = await import("@/app/api/cron/maintenance/route");
const { disconnectOutlookAction } = await import("@/app/(app)/dashboard/_actions");
const { GET: loginGET } = await import("@/app/api/auth/login/route");
const { GET: callbackGET } = await import("@/app/api/auth/callback/route");
const { createApiKeyAction, revokeMyTokenAction, disconnectAppAction } = await import("@/app/(app)/settings/_actions");
const { decideAuthorization } = await import("@/app/oauth/authorize/actions");
const { createApiKey } = await import("@/server/oauth/server");
const { createMyApiKey, revokeToken, disconnectApp } = await import("@/server/integrations/admin");
const { loadAuditPage, loadBookingHistory } = await import("@/server/audit-log");
const { listAudit } = await import("@/server/api/services/directory");

/** Development cookie names (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";
const IMPERSONATION = "btc_impersonation";
const IDLE: ActionState = { status: "idle" };

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
  jar.set.length = 0;
  jar.deleted.length = 0;
  jar.deletedWith.length = 0;
});

/** Actor and stamp of every entry with this action, oldest first. */
async function stamps(action: string) {
  return sql<{ actor_user_id: string | null; impersonator_user_id: string | null }[]>`
    select actor_user_id, impersonator_user_id from app.audit_log where action = ${action} order by created_at
  `;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

/** Signs the user in for the session code: a session row and its cookie. Returns the raw token. */
async function signIn(userId: string): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set(SESSION, token);
  return token;
}

/** Signs the admin in and starts signing them in as the target. Returns the admin's session token. */
async function impersonate(adminId: string, targetId: string): Promise<string> {
  const token = await signIn(adminId);
  const res = await startImpersonation((await getSessionUser())!, targetId);
  expect(res.ok).toBe(true);
  return token;
}

/** app.impersonations, oldest first. */
async function rows() {
  return sql<{ admin_user_id: string; target_user_id: string; end_reason: string | null; ended: boolean }[]>`
    select admin_user_id, target_user_id, end_reason, ended_at is not null as ended from app.impersonations order by started_at
  `;
}

/** Entries with this action, oldest first. */
async function auditOf(action: string) {
  return sql<{ actor_user_id: string | null; entity_id: string | null; after: Record<string, unknown> | null; via: string | null; impersonator_user_id: string | null }[]>`
    select actor_user_id, entity_id, after, via, impersonator_user_id from app.audit_log where action = ${action} order by created_at
  `;
}

/** A personal event type owned by the user. */
async function eventTypeFor(ownerId: string): Promise<string> {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name) values (${ownerId}, ${`e-${Math.random().toString(36).slice(2, 8)}`}, 'Intro') returning id
  `;
  return et.id;
}

/** A confirmed booking three days ahead on the event type, hosted by the user. */
async function bookingFor(hostId: string, eventTypeId: string): Promise<string> {
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
    values (${eventTypeId}, 'confirmed', now() + interval '3 days', now() + interval '3 days 30 minutes',
            'Ivy Invitee', 'ivy@example.com', 'UTC', 'teams', ${`h-${Math.random()}`})
    returning id
  `;
  await sql`insert into app.booking_hosts (booking_id, user_id, blocked_range)
            values (${b.id}, ${hostId}, tstzrange(now() + interval '3 days', now() + interval '3 days 30 minutes'))`;
  return b.id;
}

describe("audit stamp at the database level", () => {
  it("stamps every entry written in a withUser transaction whose actor has an impersonator", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withUser({ id: agent.id, impersonator: { id: admin.id } }, async (tx) => {
      await writeAudit(tx, { actorUserId: agent.id, action: "test.write_audit", entityType: "test" });
      // An insert that does not name the column gets the column default.
      await tx`insert into app.audit_log (actor_user_id, action, entity_type, via) values (${agent.id}, 'test.raw', 'test', 'web')`;
    });
    expect(await stamps("test.write_audit")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
    expect(await stamps("test.raw")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
  });

  it("leaves entries unstamped for a user id, an actor without an impersonator and later transactions", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withUser({ id: agent.id, impersonator: { id: admin.id } }, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.first", entityType: "test" }));
    await withUser(agent.id, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.plain", entityType: "test" }));
    await withUser({ id: agent.id, impersonator: null }, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.plain", entityType: "test" }));
    await writeAudit(sql, { actorUserId: null, action: "test.plain", entityType: "test" });
    expect((await stamps("test.plain")).map((r) => r.impersonator_user_id)).toEqual([null, null, null]);
  });

  it("stamps entries written on the service connection from the audit context", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withAuditContext({ ipHash: null, impersonatorUserId: admin.id }, () =>
      writeAudit(sql, { actorUserId: agent.id, action: "test.context", entityType: "test" }),
    );
    expect(await stamps("test.context")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
  });
});

describe("starting", () => {
  it("signs an admin in as an agent: a 60-minute row bound to the admin's session, an httpOnly cookie and an audit entry", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const session = await signIn(admin.id);
    const res = await startImpersonation((await getSessionUser())!, agent.id);
    if (!res.ok) throw new Error(res.reason);
    expect(res.targetUserId).toBe(agent.id);

    const cookie = jar.set.find((c) => c.name === IMPERSONATION)!;
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.options).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 3600 });
    // The admin's own session cookie is untouched.
    expect(jar.values.get(SESSION)).toBe(session);

    const [row] = await sql<{ id: string; admin_user_id: string; admin_session_id: string; target_user_id: string; minutes: number; ip_hash: string; user_agent: string }[]>`
      select id, admin_user_id, admin_session_id, target_user_id,
             extract(epoch from expires_at - started_at)::int / 60 as minutes, ip_hash, user_agent
      from app.impersonations
    `;
    expect(row).toMatchObject({
      id: sha256Hex(cookie.value),
      admin_user_id: admin.id,
      admin_session_id: sha256Hex(session),
      target_user_id: agent.id,
      minutes: 60,
      user_agent: "vitest-browser",
    });
    expect(row.ip_hash).toMatch(/^[0-9a-f]{32}$/);

    const [entry] = await auditOf("user.impersonate_start");
    expect(entry).toMatchObject({ actor_user_id: admin.id, entity_id: agent.id, via: "web", impersonator_user_id: null, after: { targetRole: "user" } });
    expect(entry.after!.expiresAt).toBe(res.expiresAt.toISOString());
  });

  it("allows a manager as the target", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    await impersonate(admin.id, manager.id);
    expect((await auditOf("user.impersonate_start"))[0].after).toMatchObject({ targetRole: "manager" });
  });

  it("refuses admins, deactivated users, oneself, unknown ids, non-admins, a request without its session and a nested start", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const otherAdmin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const gone = await makeUser(sql);
    await sql`update app.users set is_active = false where id = ${gone.id}`;

    await signIn(admin.id);
    const me = (await getSessionUser())!;
    expect(await startImpersonation(me, otherAdmin.id)).toEqual({ ok: false, reason: "target_is_admin" });
    expect(await startImpersonation(me, gone.id)).toEqual({ ok: false, reason: "target_inactive" });
    expect(await startImpersonation(me, admin.id)).toEqual({ ok: false, reason: "self" });
    expect(await startImpersonation(me, "00000000-0000-4000-8000-000000000000")).toEqual({ ok: false, reason: "target_not_found" });
    expect(await startImpersonation(me, "not-a-uuid")).toEqual({ ok: false, reason: "target_not_found" });

    // The role is checked on the request's own session, not only on the object passed in.
    jar.values.delete(SESSION);
    expect(await startImpersonation(me, agent.id)).toEqual({ ok: false, reason: "not_admin" });

    await signIn(manager.id);
    expect(await startImpersonation((await getSessionUser())!, agent.id)).toEqual({ ok: false, reason: "not_admin" });
    expect(await rows()).toEqual([]);
    expect(jar.set.filter((c) => c.name === IMPERSONATION)).toEqual([]);

    // Nested: while signed in as the agent, another start is refused.
    await impersonate(admin.id, agent.id);
    const asAgent = (await getSessionUser())!;
    expect(asAgent.impersonator?.id).toBe(admin.id);
    expect(await startImpersonation(asAgent, manager.id)).toEqual({ ok: false, reason: "already_impersonating" });
    expect(await rows()).toHaveLength(1);
  });

  it("ends an open impersonation of the same session as 'replaced', with an end entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const first = await makeUser(sql);
    const second = await makeUser(sql);
    await impersonate(admin.id, first.id);
    // The browser lost the cookie, so the request is the admin again.
    jar.values.delete(IMPERSONATION);
    const me = (await getSessionUser())!;
    expect(me.impersonator).toBeNull();
    expect((await startImpersonation(me, second.id)).ok).toBe(true);
    expect(await rows()).toEqual([
      { admin_user_id: admin.id, target_user_id: first.id, end_reason: "replaced", ended: true },
      { admin_user_id: admin.id, target_user_id: second.id, end_reason: null, ended: false },
    ]);
    expect((await auditOf("user.impersonate_end")).map((e) => [e.entity_id, e.after!.reason])).toEqual([[first.id, "replaced"]]);
  });

  it("serializes two starts in the same session: one stays open, the other is ended as 'replaced'", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const first = await makeUser(sql);
    const second = await makeUser(sql);
    await signIn(admin.id);
    const me = (await getSessionUser())!;

    // Hold the targets' user rows so that each start's insert (whose foreign key check locks the
    // target's row) waits. Without serialization both starts pass the 'replaced' update before
    // either inserts, and both rows stay open. (The admin's row is not held: each start locks it
    // first, before the session, so holding it would stop both starts before the session lock.)
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const holder = sql.begin(async (tx) => {
      await tx`select 1 from app.users where id in (${first.id}, ${second.id}) for update`;
      await released;
    });
    const starts = Promise.all([startImpersonation(me, first.id), startImpersonation(me, second.id)]);
    for (let i = 0; i < 100; i++) {
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
      `;
      if (n >= 2) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    release();
    await holder;
    expect((await starts).map((r) => r.ok)).toEqual([true, true]);

    const all = await rows();
    expect(all.filter((r) => !r.ended)).toHaveLength(1);
    expect(all.filter((r) => r.end_reason === "replaced")).toHaveLength(1);
    expect((await auditOf("user.impersonate_end")).map((e) => e.after!.reason)).toEqual(["replaced"]);
  });

  it("allows at most one open impersonation per admin session in the database", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const first = await makeUser(sql);
    const second = await makeUser(sql);
    const token = await impersonate(admin.id, first.id);
    await expect(sql`
      insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, expires_at)
      values ('second-open-row', ${admin.id}, ${sha256Hex(token)}, ${second.id}, now() + interval '60 minutes')
    `).rejects.toThrow(/impersonations_one_open_per_session/);
  });
});

describe("effective user", () => {
  it("returns the person with the impersonator set; row-level security shows only their rows", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const other = await makeUser(sql, { name: "Olga Other" });
    const mine = await eventTypeFor(agent.id);
    const theirs = await eventTypeFor(other.id);
    const myBooking = await bookingFor(agent.id, mine);
    await bookingFor(other.id, theirs);
    await impersonate(admin.id, agent.id);

    const user = (await getSessionUser())!;
    expect(user).toMatchObject({ id: agent.id, name: "Al Agent", role: "user", impersonator: { id: admin.id, name: "Ada Admin" } });
    expect(user.impersonator!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);

    const seen = await withUser(user, async (tx) => ({
      eventTypes: (await tx<{ id: string }[]>`select id from app.event_types`).map((r) => r.id),
      bookings: (await tx<{ id: string }[]>`select id from app.bookings`).map((r) => r.id),
    }));
    expect(seen).toEqual({ eventTypes: [mine], bookings: [myBooking] });
  });

  it("refuses admin pages and actions, because the effective user is never an admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(requireAdmin()).rejects.toThrow("redirect:/dashboard?error=forbidden");
    await expect(setRoleAction(IDLE, form({ userId: agent.id, role: "admin" }))).rejects.toThrow("redirect:/dashboard?error=forbidden");
    const [row] = await sql<{ role: string }[]>`select role from app.users where id = ${agent.id}`;
    expect(row.role).toBe("user");
  });
});

describe("ending", () => {
  it("ignores an expired row, ends it once as 'expired' and makes the request the admin again", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await rows()).toEqual([{ admin_user_id: admin.id, target_user_id: agent.id, end_reason: "expired", ended: true }]);
    expect(await auditOf("user.impersonate_end")).toEqual([
      { actor_user_id: admin.id, entity_id: agent.id, after: { reason: "expired", durationSeconds: 3600 }, via: "web", impersonator_user_id: null },
    ]);
  });

  const changes: [string, (ids: { admin: string; agent: string }) => Promise<unknown>][] = [
    ["the person is deactivated", (ids) => sql`update app.users set is_active = false where id = ${ids.agent}`],
    ["the person becomes an admin", (ids) => sql`update app.users set role = 'admin' where id = ${ids.agent}`],
    ["the admin is demoted", (ids) => sql`update app.users set role = 'manager' where id = ${ids.admin}`],
  ];
  for (const [when, change] of changes) {
    it(`ignores the row and ends it as 'invalid', without an entry, when ${when}`, async () => {
      const admin = await makeUser(sql, { role: "admin" });
      const agent = await makeUser(sql);
      await impersonate(admin.id, agent.id);
      await change({ admin: admin.id, agent: agent.id });
      expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
      expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
      expect(await auditOf("user.impersonate_end")).toEqual([]);
    });
  }

  it("ignores the row when the admin is deactivated; the admin's own session fails too", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.users set is_active = false where id = ${admin.id}`;
    expect(await getSessionUser()).toBeNull();
    expect(await currentImpersonation()).toBeNull();
    expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
  });

  it("runbook: ending the row leaves the device signed in as the admin; revoking the sessions signs it out", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    // "Stop one Sign in as at once": the same browser is the admin again, with admin rights.
    await sql`update app.impersonations set ended_at = now(), end_reason = 'invalid' where ended_at is null`;
    expect(await getSessionUser()).toMatchObject({ id: admin.id, role: "admin", impersonator: null });

    // "Lost or stolen device": revoking the admin's sessions signs the browser out and removes
    // the Sign in as rows.
    await impersonate(admin.id, agent.id);
    await sql`delete from app.sessions where user_id = ${admin.id}`;
    expect(await getSessionUser()).toBeNull();
    expect(await rows()).toEqual([]);
  });

  it("ignores a copied impersonation cookie presented with another session", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const other = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    // Another browser: its own session cookie and the copied impersonation cookie.
    await signIn(other.id);
    expect(await getSessionUser()).toMatchObject({ id: other.id, impersonator: null });
    expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
  });

  it("endImpersonation ends the row as 'returned', writes the end entry, deletes the cookie and is idempotent", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    expect(await endImpersonation("returned")).toBe(true);
    expect(jar.deleted).toContain(IMPERSONATION);
    expect(jar.values.has(IMPERSONATION)).toBe(false);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await endImpersonation("returned")).toBe(false);
    const ends = await auditOf("user.impersonate_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ actor_user_id: admin.id, entity_id: agent.id, via: "web", after: { reason: "returned" } });
    expect(ends[0].after!.durationSeconds).toEqual(expect.any(Number));
    expect((await rows())[0]).toMatchObject({ end_reason: "returned", ended: true });
  });
});

describe("web writes while signed in as someone else", () => {
  it("record the admin on booking cancel, time off and roster entries; booking page changes are refused", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const teammate = await makeUser(sql);
    const et = await eventTypeFor(agent.id);
    const booking = await bookingFor(agent.id, et);
    const [team] = await sql<{ id: string }[]>`
      insert into app.teams (name, slug, membership_source) values ('Desk', ${`desk-${Math.random().toString(36).slice(2, 8)}`}, 'manual') returning id
    `;
    await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${agent.id})`;
    const [member] = await sql<{ id: string }[]>`
      insert into app.team_members (team_id, user_id, email, status, source) values (${team.id}, ${teammate.id}, ${teammate.email}, 'active', 'manual') returning id
    `;
    await impersonate(admin.id, agent.id);

    // Only admins change booking pages, and the agent's role applies while signed in as them.
    expect(await createSpanishVariantAction(et)).toMatchObject({ status: "error", message: "Only admins can create or change booking pages." });
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking, reason: "Client called" }))).toMatchObject({ status: "success" });
    const day = DateTime.now().setZone("America/New_York").plus({ days: 20 }).toISODate()!;
    expect(await addTimeOffAction(IDLE, form({ allDay: "on", startDate: day, endDate: day }))).toMatchObject({ status: "success" });
    expect(await setMemberStatusAction(team.id, IDLE, form({ memberId: member.id, status: "paused" }))).toMatchObject({ status: "success" });

    const entries = await sql<{ action: string; actor_user_id: string; impersonator_user_id: string | null }[]>`
      select action, actor_user_id, impersonator_user_id from app.audit_log
      where action in ('event_type.create_variant', 'booking.cancel', 'time_off.create', 'team_member.status_override')
      order by action
    `;
    expect(entries).toEqual([
      { action: "booking.cancel", actor_user_id: agent.id, impersonator_user_id: admin.id },
      { action: "team_member.status_override", actor_user_id: agent.id, impersonator_user_id: admin.id },
      { action: "time_off.create", actor_user_id: agent.id, impersonator_user_id: admin.id },
    ]);
  });

  it("do not stamp the same writes made by the user themselves", async () => {
    const agent = await makeUser(sql);
    const et = await eventTypeFor(agent.id);
    const booking = await bookingFor(agent.id, et);
    await signIn(agent.id);
    const day = DateTime.now().setZone("America/New_York").plus({ days: 20 }).toISODate()!;
    expect(await addTimeOffAction(IDLE, form({ allDay: "on", startDate: day, endDate: day }))).toMatchObject({ status: "success" });
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking }))).toMatchObject({ status: "success" });
    const entries = await sql<{ impersonator_user_id: string | null }[]>`
      select impersonator_user_id from app.audit_log where action in ('time_off.create', 'booking.cancel')
    `;
    expect(entries).toEqual([{ impersonator_user_id: null }, { impersonator_user_id: null }]);
  });
});

describe("Sign in as and Return to admin", () => {
  it("start opens the dashboard as the person; return ends it and opens Admin > Users", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    await expect(startImpersonationAction(IDLE, form({ userId: agent.id }))).rejects.toThrow(/^redirect:\/dashboard$/);
    expect((await getSessionUser())!.id).toBe(agent.id);
    await expect(returnToAdminAction()).rejects.toThrow(/^redirect:\/admin\/users$/);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect((await rows())[0]).toMatchObject({ end_reason: "returned", ended: true });
  });

  it("reports refusals as form errors", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    expect(await startImpersonationAction(IDLE, form({ userId: other.id }))).toMatchObject({ status: "error", message: "Admins cannot be signed in as." });
    expect(await startImpersonationAction(IDLE, form({ userId: "x" }))).toMatchObject({ status: "error", message: "Invalid request." });
    await impersonate(admin.id, agent.id);
    expect(await startImpersonationAction(IDLE, form({ userId: other.id }))).toMatchObject({
      status: "error",
      message: "Return to admin before signing in as someone else.",
    });
  });
});

describe("sign-out", () => {
  it("while signed in as someone, ends the impersonation and keeps the admin signed in", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    const res = await logoutPOST();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/admin/users");
    expect(await sql`select 1 from app.sessions where id = ${sha256Hex(token)}`).toHaveLength(1);
    expect(jar.values.get(SESSION)).toBe(token);
    expect(jar.values.has(IMPERSONATION)).toBe(false);
    expect((await rows())[0]).toMatchObject({ end_reason: "signed_out", ended: true });
    expect((await auditOf("user.impersonate_end")).map((e) => e.after!.reason)).toEqual(["signed_out"]);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
  });

  it("as the admin themselves, records an expired impersonation's end, then deletes the session and both cookies", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    jar.values.delete(IMPERSONATION); // the browser dropped the expired cookie
    const res = await logoutPOST();
    expect(res.headers.get("location")).toBe("http://localhost:3000/login?signedOut=1");
    expect(await sql`select 1 from app.sessions where id = ${sha256Hex(token)}`).toHaveLength(0);
    expect(jar.deleted).toEqual(expect.arrayContaining([SESSION, IMPERSONATION]));
    // The row went with the session; its end was recorded first.
    expect(await rows()).toEqual([]);
    expect((await auditOf("user.impersonate_end")).map((e) => e.after)).toEqual([{ reason: "expired", durationSeconds: 3600 }]);
  });
});

describe("cookie deletion in production", () => {
  // Browsers ignore a deletion of a __Host- cookie that lacks Secure or Path=/.
  const ATTRIBUTES = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };

  it("Return to admin, sign-out and a refused sign-in delete the __Host- cookies with Secure and Path=/", async () => {
    vi.stubEnv("NODE_ENV", "production");
    try {
      const admin = await makeUser(sql, { role: "admin" });
      const agent = await makeUser(sql);
      const token = "production-session-token";
      await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${admin.id}, now() + interval '1 day')`;
      jar.values.set("__Host-btc_session", token);
      expect((await startImpersonation((await getSessionUser())!, agent.id)).ok).toBe(true);
      expect(jar.set.find((c) => c.name === "__Host-btc_impersonation")?.options).toMatchObject({ ...ATTRIBUTES, maxAge: 3600 });

      await expect(returnToAdminAction()).rejects.toThrow("redirect:/admin/users");
      expect(jar.deletedWith).toEqual([{ name: "__Host-btc_impersonation", ...ATTRIBUTES }]);

      jar.deletedWith.length = 0;
      expect((await startImpersonation((await getSessionUser())!, agent.id)).ok).toBe(true);
      jar.values.set("__Host-btc_oauth", "binding");
      await callbackGET(new Request("http://localhost:3000/api/auth/callback?code=c&state=s"));
      expect(jar.deletedWith).toEqual([{ name: "__Host-btc_oauth", ...ATTRIBUTES }]);

      jar.deletedWith.length = 0;
      await logoutPOST();
      expect(jar.deletedWith).toEqual([{ name: "__Host-btc_impersonation", ...ATTRIBUTES }]);

      jar.deletedWith.length = 0;
      await logoutPOST();
      expect(jar.deletedWith).toEqual([
        { name: "__Host-btc_session", ...ATTRIBUTES },
        { name: "__Host-btc_impersonation", ...ATTRIBUTES },
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("maintenance", () => {
  it("closes expired impersonations once, with an end entry each", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    const cron = () => maintenanceGET(new Request("http://localhost:3000/api/cron/maintenance", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect((await cron()).status).toBe(200);
    expect((await cron()).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ end_reason: "expired", ended: true });
    expect(await auditOf("user.impersonate_end")).toHaveLength(1);
  });
});

describe("guardrails: Outlook and sign-in", () => {
  it("refuses to disconnect the person's Outlook", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(disconnectOutlookAction()).rejects.toThrow("redirect:/dashboard?error=impersonation_blocked");
    const [cc] = await sql<{ status: string }[]>`select status from app.calendar_connections where user_id = ${agent.id}`;
    expect(cc.status).toBe("healthy");
    expect(await auditOf("calendar.disconnect")).toEqual([]);
  });

  it("refuses to start a Microsoft sign-in or an Outlook reconnect", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    for (const query of ["", "?reconnect=1&returnTo=%2Fdashboard"]) {
      const res = await loginGET(new Request(`http://localhost:3000/api/auth/login${query}`));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard?error=impersonation_blocked");
    }
    expect(await sql`select 1 from app.oauth_states`).toHaveLength(0);
  });

  it("refuses to complete a sign-in: no new session and the admin's cookie is kept", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    const res = await callbackGET(new Request("http://localhost:3000/api/auth/callback?code=c&state=s"));
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard?error=impersonation_blocked");
    expect(await sql`select id from app.sessions`).toEqual([{ id: sha256Hex(token) }]);
    expect(jar.values.get(SESSION)).toBe(token);
  });

  it("still lets the admin start a sign-in as themselves", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    const res = await loginGET(new Request("http://localhost:3000/api/auth/login?reconnect=1"));
    expect(res.status).toBe(307);
    expect(await sql`select 1 from app.oauth_states`).toHaveLength(1);
  });
});

describe("guardrails: API keys, connected apps and OAuth consent", () => {
  const blocked = "redirect:/dashboard?error=impersonation_blocked";
  const message = "Not available while signed in as someone else.";

  it("refuses to create an API key for the person", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(createApiKeyAction({ status: "idle" }, form({ name: "Mine now", expires: "30" }))).rejects.toThrow(blocked);
    // The back-end function refuses too.
    await expect(createMyApiKey((await getSessionUser())!, "Mine now", 30)).rejects.toThrow(message);
    expect(await sql`select 1 from app.api_tokens where user_id = ${agent.id}`).toHaveLength(0);
  });

  it("refuses to revoke the person's API key", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const existing = await createApiKey(agent.id, "n8n", { expiresInDays: 90 });
    await impersonate(admin.id, agent.id);
    await expect(revokeMyTokenAction(IDLE, form({ tokenId: existing.id }))).rejects.toThrow(blocked);
    await expect(revokeToken((await getSessionUser())!, existing.id)).rejects.toThrow(message);
    const [key] = await sql<{ revoked: boolean }[]>`select revoked_at is not null as revoked from app.api_tokens where id = ${existing.id}`;
    expect(key.revoked).toBe(false);
  });

  it("refuses to disconnect the person's connected apps", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via)
              values ('claude', 'Claude', ${["https://claude.ai/api/mcp/auth_callback"]}, 'admin')`;
    await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, family_id, expires_at)
              values (${agent.id}, 'oauth_refresh', ${`rt-${agent.id}`}, 'btc_rt_x', 'claude', gen_random_uuid(), now() + interval '30 days')`;
    await impersonate(admin.id, agent.id);
    await expect(disconnectAppAction(IDLE, form({ clientId: "claude" }))).rejects.toThrow(blocked);
    await expect(disconnectApp((await getSessionUser())!, "claude")).rejects.toThrow(message);
    const [token] = await sql<{ revoked: boolean }[]>`select revoked_at is not null as revoked from app.api_tokens where user_id = ${agent.id}`;
    expect(token.revoked).toBe(false);
  });

  it("refuses OAuth consent: no authorization code and no entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    expect(await decideAuthorization("response_type=code&client_id=claude", "allow")).toEqual({ error: "Not available while signed in as someone else." });
    expect(await sql`select 1 from app.oauth_codes`).toHaveLength(0);
    expect(await auditOf("oauth.authorize")).toEqual([]);
  });
});

describe("showing who acted as whom", () => {
  it("Admin > Audit log and the audit API name the admin; the person's booking history does not", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const manager = await makeUser(sql, { role: "manager", name: "Max Manager" });
    const booking = await bookingFor(agent.id, await eventTypeFor(agent.id));
    await impersonate(admin.id, agent.id);
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking }))).toMatchObject({ status: "success" });

    for (const viewer of [{ id: admin.id, role: "admin" as const }, { id: manager.id, role: "manager" as const }]) {
      const page = await loadAuditPage(viewer, { action: "booking.cancel" });
      expect(page.entries.map((e) => [e.actorLabel, e.impersonator, e.impersonatorUserId])).toEqual([["Ada Admin as Al Agent", "Ada Admin", admin.id]]);
    }

    const managerUser = {
      id: manager.id,
      email: manager.email,
      name: "Max Manager",
      slug: "max-manager",
      role: "manager" as const,
      timezone: "UTC",
      languages: ["en"],
      photoUrl: null,
      calendarStatus: null,
      impersonator: null,
    };
    const viaApi = await listAudit({ user: managerUser, via: "api", tokenId: null, clientId: null }, { action: "booking.cancel" });
    expect(viaApi.map((e) => [e.actor, e.impersonator, e.impersonatorUserId])).toEqual([["Al Agent", "Ada Admin", admin.id]]);

    // Silent (D3): the person's own history shows the change as theirs.
    const history = await withUser(agent.id, (tx) => loadBookingHistory(tx, booking));
    expect(history.find((h) => h.action === "booking.cancel")).toMatchObject({ actor: "Al Agent", actorLabel: "Al Agent" });
  });
});
