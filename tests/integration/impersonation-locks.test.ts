import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/**
 * Lock order of Admin "Sign in as" against deactivating the admin.
 *
 * Deactivation (setUserActive() from Admin > Users, updateUser() from the API and MCP) locks
 * the active admins' app.users rows FOR UPDATE and then deletes the admin's sessions, whose
 * app.impersonations rows cascade. A Sign in as transaction that inserts an impersonation row
 * or an audit entry for the admin locks the admin's users row FOR KEY SHARE through the
 * foreign keys. Each such transaction therefore takes that users row first, before the
 * session or impersonation rows, so the two orders cannot cross and deadlock (40P01).
 *
 * The interleavings are forced with a lock held by the test or with a deactivation paused
 * after its first statement, and each waits until Postgres reports the expected lock waits.
 * Transactions that lock several users rows (the maintenance cron, and the active-admin locks
 * of a deactivation or user change) lock them in id order, so they cannot cross either.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (arg: string | { name: string }) => void jar.values.delete(typeof arg === "string" ? arg : arg.name),
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const { startImpersonation, endImpersonation, closeExpiredImpersonations } = await import("@/server/auth/impersonation");
const { destroySession } = await import("@/server/auth/session");
const { setUserActive } = await import("@/server/auth/admin");
const { updateUser } = await import("@/server/api/services/directory");
const { serviceTx } = await import("@/server/db/client");

/** Development cookie name (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";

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
});

type Settled<T> = { ok: true; value: T } | { ok: false; code: string | undefined; message: string };

/** Resolves to the outcome instead of rejecting, keeping the Postgres error code. */
function settle<T>(p: Promise<T>): Promise<Settled<T>> {
  return p.then(
    (value) => ({ ok: true as const, value }),
    (e: Error & { code?: string }) => ({ ok: false as const, code: e.code, message: e.message }),
  );
}

/** Waits until `n` backends of this database wait for a lock. */
async function lockWaits(n: number): Promise<void> {
  for (let i = 0; i < 1000; i++) {
    const [{ waiting }] = await sql<{ waiting: number }[]>`
      select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
    `;
    if (waiting >= n) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`fewer than ${n} lock waits`);
}

