import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { leadJob, ownerSyncBooking, ownerSyncJob } from "../helpers/owner-sync-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { ForbiddenError, listSfJobs, ownerChangesNotApplied, sfJobCounts } from "@/server/salesforce/admin";

/** Admin > Salesforce jobs for every lane kind (spec section 7, 3.3): listing and counts. */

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

async function setJob(id: string, status: string, result: Record<string, unknown> | null = null, updatedAt?: Date) {
  await sql`update app.jobs set status = ${status}, result = ${result ? sql.json(result as never) : null} where id = ${id}`;
  if (updatedAt) {
    // Without the triggers, which would set updated_at to now().
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update app.jobs set updated_at = ${updatedAt} where id = ${id}`;
    });
  }
}

const skipped = (reason: string) => ({ trigger: "swap", requestId: "r", status: "skipped", reason, taskMoved: 0 });

describe("listSfJobs", () => {
  it("lists the jobs of every lane kind, filtered by kind, status and booking, with their attempts", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const other = await ownerSyncBooking(sql);
    const lead = await leadJob(sql, f.bookingId, "dead", { createdAt: new Date(Date.now() - 60_000) });
    const owner = await ownerSyncJob(sql, f.bookingId);
    await setJob(owner, "succeeded", skipped("hot_lead"));
    const otherOwner = await ownerSyncJob(sql, other.bookingId);
    await sql`insert into app.job_attempts (job_id, attempt_no, response_code, error) values (${owner}, 1, 200, null)`;
    await sql`
      insert into app.jobs (kind, payload, booking_id, status, idempotency_key)
      values ('rep_no_show_check', ${sql.json({ bookingId: f.bookingId, attempt: 1 })}, ${f.bookingId}, 'failed', 'check-1')
    `;
    await sql`insert into app.jobs (kind, payload, booking_id) values ('email_send', ${sql.json({ bookingId: f.bookingId })}, ${f.bookingId})`;

    const all = await listSfJobs(admin, {});
    expect(all.map((j) => j.kind).sort()).toEqual(["rep_no_show_check", "sf_lead_create", "sf_lead_owner_sync", "sf_lead_owner_sync"]);
    const ownerJobs = await listSfJobs(admin, { kind: ["sf_lead_owner_sync"], bookingId: f.bookingId });
    expect(ownerJobs).toHaveLength(1);
    expect(ownerJobs[0]).toMatchObject({
      id: owner,
      kind: "sf_lead_owner_sync",
      bookingId: f.bookingId,
      eventTypeId: f.eventTypeId,
      status: "succeeded",
      trigger: "swap",
      result: skipped("hot_lead"),
      attemptLog: [expect.objectContaining({ attemptNo: 1, responseCode: 200 })],
    });
    expect((await listSfJobs(admin, { status: ["dead"] })).map((j) => j.id)).toEqual([lead]);
    expect((await listSfJobs(admin, { kind: ["sf_lead_owner_sync"] })).map((j) => j.id).sort()).toEqual([owner, otherOwner].sort());
  });

  it("is for admins only", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const f = await ownerSyncBooking(sql);
    await ownerSyncJob(sql, f.bookingId);
    await expect(listSfJobs(manager, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listSfJobs(f.host, {})).rejects.toBeInstanceOf(ForbiddenError);
    // The view follows the jobs' row-level security.
    expect(await withUser(manager.id, (tx) => tx`select * from app.sf_jobs`)).toHaveLength(0);
  });
});

describe("Salesforce job counts", () => {
  it("counts dead, failed and waiting jobs per kind", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    await leadJob(sql, f.bookingId, "dead");
    await leadJob(sql, f.bookingId, "failed");
    const a = await ownerSyncJob(sql, f.bookingId);
    const b = await ownerSyncJob(sql, f.bookingId);
    await ownerSyncJob(sql, f.bookingId);
    await setJob(a, "dead");
    await setJob(b, "failed");
    const counts = await sfJobCounts(admin);
    expect(counts.byKind).toEqual([
      { kind: "sf_lead_create", dead: 1, failed: 1, waiting: 0 },
      { kind: "sf_lead_owner_sync", dead: 1, failed: 1, waiting: 1 },
      { kind: "rep_no_show_check", dead: 0, failed: 0, waiting: 0 },
      { kind: "rep_no_show_followup", dead: 0, failed: 0, waiting: 0 },
      { kind: "sf_rep_no_show_task", dead: 0, failed: 0, waiting: 0 },
    ]);
    await expect(sfJobCounts(f.host)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("counts owner changes Salesforce did not apply in the last 7 days, by reason", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const jobs = await Promise.all(Array.from({ length: 6 }, () => ownerSyncJob(sql, f.bookingId)));
    await setJob(jobs[0], "succeeded", skipped("owner_changed_elsewhere"));
    await setJob(jobs[1], "succeeded", skipped("owner_changed_elsewhere"));
    await setJob(jobs[2], "succeeded", skipped("hot_lead"));
    // Older than 7 days, a run-time skip and an applied change are not counted.
    await setJob(jobs[3], "succeeded", skipped("parking_owner"), new Date(Date.now() - 8 * 86_400_000));
    await setJob(jobs[4], "succeeded", skipped("superseded"));
    await setJob(jobs[5], "succeeded", { trigger: "swap", status: "updated", reason: null });

    const n = await withUser(admin.id, (tx) => ownerChangesNotApplied(tx));
    expect(n).toEqual({
      total: 3,
      byReason: [
        { reason: "owner_changed_elsewhere", count: 2 },
        { reason: "hot_lead", count: 1 },
      ],
    });
    expect((await sfJobCounts(admin)).ownerNotApplied).toEqual(n);
  });
});
