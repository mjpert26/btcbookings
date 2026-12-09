import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { clearRepNoShow, keepRepNoShow, RepNoShowActionError } from "@/server/no-shows/rep-actions";
import { repWorld, type RepWorld } from "./rep-no-show-fixtures";

/**
 * Clearing and keeping a rep no-show (spec 6.5): admins only (an admin signed in as someone has
 * that person's rights), a reason of 3 to 500 characters to clear, audit by mode in the same
 * transaction, and the Task clear job for notify rows only.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

async function repRow(w: RepWorld, mode: "record" | "notify", disputed = false): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode}, ${disputed ? new Date() : null}, ${disputed ? w.rep.id : null})
    returning id
  `;
  return r.id;
}

const audit = () => sql`select action, entity_type, entity_id, actor_user_id, impersonator_user_id, after from app.audit_log order by created_at`;
const code = async (p: Promise<unknown>) => {
  try {
    await p;
    return "ok";
  } catch (err) {
    if (err instanceof RepNoShowActionError) return err.code;
    throw err;
  }
};

describe("clearRepNoShow", () => {
  it("clears a notify record, audits it on the booking and queues the Task clear", async () => {
    const w = await repWorld(sql);
    const id = await repRow(w, "notify", true);
    const out = await clearRepNoShow(w.admin.id, w.bookingId, "  The meeting took place  ");
    expect(out).toMatchObject({ noShowId: id, mode: "notify" });
    expect(out.taskJobId).toEqual(expect.any(String));

    const [row] = await sql`select undone_by, undone_by_role, undo_reason, dispute_closed_by from app.booking_no_shows where id = ${id}`;
    expect(row).toEqual({ undone_by: w.admin.id, undone_by_role: "admin", undo_reason: "The meeting took place", dispute_closed_by: w.admin.id });
    expect(await audit()).toEqual([
      {
        action: "booking.rep_no_show_clear",
        entity_type: "booking",
        entity_id: w.bookingId,
        actor_user_id: w.admin.id,
        impersonator_user_id: null,
        after: { noShowId: id, userId: w.rep.id, reason: "The meeting took place" },
      },
    ]);
    const [job] = await sql`select payload, idempotency_key from app.jobs where kind = 'sf_rep_no_show_task'`;
    expect(job).toEqual({ payload: { bookingId: w.bookingId, noShowId: id, action: "clear" }, idempotency_key: `${w.bookingId}:sf_task:rep_no_show_clear:${id}` });
    // The rep sees the cleared record and why.
    expect(await withUser(w.rep.id, (tx) => tx`select undo_reason from app.booking_no_shows`)).toEqual([{ undo_reason: "The meeting took place" }]);
  });

  it("clears a record-mode row with an admin-only audit entry and no Task job", async () => {
    const w = await repWorld(sql);
    const id = await repRow(w, "record");
    const out = await clearRepNoShow(w.admin.id, w.bookingId, "Lead was worked by phone");
    expect(out).toEqual({ noShowId: id, mode: "record", taskJobId: null });
    expect(await audit()).toEqual([
      {
        action: "rep_no_show.clear",
        entity_type: "rep_no_show",
        entity_id: id,
        actor_user_id: w.admin.id,
        impersonator_user_id: null,
        after: { bookingId: w.bookingId, userId: w.rep.id, reason: "Lead was worked by phone", mode: "record" },
      },
    ]);
    expect(await sql`select id from app.jobs`).toEqual([]);
    for (const u of [w.rep, w.teamAdmin]) expect(await withUser(u.id, (tx) => tx`select id from app.audit_log`)).toEqual([]);
  });

  it("refuses managers, team admins, the host, other agents and an admin signed in as the host", async () => {
    const w = await repWorld(sql);
    await repRow(w, "notify");
    for (const actor of [w.manager.id, w.teamAdmin.id, w.rep.id, w.other.id, { id: w.rep.id, impersonator: { id: w.admin.id } }]) {
      expect(await code(clearRepNoShow(actor, w.bookingId, "Because I said so"))).toBe("forbidden");
      expect(await code(keepRepNoShow(actor, w.bookingId, null))).toBe("forbidden");
    }
    expect(await sql`select undone_at from app.booking_no_shows`).toEqual([{ undone_at: null }]);
    expect(await audit()).toEqual([]);
  });

  it("lets an admin signed in as another admin clear, recording both", async () => {
    const w = await repWorld(sql);
    const other = await makeUser(sql, { role: "admin" });
    await repRow(w, "notify");
    await clearRepNoShow({ id: other.id, impersonator: { id: w.admin.id } }, w.bookingId, "Checked with the merchant");
    expect(await audit()).toMatchObject([{ action: "booking.rep_no_show_clear", actor_user_id: other.id, impersonator_user_id: w.admin.id }]);
  });

  it("needs a reason of 3 to 500 characters and a recorded rep no-show", async () => {
    const w = await repWorld(sql);
    expect(await code(clearRepNoShow(w.admin.id, w.bookingId, "Meeting took place"))).toBe("not_recorded");
    await repRow(w, "notify");
    expect(await code(clearRepNoShow(w.admin.id, w.bookingId, " ab "))).toBe("invalid_request");
    expect(await code(clearRepNoShow(w.admin.id, w.bookingId, "x".repeat(501)))).toBe("invalid_request");
    await clearRepNoShow(w.admin.id, w.bookingId, "Meeting took place");
    expect(await code(clearRepNoShow(w.admin.id, w.bookingId, "Meeting took place"))).toBe("not_recorded");
    expect(await code(clearRepNoShow(w.admin.id, "00000000-0000-4000-8000-000000000000", "Meeting took place"))).toBe("not_found");
    expect(await code(clearRepNoShow(w.admin.id, "not-a-uuid", "Meeting took place"))).toBe("not_found");
  });
});

describe("keepRepNoShow", () => {
  it("closes an open dispute and keeps the record, audited by mode", async () => {
    const w = await repWorld(sql);
    expect(await code(keepRepNoShow(w.admin.id, w.bookingId, null))).toBe("not_recorded");
    const id = await repRow(w, "notify");
    expect(await code(keepRepNoShow(w.admin.id, w.bookingId, null))).toBe("not_recorded");
    await sql`update app.booking_no_shows set disputed_at = now(), disputed_by = ${w.rep.id} where id = ${id}`;
    expect(await keepRepNoShow(w.admin.id, w.bookingId, " Merchant joined; rep did not ")).toEqual({ noShowId: id, mode: "notify" });
    const [row] = await sql`select undone_at, dispute_closed_by from app.booking_no_shows where id = ${id}`;
    expect(row).toEqual({ undone_at: null, dispute_closed_by: w.admin.id });
    expect(await audit()).toMatchObject([
      { action: "booking.rep_no_show_keep", entity_type: "booking", entity_id: w.bookingId, after: { noShowId: id, userId: w.rep.id, note: "Merchant joined; rep did not" } },
    ]);
    expect(await code(keepRepNoShow(w.admin.id, w.bookingId, "x".repeat(501)))).toBe("invalid_request");

    const v = await repWorld(sql, { startH: -5 });
    const shadow = await repRow(v, "record", true);
    await keepRepNoShow(v.admin.id, v.bookingId, null);
    expect((await audit()).at(-1)).toMatchObject({ action: "rep_no_show.keep", entity_type: "rep_no_show", entity_id: shadow, after: { bookingId: v.bookingId, mode: "record" } });
  });
});
