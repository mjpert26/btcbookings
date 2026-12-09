import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { AssignmentError, assignPerson, listAssignments, setAssignmentActive, unassignPerson } from "@/server/event-types/assignments";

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

const { assignPersonAction, setAssignmentAction, unassignPersonAction } = await import("@/app/(app)/event-types/_assignments");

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

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

async function sharedType(slug = "intro-call") {
  const [et] = await sql<{ id: string }[]>`insert into app.event_types (slug, name) values (${slug}, 'Intro Call') returning id`;
  return et.id;
}

async function audit() {
  return sql<{ action: string; entity_id: string; actor_user_id: string; before: Record<string, unknown> | null; after: Record<string, unknown> | null }[]>`
    select action, entity_id, actor_user_id, before, after from app.audit_log where action like 'event_type.%' order by created_at, id
  `;
}

const IDLE = { status: "idle" } as never;

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

describe("assigning people to a meeting type", () => {
  it("assigns, turns off and on, and removes a person, auditing each change", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql, { name: "Rita Rep" });
    const et = await sharedType();

    await assignPerson(admin.id, et, rep.id);
    await assignPerson(admin.id, et, rep.id); // no-op, no second entry
    await setAssignmentActive(admin.id, et, rep.id, false);
    expect((await setAssignmentActive(admin.id, et, rep.id, false)).changed).toBe(false);
    await setAssignmentActive(admin.id, et, rep.id, true);
    await unassignPerson(admin.id, et, rep.id);

    const entries = await audit();
    expect(entries.map((e) => e.action)).toEqual([
      "event_type.assign",
      "event_type.assignment_off",
      "event_type.assignment_on",
      "event_type.unassign",
    ]);
    expect(entries.every((e) => e.entity_id === et && e.actor_user_id === admin.id)).toBe(true);
    expect(entries[0].after).toMatchObject({ userId: rep.id, name: "Rita Rep", isActive: true });
    expect(entries[3].before).toMatchObject({ userId: rep.id, isActive: true });
    expect(await sql`select 1 from app.event_type_assignments`).toHaveLength(0);
  });

  it("refuses agents and managers, inactive people, personal and team pages", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const rep = await makeUser(sql);
    const gone = await makeUser(sql);
    await sql`update app.users set is_active = false where id = ${gone.id}`;
    const et = await sharedType();
    const [personal] = await sql<{ id: string }[]>`insert into app.event_types (owner_user_id, slug, name) values (${rep.id}, 'mine', 'Mine') returning id`;

    await expect(assignPerson(rep.id, et, rep.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(assignPerson(manager.id, et, rep.id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(assignPerson(admin.id, et, gone.id)).rejects.toMatchObject({ code: "inactive_user" });
    await expect(assignPerson(admin.id, personal.id, rep.id)).rejects.toMatchObject({ code: "not_shared" });
    await expect(unassignPerson(admin.id, et, rep.id)).rejects.toBeInstanceOf(AssignmentError);
    expect(await audit()).toHaveLength(0);
  });

  it("refuses a person whose active personal page uses the same address", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql);
    const et = await sharedType("consult");
    await sql`insert into app.event_types (owner_user_id, slug, name) values (${rep.id}, 'consult', 'Consult')`;
    await expect(assignPerson(admin.id, et, rep.id)).rejects.toMatchObject({ code: "slug_taken" });
    await sql`update app.event_types set is_active = false where owner_user_id = ${rep.id}`;
    await assignPerson(admin.id, et, rep.id);
    expect((await listAssignments(sql as never, et)).map((a) => a.userId)).toEqual([rep.id]);
  });
});

describe("assignment actions", () => {
  it("lets an admin manage people and refuses everyone else", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql, { name: "Rita Rep" });
    const et = await sharedType();

    await signIn(rep.id);
    expect(await assignPersonAction(et, IDLE, form({ userId: rep.id }))).toMatchObject({ status: "error" });

    req.token = undefined;
    await signIn(admin.id);
    expect(await assignPersonAction(et, IDLE, form({ userId: rep.id }))).toMatchObject({
      status: "success",
      message: "Rita Rep can now be booked for this meeting type.",
    });
    expect(await setAssignmentAction(et, rep.id, false)).toMatchObject({ status: "success" });
    const [row] = await sql<{ is_active: boolean }[]>`select is_active from app.event_type_assignments`;
    expect(row.is_active).toBe(false);
    expect(await unassignPersonAction(et, rep.id)).toMatchObject({ status: "success" });
    expect(await unassignPersonAction(et, rep.id)).toMatchObject({ status: "error" });
    expect(await assignPersonAction(et, IDLE, form({ userId: "nope" }))).toMatchObject({ status: "error", fieldErrors: { userId: "Choose a person." } });
  });
});
