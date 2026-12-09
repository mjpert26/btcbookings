import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { ActionState } from "@/lib/form-state";
import { repWorld, sessionOf, TASK_SF, type RepWorld } from "./rep-no-show-fixtures";

/**
 * The booking page's rep no-show surfaces (spec 6.5 and 6.6) per role and mode: the notice
 * (record rows for admins and managers only), the admin-only check lines, and the Clear and Keep
 * server actions (admins only; an admin signed in as someone has that person's rights).
 */

const current = vi.hoisted(() => ({ user: null as SessionUser | null }));
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  requireUser: async () => current.user!,
}));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));

const { loadRepNoShowCheckView, loadRepNoShowPanel } = await import("@/server/no-shows/rep-view");
const { clearRepNoShowAction, keepRepNoShowAction } = await import("@/app/(app)/bookings/[id]/rep-no-show-actions");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  current.user = null;
});

const IDLE: ActionState = { status: "idle" };

async function repRow(w: RepWorld, mode: "record" | "notify", disputed = false): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by, sf_task_id)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode}, ${disputed ? new Date() : null}, ${disputed ? w.rep.id : null},
            ${mode === "notify" ? TASK_SF : null})
    returning id
  `;
  return r.id;
}

const panelFor = (w: RepWorld, u: { id: string }, role: SessionUser["role"]) => withUser(u.id, (tx) => loadRepNoShowPanel(tx, w.bookingId, { id: u.id, role }));
const linesFor = (w: RepWorld, u: { id: string }) => withUser(u.id, (tx) => loadRepNoShowCheckView(tx, w.bookingId));

const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

describe("rep no-show notice", () => {
  it("shows a record-mode row as a shadow record to admins and managers only", async () => {
    const w = await repWorld(sql);
    await repRow(w, "record", true);
    expect(await panelFor(w, w.admin, "admin")).toMatchObject({ shadow: true, canClear: true, canKeep: true, dispute: { open: true } });
    expect(await panelFor(w, w.manager, "manager")).toMatchObject({ shadow: true, canClear: false, canKeep: false });
    for (const u of [w.rep, w.teamAdmin, w.other]) expect(await panelFor(w, u, "user"), u.id).toBeNull();
  });

  it("shows a notify-mode row to the rep and the team admin, the dispute line to the rep only", async () => {
    const w = await repWorld(sql);
    await repRow(w, "notify", true);
    expect(await panelFor(w, w.rep, "user")).toMatchObject({ shadow: false, title: "Rep no-show recorded for Rob Rep", dispute: { open: true }, canClear: false });
    expect(await panelFor(w, w.teamAdmin, "user")).toMatchObject({ shadow: false, dispute: null, canClear: false, canKeep: false });
    expect(await panelFor(w, w.other, "user")).toBeNull();
    expect(JSON.stringify(await panelFor(w, w.rep, "user"))).not.toMatch(/00T|merchant\.example/);
  });
});

describe("rep no-show check lines", () => {
  it("are admin-only for the Task status; hosts and team admins see nothing", async () => {
    const w = await repWorld(sql);
    const id = await repRow(w, "notify");
    await sql`
      insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, evidence)
      values (${w.bookingId}, 1, ${w.due}, ${w.due}, ${w.rep.id}, 'notify', 'rep_no_show', ${sql.json({ statusDetail: "Meeting Booked", ownerAtStartMatches: true })})
    `;
    await sql`
      insert into app.jobs (kind, payload, idempotency_key, booking_id, status, result)
      values ('sf_rep_no_show_task', ${sql.json({ bookingId: w.bookingId, noShowId: id, action: "create" })}, 'k1', ${w.bookingId}, 'succeeded',
              ${sql.json({ action: "create", noShowId: id, status: "created", reason: null, taskId: TASK_SF, replayed: false })})
    `;
    expect(await linesFor(w, w.admin)).toMatchObject({ attempt: 1, outcome: "rep_no_show", mode: "notify", task: "Written on the Lead", evidence: { statusDetail: "Meeting Booked" } });
    expect(JSON.stringify(await linesFor(w, w.admin))).not.toContain(TASK_SF);
    expect(await linesFor(w, w.manager)).toMatchObject({ outcome: "rep_no_show", task: null });
    for (const u of [w.rep, w.teamAdmin]) expect(await linesFor(w, u)).toBeNull();
  });
});

describe("Clear and Keep actions", () => {
  it("let an admin clear with a reason", async () => {
    const w = await repWorld(sql);
    await repRow(w, "notify");
    current.user = sessionOf(w.admin, "admin", "Ada Admin");
    const res = await clearRepNoShowAction(IDLE, form({ bookingId: w.bookingId, reason: "Meeting took place" }));
    expect(res).toMatchObject({ status: "success" });
    expect(await sql`select undo_reason from app.booking_no_shows`).toEqual([{ undo_reason: "Meeting took place" }]);
    const [entry] = await sql`select action, actor_user_id, ip_hash is not null as hashed from app.audit_log`;
    expect(entry).toEqual({ action: "booking.rep_no_show_clear", actor_user_id: w.admin.id, hashed: true });
  });

  it("refuse other roles, an admin signed in as the host, and short reasons", async () => {
    const w = await repWorld(sql);
    await repRow(w, "notify", true);
    for (const user of [sessionOf(w.manager, "manager"), sessionOf(w.rep, "user"), sessionOf(w.teamAdmin, "user")]) {
      current.user = user;
      expect(await clearRepNoShowAction(IDLE, form({ bookingId: w.bookingId, reason: "Meeting took place" }))).toMatchObject({ status: "error" });
      expect(await keepRepNoShowAction(IDLE, form({ bookingId: w.bookingId }))).toMatchObject({ status: "error" });
    }
    current.user = sessionOf(w.rep, "user", "Rob Rep", { id: w.admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + 3_600_000) });
    expect(await clearRepNoShowAction(IDLE, form({ bookingId: w.bookingId, reason: "Meeting took place" }))).toMatchObject({ status: "error" });
    current.user = sessionOf(w.admin, "admin");
    expect(await clearRepNoShowAction(IDLE, form({ bookingId: w.bookingId, reason: "ok" }))).toMatchObject({ status: "error", fieldErrors: { reason: expect.any(String) } });
    expect(await sql`select undone_at, dispute_closed_at from app.booking_no_shows`).toEqual([{ undone_at: null, dispute_closed_at: null }]);
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });

  it("let an admin keep a disputed record with an optional note", async () => {
    const w = await repWorld(sql);
    await repRow(w, "record");
    current.user = sessionOf(w.admin, "admin");
    expect(await keepRepNoShowAction(IDLE, form({ bookingId: w.bookingId }))).toMatchObject({ status: "error", message: expect.stringMatching(/dispute/) });
    await sql`update app.booking_no_shows set disputed_at = now(), disputed_by = ${w.rep.id}`;
    expect(await keepRepNoShowAction(IDLE, form({ bookingId: w.bookingId, note: "Checked the call log" }))).toMatchObject({ status: "success" });
    const [entry] = await sql`select action, after from app.audit_log`;
    expect(entry).toMatchObject({ action: "rep_no_show.keep", after: { note: "Checked the call log" } });
  });
});
