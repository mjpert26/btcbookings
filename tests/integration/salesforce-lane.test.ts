import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { runJobs } from "@/server/jobs/worker";
import { DeferJobError, PermanentJobError, RetryAfterError, type JobHandler } from "@/server/jobs/types";
import { BREAKER_PAUSE_SECONDS, BREAKER_THRESHOLD, breakerFor, breakerStates } from "@/server/salesforce/circuit-breaker";
import { runSalesforceLane } from "@/server/salesforce/lane";
import { postLeadAction, throwLeadActionFailure } from "@/server/salesforce/n8n-client";
import { createSalesforceHandlers } from "@/server/salesforce/jobs";
import type { LeadStatusRequest } from "@/server/salesforce/lead-actions";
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

const LEAD = "00Q5e00000AbCdEEAV";
const statusRequest: LeadStatusRequest = {
  source: "btc-scheduler",
  contract: 1,
  action: "lead_status",
  idempotencyKey: "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10:rep_no_show_check:1",
  bookingId: "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10",
  leadId: LEAD,
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
};
const statusAnswer = {
  status: "ok",
  action: "lead_status",
  leadId: LEAD,
  lead: {
    isDeleted: false,
    merged: false,
    isConverted: false,
    status: "Working - Contacted",
    statusDetail: "Meeting Booked",
    meetingBookedTime: "2026-12-10T15:00:00Z",
    noShowStampedAt: null,
    lastStatusChangeAt: null,
    lastStatusDetailChangeAt: null,
  },
  rep: { resolved: true, userIds: [] },
  owner: { atStart: null, now: null },
  otherRecords: { openLeads: 0, contacts: 0 },
  changes: [],
  truncated: false,
};

function answering(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

/** A Lead Actions handler that calls n8n through postLeadAction, as the real ones do. */
function callsN8n(fetchImpl: typeof fetch): JobHandler {
  return async (job, ctx) => {
    const out = await postLeadAction(statusRequest, { fetch: fetchImpl, log: ctx.log });
    if (!out.ok) throwLeadActionFailure(out, job);
    return { result: { status: out.response.status } };
  };
}

/** A handler that finishes without calling n8n (for example a check ending not_evaluated: no_lead). */
const noCall: JobHandler = async () => ({ result: { status: "not_evaluated", reason: "no_lead" } });

async function addJobAt(kind: string, secondsAgo: number, payload: Record<string, unknown> = { bookingId: randomUUID() }): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, idempotency_key, max_attempts, run_at)
    values (${kind}, ${sql.json(payload as never)}, ${randomUUID()}, 8, now() - make_interval(secs => ${secondsAgo}))
    returning id
  `;
  return j.id;
}

async function setBreaker(name: string, failures: number): Promise<void> {
  await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values (${name}, ${failures}, null)`;
}

async function breaker(name: string) {
  return (await breakerStates(sql)).find((s) => s.name === name)!;
}