/** Holds `lock` (a locking statement) in its own transaction until `release()`. */
async function hold(lock: (tx: Sql) => Promise<unknown>) {
  let release!: () => void;
  const released = new Promise<void>((r) => (release = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const done = sql.begin(async (tx) => {
    await lock(tx as unknown as Sql);
    locked();
    await released;
  });
  await isLocked;
  return { release: async () => (release(), await done) };
}

/**
 * setUserActive()'s statements in its order, paused after it locked the active admins:
 * the admins FOR UPDATE, then the update and the revocation that deletes the sessions.
 */
async function pausedDeactivation(adminId: string) {
  let go!: () => void;
  const proceed = new Promise<void>((r) => (go = r));
  let locked!: () => void;
  const isLocked = new Promise<void>((r) => (locked = r));
  const done = settle(
    sql.begin(async (tx) => {
      await tx`select id from app.users where role = 'admin' and is_active order by id for update`;
      locked();
      await proceed;
      await tx`update app.users set is_active = false where id = ${adminId}`;
      await tx`select app.revoke_user_access(${adminId}::uuid)`;
    }),
  );
  await isLocked;
  return { go: () => (go(), done) };
}

/** Signs the user in: a session row and its cookie. Returns the session id. */
async function signIn(userId: string): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set(SESSION, token);
  return sha256Hex(token);
}

const asAdmin = (id: string) => ({ id, role: "admin" as const, impersonator: null });

/** An API caller for updateUser(). */
function apiCaller(id: string) {
  return {
    user: {
      id,
      email: "admin@bigthinkcapital.com",
      name: "Admin",
      slug: "admin",
      role: "admin" as const,
      timezone: "UTC",
      languages: ["en"],
      photoUrl: null,
      calendarStatus: null,
      impersonator: null,
    },
    via: "api" as const,
    tokenId: null,
    clientId: null,
  };
}

async function isActive(userId: string): Promise<boolean> {
  const [u] = await sql<{ is_active: boolean }[]>`select is_active from app.users where id = ${userId}`;
  return u.is_active;
}

async function impersonationRows(): Promise<number> {
  const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.impersonations`;
  return n;
}

async function audited(action: string): Promise<number> {
  const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.audit_log where action = ${action}`;
  return n;
}

describe("Sign in as and deactivating the admin: no deadlock", () => {
  const deactivations = {
    "Admin > Users (setUserActive)": (actorId: string, adminId: string) => setUserActive({ id: actorId }, adminId, false),
    "the API (updateUser)": (actorId: string, adminId: string) => updateUser(apiCaller(actorId), adminId, { isActive: false }),
  };

  for (const [via, deactivate] of Object.entries(deactivations)) {
    it(`a start that holds the admin's session, then a deactivation through ${via}: both succeed`, async () => {
      const admin = await makeUser(sql, { role: "admin" });
      const other = await makeUser(sql, { role: "admin" });
      const first = await makeUser(sql);
      const second = await makeUser(sql);
      const sessionId = await signIn(admin.id);
      // An open row of the session (another tab), held so that the start pauses on it.
      await sql`insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, expires_at)
                values ('open-row', ${admin.id}, ${sessionId}, ${first.id}, now() + interval '30 minutes')`;
      const holder = await hold((tx) => tx`select 1 from app.impersonations where id = 'open-row' for update`);

      const start = settle(startImpersonation(asAdmin(admin.id), second.id));
      await lockWaits(1);
      const deactivation = settle<unknown>(deactivate(other.id, admin.id));
      await lockWaits(2);
      await holder.release();

      const [s, d] = await Promise.all([start, deactivation]);
      expect(s).toMatchObject({ ok: true, value: { ok: true } });
      expect(d.ok, JSON.stringify(d)).toBe(true);
      expect(await isActive(admin.id)).toBe(false);
      // The deactivation waited for the start, then deleted the session and its rows.
      expect(await impersonationRows()).toBe(0);
      expect(await audited("user.impersonate_start")).toBe(1);
    });
  }

  it("a deactivation that holds the admin rows, then a start: the start is refused, the deactivation succeeds", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql);
    await signIn(admin.id);
    const deactivation = await pausedDeactivation(admin.id);

    const start = settle(startImpersonation(asAdmin(admin.id), target.id));
    await lockWaits(1);
    const [d, s] = await Promise.all([deactivation.go(), start]);

    expect(d.ok, JSON.stringify(d)).toBe(true);
    expect(s).toEqual({ ok: true, value: { ok: false, reason: "not_admin" } });
    expect(await impersonationRows()).toBe(0);
    expect(await audited("user.impersonate_start")).toBe(0);
  });

  it("40 starts and deactivations of the same admin fired together: never a deadlock, the deactivation always succeeds", async () => {
    const outcomes: Record<string, number> = {};
    const admins: string[] = [];
    for (let i = 0; i < 40; i++) {
      const admin = await makeUser(sql, { role: "admin" });
      const other = await makeUser(sql, { role: "admin" });
      const target = await makeUser(sql);
      await signIn(admin.id);
      admins.push(admin.id);
      const [s, d] = await Promise.all([settle(startImpersonation(asAdmin(admin.id), target.id)), settle(setUserActive({ id: other.id }, admin.id, false))]);
      expect(d.ok, `deactivation ${i}: ${JSON.stringify(d)}`).toBe(true);
      expect(s.ok, `start ${i}: ${JSON.stringify(s)}`).toBe(true);
      const key = !s.ok ? String(s.code) : s.value.ok ? "started" : s.value.reason;
      outcomes[key] = (outcomes[key] ?? 0) + 1;
    }
    // A start either finished first (its row went with the session) or was refused.
    expect(Object.keys(outcomes).every((k) => k === "started" || k === "not_admin"), JSON.stringify(outcomes)).toBe(true);
    const [{ active }] = await sql<{ active: number }[]>`select count(*)::int as active from app.users where id = any(${admins}::uuid[]) and is_active`;
    expect(active).toBe(0);
    expect(await impersonationRows()).toBe(0);
  }, 60_000);
});

