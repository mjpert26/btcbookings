import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { retrySfJob, retrySfJobs, SfJobRetryError } from "@/server/salesforce/sf-jobs";

/** app.retry_sf_job and app.retry_sf_jobs (migration 20261209120500) through their TS wrappers (sf-jobs.ts). */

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

const HOUR = 3_600_000;

async function setup() {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const host = await makeUser(sql);
  const et = await makeIndividualEventType(sql, host.id);
  const booking = (startH: number, status: "confirmed" | "cancelled" = "confirmed") =>
    makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + startH * HOUR), end: new Date(Date.now() + (startH + 0.5) * HOUR), status });
  return { admin, manager, host, booking };
}

async function job(kind: string, payload: Record<string, unknown>, bookingId: string | null, status = "dead", createdAt: Date = new Date()): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, booking_id, status, attempts, max_attempts, created_at)
    values (${kind}, ${sql.json(payload as never)}, ${bookingId}, ${status}, 8, 8, ${createdAt})
    returning id
  `;
  return j.id;
}


describe("retrySfJob", () => {
  it("retries a dead owner sync of a live booking and audits it", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24);
    const id = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b);
    const r = await retrySfJob(admin.id, id);
    expect(r).toMatchObject({ id, kind: "sf_lead_owner_sync", bookingId: b, status: "pending", prevStatus: "dead", attempts: 8, maxAttempts: 16 });
    const [audit] = await sql`select action, entity_type, entity_id, actor_user_id, after from app.audit_log`;
    expect(audit).toMatchObject({ action: "sf_job.retry", entity_type: "sf_job", entity_id: id, actor_user_id: admin.id });
    expect(audit.after).toMatchObject({ kind: "sf_lead_owner_sync", status: "pending" });
  });

  it("refuses an owner sync for a booking that is no longer live", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24, "cancelled");
    const id = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b);
    await expect(retrySfJob(admin.id, id)).rejects.toMatchObject({ code: "refused" });
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });

  it("refuses a Task create for a cleared record but retries its clear", async () => {
    const { admin, host, booking } = await setup();
    const b = await booking(-1);
    const [n] = await sql<{ id: string }[]>`
      insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by_role)
      values (${b}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), 'admin') returning id
    `;
    const create = await job("sf_rep_no_show_task", { bookingId: b, noShowId: n.id, action: "create" }, b);
    const clearJob = await job("sf_rep_no_show_task", { bookingId: b, noShowId: n.id, action: "clear" }, b, "failed");
    await expect(retrySfJob(admin.id, create)).rejects.toMatchObject({ code: "refused" });
    expect(await retrySfJob(admin.id, clearJob)).toMatchObject({ status: "pending", prevStatus: "failed" });
  });

  it("sets an error check back to pending and refuses a decided one; checks get 12 attempts", async () => {
    const { admin, booking } = await setup();
    const b = await booking(-2);
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at, outcome, reason) values (${b}, 1, now(), 'error', 'n8n_unreachable'), (${b}, 2, now(), 'held', 'status_changed')`;
    const first = await job("rep_no_show_check", { bookingId: b, attempt: 1 }, b);
    const second = await job("rep_no_show_check", { bookingId: b, attempt: 2 }, b);
    expect(await retrySfJob(admin.id, first)).toMatchObject({ status: "pending", maxAttempts: 20 });
    const [check] = await sql`select outcome, reason, checked_at from app.rep_no_show_checks where attempt = 1`;
    expect(check).toEqual({ outcome: "pending", reason: null, checked_at: null });
    await expect(retrySfJob(admin.id, second)).rejects.toMatchObject({ code: "refused" });
  });

  it("retries a dead lead job through retry_sf_lead_job", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24);
    await sql`update app.bookings set sf_lead_status = 'failed' where id = ${b}`;
    const id = await job("sf_lead_create", { bookingId: b }, b);
    expect(await retrySfJob(admin.id, id)).toMatchObject({ kind: "sf_lead_create", status: "pending", prevStatus: "dead" });
    const [bk] = await sql`select sf_lead_status from app.bookings where id = ${b}`;
    expect(bk.sf_lead_status).toBe("pending");
  });

  it("refuses non-admins, running jobs and other kinds", async () => {
    const { admin, manager, booking } = await setup();
    const b = await booking(24);
    const running = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b, "running");
    const email = await job("email_send", { bookingId: b }, b);
    await expect(retrySfJob(manager.id, running)).rejects.toMatchObject({ code: "not_found" });
    await expect(retrySfJob(admin.id, running)).rejects.toMatchObject({ code: "refused" });
    await expect(retrySfJob(admin.id, email)).rejects.toBeInstanceOf(SfJobRetryError);
  });

  it("answers not found for an id that is not a uuid", async () => {
    const { admin } = await setup();
    for (const id of ["not-a-uuid", "", "1; select 1"]) {
      const err = await retrySfJob(admin.id, id).catch((e: unknown) => e);
      expect(err, id).toBeInstanceOf(SfJobRetryError);
      expect(err, id).toMatchObject({ code: "not_found" });
    }
  });
});

describe("retrySfJobs", () => {
  it("retries dead jobs of one kind in the range, counting refusals", async () => {
    const { admin, booking } = await setup();
    const live = await booking(24);
    const cancelled = await booking(24, "cancelled");
    const inRange = new Date(Date.now() - 2 * HOUR);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "swap", requestId: live }, live, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "resync", requestId: cancelled }, live, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: cancelled, trigger: "swap", requestId: cancelled }, cancelled, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "swap", requestId: admin.id }, live, "dead", new Date(Date.now() - 48 * HOUR));
    await job("rep_no_show_followup", { bookingId: live, checkId: live }, live, "dead", inRange);

    const r = await retrySfJobs(admin.id, { kind: "sf_lead_owner_sync", from: new Date(Date.now() - 24 * HOUR), to: new Date() });
    expect(r).toEqual({ retried: 2, refused: 1 });
    const statuses = await sql<{ kind: string; status: string }[]>`select kind, status::text as status from app.jobs order by kind, status`;
    expect(statuses.filter((s) => s.status === "pending")).toHaveLength(2);
    const [audit] = await sql`select action, entity_id, after from app.audit_log`;
    expect(audit).toMatchObject({ action: "sf_job.retry_bulk", entity_id: "sf_lead_owner_sync" });
    expect(audit.after).toMatchObject({ kind: "sf_lead_owner_sync", retried: 2, refused: 1 });
  });

  it("refuses non-admins and an empty range", async () => {
    const { admin, manager } = await setup();
    await expect(retrySfJobs(manager.id, { kind: "rep_no_show_check", from: new Date(0), to: new Date() })).rejects.toMatchObject({ code: "forbidden" });
    await expect(retrySfJobs(admin.id, { kind: "rep_no_show_check", from: new Date(), to: new Date(0) })).rejects.toMatchObject({ code: "invalid" });
  });

  it("refuses dates that are not valid", async () => {
    const { admin } = await setup();
    const bad = [
      { from: new Date("garbled"), to: new Date() },
      { from: new Date(0), to: new Date(Number.NaN) },
      { from: "2026-12-01" as unknown as Date, to: new Date() },
    ];
    for (const range of bad) {
      const err = await retrySfJobs(admin.id, { kind: "rep_no_show_check", ...range }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SfJobRetryError);
      expect(err).toMatchObject({ code: "invalid" });
    }
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });
});
