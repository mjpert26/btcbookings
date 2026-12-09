import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";
import { runJobs } from "@/server/jobs/worker";
import { enqueueRepNoShowTask } from "@/server/no-shows/job-enqueue";
import { createRepNoShowTaskHandlers } from "@/server/salesforce/no-show-task";
import { blockNetwork, fakeN8n, LEAD, REP_SF, repWorld, resetSwitches, setMode, TASK_SF, type FakeN8n, type RepWorld } from "./rep-no-show-fixtures";

/**
 * sf_rep_no_show_task (spec 6.4, 6.5 and 8.5): the create action skips cleared records on its first
 * attempt, honours REP_NO_SHOW_MODE and REP_NO_SHOW_SF_TASK at run time and stores the Task Id; the clear action waits for an open create job and then
 * renames the Task. Create and clear in either order leave no uncleared Task.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetSwitches();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetSwitches();
  blockNetwork();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSwitches();
});

async function notifyRow(w: RepWorld, mode: "record" | "notify" = "notify"): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode})
    returning id
  `;
  return r.id;
}

const run = (n8n: FakeN8n | null, maxJobs = 1) => runJobs(createRepNoShowTaskHandlers({ sql, fetch: n8n?.fetch }), { sql, kinds: ["sf_rep_no_show_task"], maxJobs });
const taskJobs = () =>
  sql<{ id: string; status: string; payload: Record<string, unknown>; result: Record<string, unknown> | null; run_at: Date; idempotency_key: string; max_attempts: number }[]>`
    select id, status::text as status, payload, result, run_at, idempotency_key, max_attempts from app.jobs where kind = 'sf_rep_no_show_task' order by created_at
  `;
const taskId = async (id: string) => (await sql<{ sf_task_id: string | null }[]>`select sf_task_id from app.booking_no_shows where id = ${id}`)[0].sf_task_id;
const clear = (w: RepWorld) => withUser(w.admin.id, (tx) => tx`select * from app.clear_rep_no_show(${w.bookingId}, 'Meeting took place')`);

const answers = {
  created: (body: Record<string, unknown>) => ({
    json: { status: body.action === "create_task" ? "created" : "cleared", action: body.action, leadId: LEAD, taskId: TASK_SF, cleared: false, retryable: false, problems: [] },
  }),
};

describe("create", () => {
  it("writes the Task on the Lead for the rep and stores its Id", async () => {
    const w = await repWorld(sql);
    await sql`insert into app.salesforce_user_links (user_id, sf_user_id) values (${w.rep.id}, ${REP_SF})`;
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    const n8n = fakeN8n(answers.created);
    await run(n8n);

    expect(n8n.calls.map((c) => c.body)).toEqual([
      {
        source: "btc-scheduler",
        contract: 1,
        action: "create_task",
        idempotencyKey: `${w.bookingId}:sf_task:rep_no_show:${id}`,
        bookingId: w.bookingId,
        leadId: LEAD,
        kind: "rep_no_show",
        owner: { email: w.rep.email.toLowerCase(), sfUserId: REP_SF },
        meeting: {
          startUtc: w.start.toISOString().replace(/\.\d{3}Z$/, "Z"),
          endUtc: w.end.toISOString().replace(/\.\d{3}Z$/, "Z"),
          timezone: "America/Chicago",
        },
      },
    ]);
    expect(await taskId(id)).toBe(TASK_SF);
    const [job] = await taskJobs();
    expect(job).toMatchObject({ status: "succeeded", result: { action: "create", noShowId: id, status: "created", reason: null, taskId: TASK_SF, replayed: false } });
  });

  it("stores an existing Task and records skipped: converted_lead without one", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    await run(fakeN8n(() => ({ json: { status: "existing", action: "create_task", leadId: LEAD, taskId: TASK_SF, cleared: true, replayed: true, problems: [] } })));
    expect(await taskId(id)).toBe(TASK_SF);
    expect((await taskJobs())[0].result).toMatchObject({ status: "existing", taskId: TASK_SF, replayed: true });

    const v = await repWorld(sql, { startH: -5 });
    const other = await notifyRow(v);
    await enqueueRepNoShowTask(sql, { bookingId: v.bookingId, noShowId: other, action: "create" });
    await run(fakeN8n(() => ({ json: { status: "skipped", action: "create_task", leadId: LEAD, reason: "converted_lead", taskId: null, problems: [] } })));
    expect(await taskId(other)).toBeNull();
    expect((await taskJobs())[1].result).toMatchObject({ action: "create", status: "skipped", reason: "converted_lead", taskId: null });
  });

  it("does not call n8n for a cleared record, a record-mode row or while REP_NO_SHOW_SF_TASK is off", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'admin' where id = ${id}`;
    const n8n = fakeN8n(answers.created);
    await run(n8n);
    expect((await taskJobs())[0].result).toMatchObject({ status: "skipped", reason: "cleared", taskId: null });

    const v = await repWorld(sql, { startH: -5 });
    const shadow = await notifyRow(v, "record");
    await enqueueRepNoShowTask(sql, { bookingId: v.bookingId, noShowId: shadow, action: "create" });
    await run(n8n);
    expect((await taskJobs())[1].result).toMatchObject({ status: "skipped", reason: "no_task" });

    const x = await repWorld(sql, { startH: -8 });
    const off = await notifyRow(x);
    await enqueueRepNoShowTask(sql, { bookingId: x.bookingId, noShowId: off, action: "create" });
    setMode("notify", { REP_NO_SHOW_SF_TASK: "off" });
    await run(n8n);
    expect((await taskJobs())[2].result).toMatchObject({ status: "skipped", reason: "no_task" });
    expect(n8n.calls).toHaveLength(0);
  });

  it("skips a queued create once REP_NO_SHOW_MODE is no longer notify when the job runs", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    setMode("record");
    const n8n = fakeN8n(answers.created);
    await run(n8n);
    expect((await taskJobs())[0].result).toMatchObject({ status: "skipped", reason: "no_task", taskId: null });

    const v = await repWorld(sql, { startH: -5 });
    const other = await notifyRow(v);
    await enqueueRepNoShowTask(sql, { bookingId: v.bookingId, noShowId: other, action: "create" });
    setMode("off");
    await run(n8n);
    expect((await taskJobs())[1].result).toMatchObject({ status: "skipped", reason: "no_task", taskId: null });
    expect(n8n.calls).toHaveLength(0);
    expect(await taskId(id)).toBeNull();
  });

  it("retries transient failures and stops on a permanent one", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    await run(fakeN8n(() => ({ status: 503, json: { status: "error", error: "down", retryable: true } })));
    expect((await taskJobs())[0].status).toBe("failed");
    await sql`update app.jobs set run_at = now() where kind = 'sf_rep_no_show_task'`;
    await run(fakeN8n(() => ({ status: 422, json: { status: "error", error: "bad", retryable: false } })));
    expect((await taskJobs())[0].status).toBe("dead");
    expect(await taskId(id)).toBeNull();
  });
});

describe("clear", () => {
  it("renames the Task after an admin clears the record (create, then clear)", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    const n8n = fakeN8n(answers.created);
    await run(n8n);
    await clear(w);
    const [, clearJob] = await taskJobs();
    expect(clearJob).toMatchObject({ idempotency_key: `${w.bookingId}:sf_task:rep_no_show_clear:${id}`, max_attempts: 8, payload: { action: "clear" } });
    await run(n8n);
    expect(n8n.calls.map((c) => c.body.action)).toEqual(["create_task", "clear_task"]);
    expect(n8n.calls[1].body).toMatchObject({ idempotencyKey: `${w.bookingId}:sf_task:rep_no_show_clear:${id}`, kind: "rep_no_show", taskId: TASK_SF, leadId: LEAD });
    expect((await taskJobs())[1].result).toMatchObject({ action: "clear", noShowId: id, status: "cleared", taskId: TASK_SF });
  });

  it("waits for an open create job, then finds no Task (clear, then create)", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    // The create job is in a retry backoff when the admin clears.
    await sql`update app.jobs set status = 'failed', run_at = now() + interval '10 minutes' where kind = 'sf_rep_no_show_task'`;
    await clear(w);
    const n8n = fakeN8n(answers.created);
    await run(n8n);
    const [create, clearJob] = await taskJobs();
    expect(clearJob.status).toBe("pending");
    expect(clearJob.run_at.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);

    await sql`update app.jobs set run_at = now() - interval '1 second' where id = ${create.id}`;
    await run(n8n);
    await sql`update app.jobs set run_at = now() where id = ${clearJob.id}`;
    await run(n8n);
    const [c1, c2] = await taskJobs();
    expect(c1.result).toMatchObject({ status: "skipped", reason: "cleared" });
    expect(c2.result).toMatchObject({ status: "skipped", reason: "no_task" });
    expect(n8n.calls).toHaveLength(0);
  });

  it("clears a Task an earlier timed-out create attempt wrote (create times out, clear, create retry)", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    // n8n wrote the Task, but the app saw a 503.
    await run(fakeN8n(() => ({ status: 503, json: { status: "error", error: "down", retryable: true } })));
    const [create] = await taskJobs();
    expect(create.status).toBe("failed");
    expect(await taskId(id)).toBeNull();

    await clear(w);
    const n8n = fakeN8n((body) =>
      body.action === "create_task"
        ? { json: { status: "existing", action: "create_task", leadId: LEAD, taskId: TASK_SF, cleared: false, replayed: true, problems: [] } }
        : answers.created(body),
    );
    await sql`update app.jobs set run_at = now() - interval '1 second' where id = ${create.id}`;
    await run(n8n);
    expect(await taskId(id)).toBe(TASK_SF);
    expect((await taskJobs())[0].result).toMatchObject({ status: "existing", taskId: TASK_SF, replayed: true });

    await sql`update app.jobs set run_at = now() where kind = 'sf_rep_no_show_task' and status = 'pending'`;
    await run(n8n);
    expect(n8n.calls.map((c) => c.body.action)).toEqual(["create_task", "clear_task"]);
    expect((await taskJobs())[1].result).toMatchObject({ action: "clear", status: "cleared", taskId: TASK_SF });
  });

  it("clears a Task written while the record was being cleared", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    const n8n = fakeN8n(async (body) => {
      if (body.action === "create_task") await clear(w);
      return answers.created(body);
    });
    await run(n8n);
    expect(await taskId(id)).toBe(TASK_SF);
    await run(n8n);
    expect(n8n.calls.map((c) => c.body.action)).toEqual(["create_task", "clear_task"]);
  });

  it("records skipped: task_not_found when the Task is gone", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await sql`update app.booking_no_shows set sf_task_id = ${TASK_SF} where id = ${id}`;
    await clear(w);
    await run(fakeN8n(() => ({ json: { status: "skipped", action: "clear_task", leadId: LEAD, reason: "task_not_found", taskId: TASK_SF, problems: [] } })));
    expect((await taskJobs())[0].result).toMatchObject({ action: "clear", status: "skipped", reason: "task_not_found" });
  });

  it("app.retry_sf_job refuses a create job for a cleared record", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await notifyRow(w);
    await enqueueRepNoShowTask(sql, { bookingId: w.bookingId, noShowId: id, action: "create" });
    await sql`update app.jobs set status = 'dead' where kind = 'sf_rep_no_show_task'`;
    await clear(w);
    const [create] = await taskJobs();
    await expect(withUser(w.admin.id, (tx) => tx`select * from app.retry_sf_job(${create.id})`)).rejects.toMatchObject({ code: "55000" });
  });
});