describe("Return to admin, sign-out and expiry against deactivating the admin: no deadlock", () => {
  it("Return to admin while a deactivation holds the admin rows", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql);
    await signIn(admin.id);
    expect((await startImpersonation(asAdmin(admin.id), target.id)).ok).toBe(true);
    const deactivation = await pausedDeactivation(admin.id);

    const ended = settle(endImpersonation("returned"));
    await lockWaits(1);
    const [d, e] = await Promise.all([deactivation.go(), ended]);

    expect(d.ok, JSON.stringify(d)).toBe(true);
    // The row went with the session; there was nothing left to end.
    expect(e).toEqual({ ok: true, value: false });
    expect(await impersonationRows()).toBe(0);
  });

  it("sign-out while a deactivation holds the admin rows, with an expired open row", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql);
    const sessionId = await signIn(admin.id);
    await sql`insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, started_at, expires_at)
              values ('expired-row', ${admin.id}, ${sessionId}, ${target.id}, now() - interval '61 minutes', now() - interval '1 minute')`;
    const deactivation = await pausedDeactivation(admin.id);

    const signOut = settle(destroySession());
    await lockWaits(1);
    const [d, o] = await Promise.all([deactivation.go(), signOut]);

    expect(d.ok, JSON.stringify(d)).toBe(true);
    expect(o.ok, JSON.stringify(o)).toBe(true);
    expect(await sql`select 1 from app.sessions`).toHaveLength(0);
    expect(jar.values.has(SESSION)).toBe(false);
  });

  it("sign-out that holds the admin's session, then a deactivation: both succeed and the expired row's end is recorded", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql);
    const sessionId = await signIn(admin.id);
    await sql`insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, started_at, expires_at)
              values ('expired-row', ${admin.id}, ${sessionId}, ${target.id}, now() - interval '61 minutes', now() - interval '1 minute')`;
    const holder = await hold((tx) => tx`select 1 from app.impersonations where id = 'expired-row' for update`);

    const signOut = settle(destroySession());
    await lockWaits(1);
    const deactivation = settle(setUserActive({ id: other.id }, admin.id, false));
    await lockWaits(2);
    await holder.release();
    const [o, d] = await Promise.all([signOut, deactivation]);

    expect(o.ok, JSON.stringify(o)).toBe(true);
    expect(d).toMatchObject({ ok: true, value: { changed: true, revoked: { sessions: 0 } } });
    expect(await audited("user.impersonate_end")).toBe(1);
    expect(await isActive(admin.id)).toBe(false);
  });

  it("the maintenance cron closing expired rows while a deactivation holds the admin rows", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const target = await makeUser(sql);
    const sessionId = await signIn(admin.id);
    await sql`insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, started_at, expires_at)
              values ('expired-row', ${admin.id}, ${sessionId}, ${target.id}, now() - interval '61 minutes', now() - interval '1 minute')`;
    const deactivation = await pausedDeactivation(admin.id);

    const cron = settle(serviceTx((tx) => closeExpiredImpersonations(tx)));
    await lockWaits(1);
    const [d, c] = await Promise.all([deactivation.go(), cron]);

    expect(d.ok, JSON.stringify(d)).toBe(true);
    // The row went with the session before the cron could close it.
    expect(c).toEqual({ ok: true, value: 0 });
    expect(await impersonationRows()).toBe(0);
  });

  it("two starts and a sign-out of the same session fired together: no errors and no rows left", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const first = await makeUser(sql);
    const second = await makeUser(sql);
    await signIn(admin.id);
    const results = await Promise.all([
      settle(startImpersonation(asAdmin(admin.id), first.id)),
      settle(destroySession()),
      settle(startImpersonation(asAdmin(admin.id), second.id)),
    ]);
    expect(results.every((r) => r.ok), JSON.stringify(results)).toBe(true);
    expect(await sql`select 1 from app.sessions`).toHaveLength(0);
    expect(await impersonationRows()).toBe(0);
  });
});

