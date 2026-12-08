import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearTaskResponseSchema, leadActionErrorBodySchema } from "@/server/salesforce/lead-actions";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import { FakeRedis, TEST_TOKEN, targets } from "./n8n-sf-lead-actions-harness";
import { BOOKING, LEAD, TASK, actionsWf, clearTask, fakeSalesforce, rows, sendAction, sfError, workflowFetch } from "./n8n-sf-lead-actions-fixtures";

// postLeadAction() signs with N8N_SIGNING_SECRET from the settings; never read the database here.
vi.mock("@/server/settings/integrations", () => ({ integrationSettings: async () => ({ N8N_SIGNING_SECRET: "n8n-lead-actions-test-secret" }) }));

/** clear_task of n8n/sf-lead-actions.json (spec 8.5): rename the rep no-show Task as cleared. */

const OPEN = `BTC Scheduler: Rep No-Show [${BOOKING}]`;
const CLEARED = `BTC Scheduler: Rep No-Show (cleared) [${BOOKING}]`;
const DESCRIPTION = "Scheduled Thu, Dec 10, 2026, 10:00 AM to 10:30 AM America/New_York. Recorded by BTC Scheduler.";
const KEY = `btc-scheduler:lead-action:${clearTask().idempotencyKey}`;
const INFLIGHT = `btc-scheduler:lead-action:inflight:${clearTask().idempotencyKey}`;

const task = (over: Record<string, unknown> = {}) => ({ attributes: { type: "Task" }, Id: TASK, Subject: OPEN, Description: DESCRIPTION, ...over });

