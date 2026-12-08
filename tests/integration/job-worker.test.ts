import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { enqueue, KIND_MAX_ATTEMPTS, maxAttemptsFor } from "@/server/jobs/queue";
import { LOCK_SECONDS, runJobs, WORKER_STOPPED_ERROR } from "@/server/jobs/worker";
import { mainWorkerKinds } from "@/server/jobs/registry";
import { DELTA_JOB_KINDS } from "@/server/jobs/kinds";
import type { JobRow } from "@/server/jobs/types";
import { GET as remindersCron } from "@/app/api/cron/reminders/route";
import { GET as maintenanceCron } from "@/app/api/cron/maintenance/route";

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

const cronReq = (path: string) =>
  new Request(`http://localhost:3000${path}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000);

describe("job worker order and deadline", () => {
  it("runs ready jobs in run_at order, whatever order they were inserted in", async () => {
    // Inserted newest first, so physical order and run_at order differ.
    for (let i = 0; i < 12; i++) await enqueue(sql, { kind: "order", payload: { i }, runAt: ago(10 + i) });
    const ran: number[] = [];
    const report = await runJobs({ order: async (j) => void ran.push(j.payload.i as number) }, { sql, deadlineMs: 5000 });
    expect(report).toMatchObject({ claimed: 12, succeeded: 12 });
    expect(ran).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  });

  it("runs jobs enqueued in one transaction without runAt in enqueue order", async () => {
    await sql.begin(async (tx) => {
      for (const name of ["upsert", "email", "reminder", "notice"]) await enqueue(tx, { kind: "seq", payload: { name } });
    });
    const ran: string[] = [];
    await runJobs({ seq: async (j) => void ran.push(j.payload.name as string) }, { sql, deadlineMs: 5000 });
    expect(ran).toEqual(["upsert", "email", "reminder", "notice"]);
  });

  it("checks the deadline before each job and leaves the jobs it did not start untouched", async () => {
    for (let i = 0; i < 6; i++) await enqueue(sql, { kind: "slow", payload: { i }, runAt: ago(60 - i) });
    const ran: number[] = [];
    const slow = async (j: JobRow) => {
      ran.push(j.payload.i as number);
      await new Promise((r) => setTimeout(r, 250));
    };
    const report = await runJobs({ slow }, { sql, deadlineMs: 400 });
    // Jobs start at about 0 ms and 250 ms; the third would start after the deadline.
    expect(report.claimed).toBe(2);
    expect(ran).toEqual([0, 1]);
    const rest = await sql`
      select status, attempts, locked_until from app.jobs where kind = 'slow' and status <> 'succeeded' order by run_at
    `;
    expect(rest).toHaveLength(4);
    for (const r of rest) expect(r).toEqual({ status: "pending", attempts: 0, locked_until: null });
  });

  it("locks a claimed job for LOCK_SECONDS, longer than the 60-second cron limit", async () => {
    expect(LOCK_SECONDS).toBeGreaterThan(60);
    expect(LOCK_SECONDS).toBeLessThanOrEqual(120);
    const id = await enqueue(sql, { kind: "lock", payload: {} });
    let lockedFor = 0;
    await runJobs(
      {
        lock: async () => {
          const [row] = await sql<{ secs: number }[]>`
            select extract(epoch from locked_until - now())::float8 as secs from app.jobs where id = ${id}
          `;
          lockedFor = row.secs;
        },
      },
      { sql, deadlineMs: 5000 },
    );
    expect(lockedFor).toBeGreaterThan(LOCK_SECONDS - 5);
    expect(lockedFor).toBeLessThanOrEqual(LOCK_SECONDS);
  });
});

describe("stale running jobs", () => {
  async function staleJob(attempts: number, maxAttempts: number) {
    const id = await enqueue(sql, { kind: "stale", payload: {}, maxAttempts });
    await sql`
      update app.jobs set status = 'running', attempts = ${attempts}, locked_until = now() - interval '1 second', run_at = now() - interval '5 minutes'
      where id = ${id}
    `;
    return id!;
  }

  it("marks a job dead instead of running it again when its final attempt was cut off", async () => {
    const id = await staleJob(3, 3);
    let calls = 0;
    const report = await runJobs({ stale: async () => void calls++ }, { sql, deadlineMs: 5000 });
    expect(calls).toBe(0);
    expect(report).toMatchObject({ claimed: 1, dead: 1, succeeded: 0 });
    const [job] = await sql`select status, attempts, locked_until, last_error from app.jobs where id = ${id}`;
    expect(job).toEqual({ status: "dead", attempts: 3, locked_until: null, last_error: WORKER_STOPPED_ERROR });
    const attempts = await sql`select attempt_no, error from app.job_attempts where job_id = ${id}`;
    expect(attempts).toEqual([{ attempt_no: 3, error: WORKER_STOPPED_ERROR }]);
    const [logged] = await sql`select source, route, context from app.error_log`;
    expect(logged).toMatchObject({ source: "job", route: "stale", context: { outcome: "dead", attempt: 3, maxAttempts: 3 } });
  });

  it("runs a stale job again while it has attempts left and records the cut-off attempt", async () => {
    const id = await staleJob(1, 3);
    let calls = 0;
    const report = await runJobs({ stale: async () => void calls++ }, { sql, deadlineMs: 5000 });
    expect(calls).toBe(1);
    expect(report).toMatchObject({ claimed: 1, succeeded: 1 });
    const [job] = await sql`select status, attempts from app.jobs where id = ${id}`;
    expect(job).toEqual({ status: "succeeded", attempts: 2 });
    const attempts = await sql`select attempt_no, error from app.job_attempts where job_id = ${id} order by attempt_no`;
    expect(attempts).toEqual([
      { attempt_no: 1, error: WORKER_STOPPED_ERROR },
      { attempt_no: 2, error: null },
    ]);
  });

  it("does not claim a running job whose lock has not expired", async () => {
    const id = await staleJob(1, 3);
    await sql`update app.jobs set locked_until = now() + interval '1 minute' where id = ${id}`;
    const report = await runJobs({ stale: async () => {} }, { sql, deadlineMs: 2000 });
    expect(report.claimed).toBe(0);
  });
});

describe("worker kinds and attempts", () => {
  it("keeps graph_delta_sync and the Salesforce lane kinds out of the main worker", () => {
    expect(DELTA_JOB_KINDS).toEqual(["graph_delta_sync"]);
    expect(mainWorkerKinds).not.toContain("graph_delta_sync");
    for (const kind of ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"]) {
      expect(mainWorkerKinds).not.toContain(kind);
    }
    for (const kind of ["graph_event_upsert", "graph_event_delete", "graph_subscription_ensure", "email_send", "webhook_deliver"]) {
      expect(mainWorkerKinds).toContain(kind);
    }
  });

  it("uses the per-kind max_attempts unless the caller sets one", async () => {
    expect(KIND_MAX_ATTEMPTS).toMatchObject({ graph_event_upsert: 14, graph_event_delete: 14, graph_delta_sync: 3 });
    expect(maxAttemptsFor("email_send")).toBe(8);
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId: randomUUID() }, idempotencyKey: "a" });
    await enqueue(sql, { kind: "graph_delta_sync", payload: { userId: randomUUID() }, idempotencyKey: "b" });
    await enqueue(sql, { kind: "email_send", payload: {}, idempotencyKey: "c" });
    await enqueue(sql, { kind: "sms_send", payload: {}, idempotencyKey: "d", maxAttempts: 5 });
    const rows = await sql`select kind, max_attempts from app.jobs order by kind`;
    expect(rows).toEqual([
      { kind: "email_send", max_attempts: 8 },
      { kind: "graph_delta_sync", max_attempts: 3 },
      { kind: "graph_event_upsert", max_attempts: 14 },
      { kind: "sms_send", max_attempts: 5 },
    ]);
  });
});

describe("reminders cron", () => {
  it("runs the reminder kinds one at a time in run_at order", async () => {
    // Emails for unknown bookings succeed as skipped without any outbound call.
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push((await enqueue(sql, { kind: "email_send", payload: { template: "booking_reminder", bookingId: randomUUID(), recipient: "invitee", offsetMin: 60 }, runAt: ago(10 + i) }))!);
    }
    const other = await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId: randomUUID() } });
    const res = await remindersCron(cronReq("/api/cron/reminders"));
    expect(await res.json()).toMatchObject({ claimed: 5, succeeded: 5 });
    const order = await sql<{ job_id: string }[]>`select job_id from app.job_attempts order by created_at, id`;
    expect(order.map((r) => r.job_id)).toEqual([...ids].reverse());
    const [upsert] = await sql`select status from app.jobs where id = ${other}`;
    expect(upsert.status).toBe("pending");
  });
});

describe("maintenance retention", () => {
  it("keeps succeeded delta syncs for 7 days and other succeeded jobs for 90", async () => {
    // Inserted with an old updated_at directly (the jobs_touch trigger only runs on update).
    const insert = async (kind: string, status: string, days: number) => {
      const [r] = await sql<{ id: string }[]>`
        insert into app.jobs (kind, payload, status, updated_at)
        values (${kind}, '{}', ${status}, now() - make_interval(days => ${days}))
        returning id
      `;
      return r.id;
    };
    const oldDelta = await insert("graph_delta_sync", "succeeded", 8);
    const recentDelta = await insert("graph_delta_sync", "succeeded", 6);
    const deadDelta = await insert("graph_delta_sync", "dead", 30);
    const otherKind = await insert("graph_event_upsert", "succeeded", 30);
    const veryOld = await insert("graph_event_upsert", "succeeded", 91);
    expect((await maintenanceCron(cronReq("/api/cron/maintenance"))).status).toBe(200);
    const left = (await sql<{ id: string }[]>`select id from app.jobs`).map((r) => r.id).sort();
    expect(left).toEqual([recentDelta, deadDelta, otherKind].sort());
    expect(left).not.toContain(oldDelta);
    expect(left).not.toContain(veryOld);
  });
});

describe("migrations", () => {
  it("indexes expired locks and waiting delta jobs, and drops the old reschedule lookup index", async () => {
    const rows = await sql<{ indexname: string; indexdef: string }[]>`
      select indexname, indexdef from pg_indexes where schemaname = 'app'
        and indexname in ('jobs_running_lock_idx', 'jobs_delta_open_idx', 'audit_log_rescheduled_to_idx')
      order by indexname
    `;
    expect(rows.map((r) => r.indexname)).toEqual(["jobs_delta_open_idx", "jobs_running_lock_idx"]);
    expect(rows[1].indexdef).toMatch(/\(locked_until\) WHERE \(status = 'running'::app\.job_status\)/);
  });
});
