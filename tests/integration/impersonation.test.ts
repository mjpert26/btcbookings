import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";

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
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.values.set(name, value);
      jar.set.push({ name, value, options });
    },
    delete: (name: string) => {
      jar.values.delete(name);
      jar.deleted.push(name);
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
});

/** Actor and stamp of every entry with this action, oldest first. */
async function stamps(action: string) {
  return sql<{ actor_user_id: string | null; impersonator_user_id: string | null }[]>`
    select actor_user_id, impersonator_user_id from app.audit_log where action = ${action} order by created_at
  `;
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
