import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

// The real session code runs against the test database; only the request is stood in.
const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (req.token && name === "btc_session" ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { setRoleAction } = await import("@/app/(app)/admin/_actions/users");

const IDLE = { status: "idle" } as never;

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
});

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

describe("Admin > Users role changes", () => {
  it("name the new role with the right article", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const bob = await makeUser(sql, { name: "Bob Smith" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "manager" }))).toMatchObject({ status: "success", message: "Bob Smith is now a manager." });
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "user" }))).toMatchObject({ status: "success", message: "Bob Smith is now an agent." });
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "admin" }))).toMatchObject({ status: "success", message: "Bob Smith is now an admin." });
  });

  it("say when the role is already set", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const bob = await makeUser(sql, { name: "Bob Smith" });
    const mara = await makeUser(sql, { role: "manager", name: "Mara Manager" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: bob.id, role: "user" }))).toMatchObject({ status: "success", message: "Bob Smith is already an agent." });
    expect(await setRoleAction(IDLE, form({ userId: mara.id, role: "manager" }))).toMatchObject({ status: "success", message: "Mara Manager is already a manager." });
  });

  it("keep the last admin", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    await signIn(admin.id);
    expect(await setRoleAction(IDLE, form({ userId: admin.id, role: "user" }))).toMatchObject({
      status: "error",
      message: "You are the last admin. Promote someone else before demoting yourself.",
    });
  });
});