describe("n8n/sf-lead-actions.json: clear_task", () => {
  beforeEach(() => {
    // 22:30 in New York on 2026-12-10 (03:30 UTC on 2026-12-11).
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-11T03:30:00Z") });
  });
  afterEach(() => vi.useRealTimers());

  it("is wired from the Action switch to Outcome", () => {
    expect(targets(actionsWf, "Action", 3)).toEqual(["Read Task"]);
    expect(targets(actionsWf, "Read Task", 0)).toEqual(["Decide Clear"]);
    expect(targets(actionsWf, "Decide Clear", 0)).toEqual(["Clear Needed?"]);
    expect([targets(actionsWf, "Clear Needed?", 0), targets(actionsWf, "Clear Needed?", 1)]).toEqual([["Patch Task"], ["Clear Task Result"]]);
    expect(targets(actionsWf, "Patch Task", 0)).toEqual(["Clear Task Result"]);
    expect(targets(actionsWf, "Clear Task Result", 0)).toEqual(["Outcome"]);
  });

  it("renames the Task and appends the clearing date in New York", async () => {
    const redis = new FakeRedis();
    const run = await sendAction(clearTask(), {
      redis,
      salesforce: fakeSalesforce({ "Read Task": rows([task()]), "Patch Task": { status: 204 } }),
    });
    expect(run.response).toEqual({
      httpCode: 200,
      body: { status: "cleared", action: "clear_task", leadId: LEAD, reason: null, error: null, retryable: false, problems: [], replayed: false, taskId: TASK },
    });
    expect(run.requests.map((r) => [r.method, r.path])).toEqual([
      ["GET", "/query"],
      ["PATCH", `/sobjects/Task/${TASK}`],
    ]);
    const [read, patch] = run.requests;
    expect(read.soql).toBe(`SELECT Id, Subject, Description FROM Task WHERE Id = '${TASK}'`);
    expect(patch.body).toEqual({ Subject: CLEARED, Description: `${DESCRIPTION}\nCleared by an admin on 2026-12-10.` });
    for (const r of run.requests) expect(r.headers.Authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(patch.headers["Sforce-Auto-Assign"]).toBe("FALSE");
    expect(read.headers["Sforce-Auto-Assign"]).toBeUndefined();
    // A final outcome: stored for 30 days; the in-flight key is released.
    expect(JSON.parse(redis.store.get(KEY)!)).toMatchObject({ status: "cleared", taskId: TASK });
    expect(redis.ttl.get(KEY)).toBe(2592000);
    expect(redis.store.has(INFLIGHT)).toBe(false);
    expect(clearTaskResponseSchema.parse(run.response?.body)).toMatchObject({ status: "cleared", taskId: TASK, replayed: false });
  });

  it("starts the Description with the clearing line when it was empty", async () => {
    const run = await sendAction(clearTask(), {
      salesforce: fakeSalesforce({ "Read Task": rows([task({ Description: null })]), "Patch Task": { status: 204 } }),
    });
    expect(run.requests[1].body).toEqual({ Subject: CLEARED, Description: "Cleared by an admin on 2026-12-10." });
  });

  it("answers cleared without a write when the Task is already cleared", async () => {
    const redis = new FakeRedis();
    const run = await sendAction(clearTask(), { redis, salesforce: fakeSalesforce({ "Read Task": rows([task({ Subject: CLEARED })]) }) });
    expect(run.response?.body).toMatchObject({ status: "cleared", taskId: TASK, problems: [] });
    expect(run.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(redis.store.has(KEY)).toBe(true);
  });

  it("skips a Task that no longer exists, and stores that outcome", async () => {
    const redis = new FakeRedis();
    const run = await sendAction(clearTask(), { redis, salesforce: fakeSalesforce({ "Read Task": rows([]) }) });
    expect(run.response).toMatchObject({ httpCode: 200, body: { status: "skipped", reason: "task_not_found", taskId: null, error: null } });
    expect(JSON.parse(redis.store.get(KEY)!)).toMatchObject({ status: "skipped", reason: "task_not_found" });

    // Deleted between the read and the write.
    const raced = await sendAction(clearTask(), { salesforce: fakeSalesforce({ "Read Task": rows([task()]), "Patch Task": sfError(404, "ENTITY_IS_DELETED") }) });
    expect(raced.response?.body).toMatchObject({ status: "skipped", reason: "task_not_found" });
  });

  it("refuses to rename a Task of another record", async () => {
    const redis = new FakeRedis();
    const run = await sendAction(clearTask(), { redis, salesforce: fakeSalesforce({ "Read Task": rows([task({ Subject: "Meeting Booked" })]) }) });
    expect(run.response).toMatchObject({ httpCode: 422, body: { status: "error", error: "task_subject_mismatch", retryable: false } });
    expect(run.requests.map((r) => r.method)).toEqual(["GET"]);
    expect(redis.store.has(KEY)).toBe(false);
  });

  it("answers Salesforce failures with 503 or 422 and error codes only", async () => {
    const cases: [string, Record<string, unknown>, number, string][] = [
      ["read 503", { "Read Task": sfError(503, "SERVER_UNAVAILABLE") }, 503, "Task read failed: SERVER_UNAVAILABLE"],
      ["read 400", { "Read Task": sfError(400, "MALFORMED_QUERY") }, 422, "Task read failed: MALFORMED_QUERY"],
      ["read timeout", { "Read Task": { networkError: "ETIMEDOUT" } }, 503, "Task read failed: NO_RESPONSE"],
      ["read without records", { "Read Task": { status: 200, body: "<html>proxy</html>" } }, 503, "Task read failed: MALFORMED"],
      ["read expired session", { "Read Task": sfError(401, "INVALID_SESSION_ID") }, 503, "Task read failed: INVALID_SESSION_ID"],
      ["write lock", { "Read Task": rows([task()]), "Patch Task": sfError(400, "UNABLE_TO_LOCK_ROW") }, 503, "Task update failed: UNABLE_TO_LOCK_ROW"],
      ["write rule", { "Read Task": rows([task()]), "Patch Task": sfError(400, "FIELD_CUSTOM_VALIDATION_EXCEPTION") }, 422, "Task update failed: FIELD_CUSTOM_VALIDATION_EXCEPTION"],
      ["write timeout", { "Read Task": rows([task()]), "Patch Task": { networkError: "socket hang up" } }, 503, "Task update failed: NO_RESPONSE"],
      ["write 429", { "Read Task": rows([task()]), "Patch Task": { status: 429, body: "" } }, 503, "Task update failed: HTTP_429"],
    ];
    for (const [name, routes, httpCode, error] of cases) {
      const redis = new FakeRedis();
      const run = await sendAction(clearTask(), { redis, salesforce: fakeSalesforce(routes as never) });
      expect(run.response?.httpCode, name).toBe(httpCode);
      expect(run.response?.body, name).toMatchObject({ status: "error", action: "clear_task", error, retryable: httpCode === 503, replayed: false });
      expect(leadActionErrorBodySchema.safeParse(run.response?.body).success, name).toBe(true);
      expect(JSON.stringify(run.response), name).not.toContain("example.com");
      // Errors are never stored, so a retry does the work.
      expect(redis.store.has(KEY), name).toBe(false);
      expect(redis.store.has(INFLIGHT), name).toBe(false);
    }
  });

  it("is classified by the app's client as the contract says", async () => {
    const ok = await postLeadAction(clearTask(), { fetch: workflowFetch({ salesforce: fakeSalesforce({ "Read Task": rows([task()]), "Patch Task": { status: 204 } }) }) });
    expect(ok).toMatchObject({ ok: true, httpStatus: 200, response: { status: "cleared", taskId: TASK } });
    const permanent = await postLeadAction(clearTask(), { fetch: workflowFetch({ salesforce: fakeSalesforce({ "Read Task": rows([task({ Subject: "Other" })]) }) }) });
    expect(permanent).toMatchObject({ ok: false, transient: false, httpStatus: 422 });
    const transient = await postLeadAction(clearTask(), { fetch: workflowFetch({ salesforce: fakeSalesforce({ "Read Task": sfError(503, "SERVER_UNAVAILABLE") }) }) });
    expect(transient).toMatchObject({ ok: false, transient: true, httpStatus: 503 });
  });
});