describe("the maintenance cron with several admins against Admin > Users and API changes: no deadlock", () => {
  let n = 0;
  /** An admin with a given id, so that storage (scan) order and id order can differ. */
  async function adminWithId(id: string): Promise<string> {
    n++;
    await sql`insert into app.users (id, email, name, slug, role, timezone)
              values (${id}, ${`lock-admin-${n}@bigthinkcapital.com`}, ${`Lock Admin ${n}`}, ${`lock-admin-${n}`}, 'admin', 'UTC')`;
    return id;
  }

  /** A session of `adminId` with an open impersonation row that expired a minute ago. */
  async function expiredRow(adminId: string, targetId: string, rowId: string): Promise<void> {
    const sessionId = sha256Hex(`session-${rowId}`);
    await sql`insert into app.sessions (id, user_id, expires_at) values (${sessionId}, ${adminId}, now() + interval '1 day')`;
    await sql`insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, started_at, expires_at)
              values (${rowId}, ${adminId}, ${sessionId}, ${targetId}, now() - interval '61 minutes', now() - interval '1 minute')`;
  }

  /**
   * Two admins stored in the opposite of id order (so a scan without ORDER BY meets the
   * higher id first), each with an expired open row, plus the acting admin and an agent.
   */
  async function setUp(suffix: string) {
    const hi = await adminWithId(`ffffffff-ffff-4fff-bfff-${suffix}`);
    const lo = await adminWithId(`00000000-0000-4000-8000-${suffix}`);
    const actor = (await makeUser(sql, { role: "admin" })).id;
    const agent = (await makeUser(sql)).id;
    const target = (await makeUser(sql)).id;
    await expiredRow(hi, target, `row-hi-${suffix}`);
    await expiredRow(lo, target, `row-lo-${suffix}`);
    return { hi, lo, actor, agent };
  }

  const changes: Record<string, (actor: string, agent: string) => Promise<unknown>> = {
    "setUserActive (deactivate an agent)": (actor, agent) => setUserActive({ id: actor }, agent, false),
    "updateUser (rename through the API)": (actor, agent) => updateUser(apiCaller(actor), agent, { name: "Renamed" }),
  };

  /** True when `p` settles before `n` backends of this database wait for a lock. */
  async function settlesBeforeLockWaits(p: Promise<unknown>, n: number): Promise<boolean> {
    let settled = false;
    void p.finally(() => (settled = true));
    for (let i = 0; i < 1000; i++) {
      if (settled) return true;
      const [{ waiting }] = await sql<{ waiting: number }[]>`
        select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'
      `;
      if (waiting >= n) return false;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error("neither settled nor waited");
  }

  for (const [via, change] of Object.entries(changes)) {
    it(`${via} waiting for the lower-id admin while the cron closes both admins' rows: both succeed`, async () => {
      const { hi, lo, actor, agent } = await setUp("000000000001");
      const scan = (await sql<{ id: string }[]>`select id from app.users where role = 'admin' and is_active`).map((r) => r.id);
      expect(scan.indexOf(hi)).toBeLessThan(scan.indexOf(lo));

      // Another transaction briefly holds the lower-id admin, so the change waits on it first.
      const holder = await hold((tx) => tx`select 1 from app.users where id = ${lo} for share`);
      const changed = settle(change(actor, agent));
      await lockWaits(1);
      const cron = settle(serviceTx((tx) => closeExpiredImpersonations(tx)));
      // The change holds no admin row yet, so the cron does not wait for it.
      const cronFirst = await settlesBeforeLockWaits(cron, 2);
      await holder.release();
      const [d, c] = await Promise.all([changed, cron]);

      expect(cronFirst).toBe(true);
      expect(d.ok, JSON.stringify(d)).toBe(true);
      expect(c).toEqual({ ok: true, value: 2 });
    });
  }

  it("deactivating a former admin whose Sign in as expired, while the cron closes it: both succeed", async () => {
    // x started a Sign in as, was then demoted to manager, and made no further request, so the
    // row stayed open and expired. The cron locks x and b; setUserActive locks the active
    // admins and x. Both must take them in id order.
    const x = await adminWithId("00000000-0000-4000-8000-0000000000aa");
    const b = await adminWithId("ffffffff-ffff-4fff-bfff-0000000000aa");
    const actor = (await makeUser(sql, { role: "admin" })).id;
    const target = (await makeUser(sql)).id;
    await expiredRow(x, target, "row-x");
    await expiredRow(b, target, "row-b");
    await sql`update app.users set role = 'manager' where id = ${x}`;

    // Another transaction briefly holds x, so the deactivation, holding the active admins
    // (b among them), waits on x; the cron then holds x and waits on b.
    const holder = await hold((tx) => tx`select 1 from app.users where id = ${x} for share`);
    const deactivation = settle(setUserActive({ id: actor }, x, false));
    await lockWaits(1);
    const cron = settle(serviceTx((tx) => closeExpiredImpersonations(tx)));
    await lockWaits(2);
    await holder.release();
    const [d, c] = await Promise.all([deactivation, cron]);

    expect(d.ok, JSON.stringify(d)).toBe(true);
    // x's row went with x's sessions; the cron closes b's.
    expect(c).toEqual({ ok: true, value: 1 });
    expect(await isActive(x)).toBe(false);
    expect(await impersonationRows()).toBe(1);
  });

  it("40 changes and cron runs fired together: never a deadlock", async () => {
    const outcomes: string[] = [];
    for (let i = 0; i < 40; i++) {
      await truncateAll(sql);
      const { actor, agent } = await setUp(String(i + 1).padStart(12, "0"));
      const change = i % 2 === 0 ? changes["setUserActive (deactivate an agent)"] : changes["updateUser (rename through the API)"];
      const [d, c] = await Promise.all([settle(change(actor, agent)), settle(serviceTx((tx) => closeExpiredImpersonations(tx)))]);
      if (!d.ok) outcomes.push(`change ${i}: ${d.code} ${d.message}`);
      if (!c.ok) outcomes.push(`cron ${i}: ${c.code} ${c.message}`);
      else expect(c.value).toBe(2);
    }
    expect(outcomes).toEqual([]);
  }, 120_000);
});

describe("deactivating a user while a Sign in as or a role change of that user holds an admin row: no deadlock", () => {
  let n = 0;
  async function userWithId(id: string, role: "admin" | "user"): Promise<string> {
    n++;
    await sql`insert into app.users (id, email, name, slug, role, timezone)
              values (${id}, ${`lock-user-${n}@bigthinkcapital.com`}, ${`Lock User ${n}`}, ${`lock-user-${n}`}, ${role}, 'UTC')`;
    return id;
  }
  // The user sorts below both admins, so an id-ordered lock that included it would take it first.
  const LOW = "00000000-0000-4000-8000-000000000001";
  const ADMIN_A = "88888888-0000-4000-8000-000000000001";
  const ADMIN_B = "99999999-0000-4000-8000-000000000001";

  it("a role change through the API queued before the deactivation: both succeed", async () => {
    const user = await userWithId(LOW, "user");
    const a = await userWithId(ADMIN_A, "admin");
    const b = await userWithId(ADMIN_B, "admin");
    const holdA = await hold((tx) => tx`select 1 from app.users where id = ${a} for share`);
    const holdUser = await hold((tx) => tx`select 1 from app.users where id = ${user} for share`);
    const roleChange = settle(updateUser(apiCaller(b), user, { role: "manager" }));
    await lockWaits(1);
    const deactivation = settle(setUserActive({ id: a }, user, false));
    await lockWaits(2);
    await holdUser.release();
    await holdA.release();
    const [r, d] = await Promise.all([roleChange, deactivation]);

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(d.ok, JSON.stringify(d)).toBe(true);
    expect(await isActive(user)).toBe(false);
  });

  it("a Sign in as of that user waiting on its session row: both succeed", async () => {
    const user = await userWithId(LOW, "user");
    const a = await userWithId(ADMIN_A, "admin");
    const b = await userWithId(ADMIN_B, "admin");
    const sessionId = await signIn(a);
    const holdSession = await hold((tx) => tx`select 1 from app.sessions where id = ${sessionId} for update`);
    // The start holds admin a FOR KEY SHARE and waits for its session row.
    const start = settle(startImpersonation(asAdmin(a), user));
    await lockWaits(1);
    // The deactivation waits for admin a.
    const deactivation = settle(setUserActive({ id: b }, user, false));
    await lockWaits(2);
    await holdSession.release();
    const [s, d] = await Promise.all([start, deactivation]);

    expect(s.ok, JSON.stringify(s)).toBe(true);
    expect(d.ok, JSON.stringify(d)).toBe(true);
    expect(await isActive(user)).toBe(false);
  });
});