/** A booking whose page creates Salesforce leads. */
async function leadBooking(i: number, status: "confirmed" | "cancelled" = "confirmed"): Promise<string> {
  const host = await makeUser(sql, { name: `Rep ${i}` });
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name) values (${host.id}, ${`consult-${i}-${randomUUID().slice(0, 6)}`}, 'Consult') returning id`;
  await sql`
    insert into app.event_type_sf_settings (event_type_id, create_sf_lead, field_mapping, static_values)
    values (${et.id}, true, ${sql.json({ "q:company": "Company" })}, ${sql.json({ csbs__ISO__c: "001Hp00002abcdeIAA" })})`;
  const start = new Date(Date.UTC(2026, 9, 5, 14 + i));
  const end = new Date(start.getTime() + 1800_000);
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_phone,
                              invitee_timezone, location_type, manage_token_hash)
    values (${et.id}, ${status}, ${start}, ${end}, 'Ana Ruiz', 'ana@example.com', '+13055550100', 'America/New_York', 'teams', ${randomUUID()})
    returning id`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active)
    values (${b.id}, ${host.id}, 'primary', tstzrange(${start}, ${end}), ${status === "confirmed"})`;
  return b.id;
}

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

  it("claims a due sf_lead_create before older due rep_no_show_check jobs", async () => {
    const addDue = async (kind: string, minutesAgo: number) => {
      const [j] = await sql<{ id: string }[]>`
        insert into app.jobs (kind, payload, idempotency_key, max_attempts, run_at)
        values (${kind}, ${sql.json({ bookingId: randomUUID(), attempt: 1 })}, ${randomUUID()}, 8, now() - make_interval(mins => ${minutesAgo}))
        returning id
      `;
      return j.id;
    };
    const old1 = await addDue("rep_no_show_check", 60);
    const old2 = await addDue("rep_no_show_check", 50);
    const create = await addDue("sf_lead_create", 1);
    const order: string[] = [];
    const record: JobHandler = async (job) => {
      order.push(job.id);
      return { result: { status: "ok" } };
    };
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_lead_create: record, rep_no_show_check: record } });
    expect(report.claimed).toBe(3);
    expect(order).toEqual([create, old1, old2]);
  });

  it("keeps the main worker's run_at order", async () => {
    const mk = async (kind: string, minutesAgo: number) => {
      const [j] = await sql<{ id: string }[]>`
        insert into app.jobs (kind, payload, idempotency_key, max_attempts, run_at)
        values (${kind}, ${sql.json({})}, ${randomUUID()}, 8, now() - make_interval(mins => ${minutesAgo}))
        returning id
      `;
      return j.id;
    };
    const first = await mk("graph_event_delete", 60);
    const second = await mk("email_send", 30);
    const third = await mk("graph_event_delete", 1);
    const order: string[] = [];
    const record: JobHandler = async (job) => {
      order.push(job.id);
    };
    await runJobs({ graph_event_delete: record, email_send: record }, { sql, deadlineMs: 5000 });
    expect(order).toEqual([first, second, third]);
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

  it("closes and resets when n8n answers", async () => {
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() - interval '1 second')`;
    for (let i = 0; i < 3; i++) await addJob("sf_rep_no_show_task");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_rep_no_show_task: callsN8n(answering(200, statusAnswer)) } });
    expect(report).toMatchObject({ claimed: 3, succeeded: 3, paused: [] });
    expect(await breaker("n8n_lead_actions")).toEqual({ name: "n8n_lead_actions", consecutiveFailures: 0, openUntil: null });
  });

  it("counts consecutive n8n failures across jobs that never call n8n", async () => {
    // Owner syncs that reach an inactive workflow (404), interleaved with checks that end
    // without calling n8n. The checks neither reset nor add to the count.
    for (let i = 0; i < BREAKER_THRESHOLD * 2 - 1; i++) await addJobAt(i % 2 === 0 ? "sf_lead_owner_sync" : "rep_no_show_check", 100 - i);
    const report = await runSalesforceLane({
      sql,
      deadlineMs: 10_000,
      handlers: { sf_lead_owner_sync: callsN8n(answering(404, "Not Found")), rep_no_show_check: noCall },
    });

    expect(report).toMatchObject({ claimed: BREAKER_THRESHOLD * 2 - 1, succeeded: BREAKER_THRESHOLD - 1, retried: BREAKER_THRESHOLD, paused: ["n8n_lead_actions"] });
    const state = await breaker("n8n_lead_actions");
    expect(state.consecutiveFailures).toBe(BREAKER_THRESHOLD);
    expect(state.openUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("leaves the count as it was after a job that does not call n8n", async () => {
    await setBreaker("n8n_lead_actions", 3);
    await addJob("rep_no_show_check");
    await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { rep_no_show_check: noCall } });
    expect(await breaker("n8n_lead_actions")).toEqual({ name: "n8n_lead_actions", consecutiveFailures: 3, openUntil: null });
  });

  it("resets the count when n8n answers, even when the job then fails permanently", async () => {
    await setBreaker("n8n_lead_actions", BREAKER_THRESHOLD - 1);
    await addJob("sf_lead_owner_sync");
    const rejected = answering(422, { status: "error", error: "invalid leadId", retryable: false });
    await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_lead_owner_sync: callsN8n(rejected) } });
    expect(await jobsOf("sf_lead_owner_sync")).toEqual([{ status: "dead", attempts: 1 }]);
    expect(await breaker("n8n_lead_actions")).toEqual({ name: "n8n_lead_actions", consecutiveFailures: 0, openUntil: null });
  });

  it("does not count a request postLeadAction refuses to send", async () => {
    await setBreaker("n8n_lead_actions", 2);
    await addJob("sf_lead_owner_sync");
    const calls: unknown[] = [];
    const invalid: JobHandler = async (job) => {
      const out = await postLeadAction({ ...statusRequest, leadId: "not-a-lead" }, {
        fetch: (async (...args: unknown[]) => {
          calls.push(args);
          return new Response("{}");
        }) as unknown as typeof fetch,
      });
      if (!out.ok) throwLeadActionFailure(out, job);
      return {};
    };
    await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_lead_owner_sync: invalid } });
    expect(calls).toHaveLength(0);
    expect(await jobsOf("sf_lead_owner_sync")).toEqual([{ status: "dead", attempts: 1 }]);
    expect(await breaker("n8n_lead_actions")).toEqual({ name: "n8n_lead_actions", consecutiveFailures: 2, openUntil: null });
  });

  it("counts sf_lead_create's n8n failures only, and resets on its n8n answers", async () => {
    await setBreaker("n8n_lead_create", 2);
    // A cancelled booking ends before n8n; a confirmed one reaches n8n, which fails.
    const cancelled = await leadBooking(1, "cancelled");
    const confirmed = await leadBooking(2);
    await addJobAt("sf_lead_create", 20, { bookingId: cancelled });
    await addJobAt("sf_lead_create", 10, { bookingId: confirmed });
    const failing = createSalesforceHandlers({ sql, fetch: answering(503, "Service Unavailable") });
    let report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: failing });
    expect(report).toMatchObject({ claimed: 2, succeeded: 1, retried: 1 });
    expect(await breaker("n8n_lead_create")).toMatchObject({ consecutiveFailures: 3, openUntil: null });

    // n8n creates the Lead on the next attempt: the breaker resets.
    await sql`update app.jobs set run_at = now() where status = 'failed'`;
    const created = createSalesforceHandlers({ sql, fetch: answering(200, { status: "created", leadId: "00QHp00000AbCdEIAA" }) });
    report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: created });
    expect(report).toMatchObject({ claimed: 1, succeeded: 1 });
    expect(await breaker("n8n_lead_create")).toEqual({ name: "n8n_lead_create", consecutiveFailures: 0, openUntil: null });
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
