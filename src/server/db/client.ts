import "server-only";
import postgres from "postgres";
import { env } from "@/server/env";
import type { SessionUser } from "@/server/auth/session";

/**
 * Database access.
 *
 * - `withUser(actor, fn)` runs `fn` in a transaction as the RLS-restricted `app_user` role
 *   with the user's id in `request.jwt.claims`. Use it for every request made on behalf of a
 *   signed-in employee. When the actor is a `SessionUser` and an admin is signed in as the
 *   user ("Sign in as"), every audit entry written in the transaction records the admin in
 *   `app.audit_log.impersonator_user_id`.
 * - `withSessionUser(user, fn)` is the same for web code (src/app), and takes only the
 *   `SessionUser`, so the compiler refuses a bare id there.
 * - `service()` returns the owner connection, which bypasses RLS. Only modules under
 *   src/server that act for no signed-in user (webhooks, cron jobs, the public booking
 *   engine, sign-in itself) may use it.
 */
export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;
export type Db = Sql | Tx;

declare global {
  var __btcSql: Sql | undefined;
}

function createClient(url: string, max: number): Sql {
  const client = postgres(url, {
    max,
    // Supabase's transaction pooler does not support prepared statements.
    prepare: false,
    idle_timeout: 20,
    connect_timeout: 10,
    types: {
      // Return bigint columns as numbers; counters stay far below 2^53.
      bigint: {
        to: 20,
        from: [20],
        parse: (v: string): unknown => Number(v),
        serialize: (v: unknown) => String(v),
      },
    },
    transform: { undefined: null },
    onnotice: () => {},
  });
  return client as unknown as Sql;
}

export function service(): Sql {
  if (!globalThis.__btcSql) {
    const e = env();
    globalThis.__btcSql = createClient(e.DATABASE_URL, e.DATABASE_POOL_MAX);
  }
  return globalThis.__btcSql;
}

/** For tests: replace the connection (e.g. pointing at the local test database). */
export function setServiceClient(sql: Sql | undefined): void {
  globalThis.__btcSql = sql;
}

/**
 * Who a database call acts for: a user id, or a signed-in user. `impersonator` is the admin
 * who is signed in as that user, if any.
 */
export type DbActor = string | { id: string; impersonator?: { id: string } | null };

/** The user id of an actor. */
export function actorId(actor: DbActor): string {
  return typeof actor === "string" ? actor : actor.id;
}

export async function withUser<T>(actor: DbActor, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ sub: actorId(actor), role: "app_user" });
  // Read by the column default of app.audit_log.impersonator_user_id; empty means nobody.
  const impersonatorId = typeof actor === "string" ? "" : (actor.impersonator?.id ?? "");
  return (await service().begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true), set_config('app.impersonator_id', ${impersonatorId}, true)`;
    await tx`set local role app_user`;
    return fn(tx);
  })) as T;
}

/**
 * withUser() for web code: takes only the signed-in user (requireUser() and friends), so an
 * admin who is signed in as that user is recorded on every audit entry the transaction writes.
 * Code under src/app must use this; ESLint refuses importing withUser() there.
 */
export function withSessionUser<T>(user: SessionUser, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return withUser(user, fn);
}

export async function serviceTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return (await service().begin(fn)) as T;
}
