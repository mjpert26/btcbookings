import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { runJobs } from "@/server/jobs/worker";
import { DeferJobError, PermanentJobError, RetryAfterError, type JobHandler } from "@/server/jobs/types";
import { BREAKER_PAUSE_SECONDS, BREAKER_THRESHOLD, breakerFor, breakerStates } from "@/server/salesforce/circuit-breaker";
import { runSalesforceLane } from "@/server/salesforce/lane";
import { GET } from "@/app/api/cron/salesforce-jobs/route";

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

async function addJob(kind: string): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, idempotency_key, max_attempts)
    values (${kind}, ${sql.json({ bookingId: randomUUID(), attempt: 1 })}, ${randomUUID()}, 8)
    returning id
  `;
  return j.id;
}

async function jobsOf(kind: string) {
  return sql<{ status: string; attempts: number }[]>`select status::text as status, attempts from app.jobs where kind = ${kind} order by created_at, id`;
}

const transient: JobHandler = async () => {
  throw new RetryAfterError("n8n returned HTTP 503", 60);
};
const ok: JobHandler = async () => ({ result: { status: "ok" } });

describe("Salesforce lane", () => {
  it("maps every lane kind to its breaker", () => {
    expect(breakerFor("sf_lead_create")).toBe("n8n_lead_create");
    for (const k of ["sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"]) {
      expect(breakerFor(k)).toBe("n8n_lead_actions");
    }
    expect(breakerFor("email_send")).toBeNull();
  });

  it("is the only worker that claims lane kinds", async () => {
    const id = await addJob("sf_lead_create");
    const report = await runJobs(jobHandlers, { sql, kinds: mainWorkerKinds, deadlineMs: 3000 });
    expect(report.claimed).toBe(0);
    const [job] = await sql`select status::text as status, attempts from app.jobs where id = ${id}`;
    expect(job).toEqual({ status: "pending", attempts: 0 });
  });

  it("opens a breaker after five transient failures and pauses only its own kinds", async () => {
    for (let i = 0; i < BREAKER_THRESHOLD + 2; i++) await addJob("rep_no_show_check");
    await addJob("sf_lead_create");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { rep_no_show_check: transient, sf_lead_create: ok } });

    expect(report.paused).toEqual(["n8n_lead_actions"]);
    expect(report.succeeded).toBe(1);
    const checks = await jobsOf("rep_no_show_check");
    expect(checks.filter((j) => j.status === "failed")).toHaveLength(BREAKER_THRESHOLD);
    // The jobs left while the breaker is open use no attempts.
    expect(checks.filter((j) => j.status === "pending")).toEqual([
      { status: "pending", attempts: 0 },
      { status: "pending", attempts: 0 },
    ]);
    expect(await jobsOf("sf_lead_create")).toEqual([{ status: "succeeded", attempts: 1 }]);

    const states = await breakerStates(sql);
    const actions = states.find((s) => s.name === "n8n_lead_actions")!;
    expect(actions.consecutiveFailures).toBe(BREAKER_THRESHOLD);
    const pauseMs = actions.openUntil!.getTime() - Date.now();
    expect(pauseMs).toBeGreaterThan((BREAKER_PAUSE_SECONDS - 30) * 1000);
    expect(pauseMs).toBeLessThanOrEqual(BREAKER_PAUSE_SECONDS * 1000);
    expect(states.find((s) => s.name === "n8n_lead_create")).toEqual({ name: "n8n_lead_create", consecutiveFailures: 0, openUntil: null });
  });

  it("re-opens at once when the first job after the pause fails", async () => {
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() - interval '1 second')`;
    for (let i = 0; i < 3; i++) await addJob("sf_lead_owner_sync");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_lead_owner_sync: transient } });
    expect(report.claimed).toBe(1);
    const [state] = (await breakerStates(sql)).filter((s) => s.name === "n8n_lead_actions");
    expect(state.consecutiveFailures).toBe(6);
    expect(state.openUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("closes and resets after a success", async () => {
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() - interval '1 second')`;
    for (let i = 0; i < 3; i++) await addJob("sf_rep_no_show_task");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_rep_no_show_task: ok } });
    expect(report).toMatchObject({ claimed: 3, succeeded: 3, paused: [] });
    expect((await breakerStates(sql)).find((s) => s.name === "n8n_lead_actions")).toEqual({
      name: "n8n_lead_actions",
      consecutiveFailures: 0,
      openUntil: null,
    });
  });

  it("does not count deferrals or permanent failures", async () => {
    await addJob("rep_no_show_followup");
    await addJob("sf_lead_owner_sync");
    const defer: JobHandler = async () => {
      throw new DeferJobError("waiting for the lead job", 300);
    };
    const permanent: JobHandler = async () => {
      throw new PermanentJobError("n8n rejected the request (HTTP 422)");
    };
    await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { rep_no_show_followup: defer, sf_lead_owner_sync: permanent } });
    expect(await sql`select * from app.circuit_breakers`).toEqual([]);
    expect(await jobsOf("rep_no_show_followup")).toEqual([{ status: "pending", attempts: 0 }]);
    expect(await jobsOf("sf_lead_owner_sync")).toEqual([{ status: "dead", attempts: 1 }]);
  });

  it("keeps the stub handlers' jobs pending without using attempts", async () => {
    await addJob("sf_rep_no_show_task");
    await runSalesforceLane({ sql, deadlineMs: 5000 });
    expect(await jobsOf("sf_rep_no_show_task")).toEqual([{ status: "pending", attempts: 0 }]);
  });
});

describe("GET /api/cron/salesforce-jobs", () => {
  it("refuses requests without the cron secret", async () => {
    const res = await GET(new Request("http://localhost/api/cron/salesforce-jobs"));
    expect(res.status).toBe(401);
  });

  it("runs the sweep and then the lane", async () => {
    const res = await GET(
      new Request("http://localhost/api/cron/salesforce-jobs", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sweep: { firstChecks: 0, rechecks: 0, mode: "off" },
      claimed: 0,
      succeeded: 0,
      retried: 0,
      dead: 0,
      unknownKind: 0,
      paused: [],
    });
  });
});
