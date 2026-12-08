import { describe, expect, it, vi } from "vitest";
import { leadActionErrorBodySchema } from "@/server/salesforce/lead-actions";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import { FakeRedis, TOKEN_BROKER_ID, noSalesforce, nodeByName, targets, type N8nNode } from "./n8n-sf-lead-actions-harness";
import { BOOKING, TASK, actionsWf, clearTask, fakeSalesforce, rows, sendAction, workflowFetch } from "./n8n-sf-lead-actions-fixtures";

// postLeadAction() signs with N8N_SIGNING_SECRET from the settings; never read the database here.
vi.mock("@/server/settings/integrations", () => ({ integrationSettings: async () => ({ N8N_SIGNING_SECRET: "n8n-lead-actions-test-secret" }) }));

/**
 * The steps every action of n8n/sf-lead-actions.json shares (spec 8.2): Redis idempotency for
 * writes, the in-flight key, the token broker, the action switch and the final answer. clear_task
 * is the action used to drive them.
 */

const KEY = `btc-scheduler:lead-action:${clearTask().idempotencyKey}`;
const INFLIGHT = `btc-scheduler:lead-action:inflight:${clearTask().idempotencyKey}`;
const OPEN = `BTC Scheduler: Rep No-Show [${BOOKING}]`;
const clearing = () => fakeSalesforce({ "Read Task": rows([{ Id: TASK, Subject: OPEN, Description: "x" }]), "Patch Task": { status: 204 } });

describe("n8n/sf-lead-actions.json: shared steps", () => {
  it("wires the shared steps as one path per request", () => {
    const pair = (name: string) => [targets(actionsWf, name, 0), targets(actionsWf, name, 1)];
    expect(targets(actionsWf, "Signature Valid?", 0)).toEqual(["Write Action?"]);
    expect(pair("Write Action?")).toEqual([["Idempotency Lookup"], ["Get SF Token"]]);
    expect(targets(actionsWf, "Idempotency Lookup", 0)).toEqual(["Already Processed?"]);
    expect(pair("Already Processed?")).toEqual([["Replay Stored Result"], ["Claim In Flight"]]);
    expect(targets(actionsWf, "Replay Stored Result", 0)).toEqual(["Respond"]);
    expect(targets(actionsWf, "Claim In Flight", 0)).toEqual(["In Flight?"]);
    expect(pair("In Flight?")).toEqual([["Answer In Flight"], ["Get SF Token"]]);
    expect(targets(actionsWf, "Answer In Flight", 0)).toEqual(["Respond"]);
    expect(targets(actionsWf, "Get SF Token", 0)).toEqual(["Token OK?"]);
    expect(pair("Token OK?")).toEqual([["Action"], ["Token Failed"]]);
    expect(targets(actionsWf, "Token Failed", 0)).toEqual(["Outcome"]);
    expect(targets(actionsWf, "Outcome", 0)).toEqual(["Remember Outcome?"]);
    expect(pair("Remember Outcome?")).toEqual([["Remember Outcome"], ["Release In Flight?"]]);
    expect(targets(actionsWf, "Remember Outcome", 0)).toEqual(["Release In Flight?"]);
    expect(pair("Release In Flight?")).toEqual([["Release In Flight"], ["Final Result"]]);
    expect(targets(actionsWf, "Release In Flight", 0)).toEqual(["Final Result"]);
    expect(targets(actionsWf, "Final Result", 0)).toEqual(["Respond"]);
    // Every IF node has both branches wired.
    for (const n of actionsWf.nodes.filter((x) => x.type === "n8n-nodes-base.if")) {
      expect(targets(actionsWf, n.name, 0).length, `${n.name} true`).toBe(1);
      expect(targets(actionsWf, n.name, 1).length, `${n.name} false`).toBe(1);
    }

    // The switch has one named output per action, in the contract's order.
    const sw = nodeByName(actionsWf, "Action").parameters as { rules: { values: { outputKey: string; conditions: { conditions: { leftValue: string; rightValue: string }[] } }[] } };
    expect(sw.rules.values.map((r) => r.outputKey)).toEqual(["change_owner", "lead_status", "create_task", "clear_task"]);
    for (const r of sw.rules.values) {
      expect(r.conditions.conditions).toEqual([expect.objectContaining({ leftValue: "={{ $('Verify Signature').first().json.action }}", rightValue: r.outputKey })]);
    }
  });

  it("gets the token from the broker and keeps Redis records as spec 8.2 says", () => {
    const token = nodeByName(actionsWf, "Get SF Token");
    expect(token.parameters).toMatchObject({ workflowId: { __rl: true, value: TOKEN_BROKER_ID, mode: "id" }, mode: "each", options: { waitForSubWorkflow: true } });
    // A broker failure becomes a 503 answer instead of a failed execution.
    expect(token.onError).toBe("continueRegularOutput");
    const redis = (name: string) => nodeByName(actionsWf, name) as N8nNode;
    for (const name of ["Idempotency Lookup", "Remember Outcome", "Claim In Flight", "Release In Flight"]) {
      expect(redis(name).type, name).toBe("n8n-nodes-base.redis");
      expect(redis(name).onError, name).toBe("continueRegularOutput");
    }
    expect(redis("Idempotency Lookup").parameters).toEqual({ operation: "get", propertyName: "cached", key: "={{ $('Verify Signature').first().json.redisKey }}", keyType: "automatic", options: {} });
    expect(redis("Remember Outcome").parameters).toEqual({
      operation: "set",
      key: "={{ $('Verify Signature').first().json.redisKey }}",
      value: "={{ JSON.stringify($json.response) }}",
      keyType: "string",
      expire: true,
      ttl: 2592000,
    });
    // INCR is atomic: the first request gets 1 and runs; a concurrent one gets 2 and answers in_flight.
    expect(redis("Claim In Flight").parameters).toEqual({ operation: "incr", key: "={{ $('Verify Signature').first().json.inflightKey }}", expire: true, ttl: 120 });
    expect(redis("Release In Flight").parameters).toEqual({ operation: "delete", key: "={{ $('Verify Signature').first().json.inflightKey }}" });
  });

  it("replays a stored outcome without calling the broker or Salesforce", async () => {
    const redis = new FakeRedis();
    const first = await sendAction(clearTask(), { redis, salesforce: clearing() });
    expect(first.response?.body).toMatchObject({ status: "cleared", replayed: false });

    const again = await sendAction(clearTask(), { redis, salesforce: noSalesforce });
    expect(again.response).toEqual({ httpCode: 200, body: { ...first.response!.body, replayed: true } });
    expect(again.ran).not.toContain("Get SF Token");
    expect(again.ran).not.toContain("Claim In Flight");
    expect(again.requests).toEqual([]);
  });

  it("answers 503 in_flight while another request with the same key runs", async () => {
    const redis = new FakeRedis();
    redis.store.set(INFLIGHT, "1");
    const run = await sendAction(clearTask(), { redis, salesforce: noSalesforce });
    expect(run.response).toEqual({
      httpCode: 503,
      body: { status: "error", action: "clear_task", leadId: clearTask().leadId, reason: null, error: "in_flight", retryable: true, problems: [], replayed: false },
    });
    expect(leadActionErrorBodySchema.parse(run.response?.body)).toMatchObject({ retryable: true });
    expect(run.ran).not.toContain("Get SF Token");
    // The other request still holds the key.
    expect(redis.store.get(INFLIGHT)).toBe("2");
    expect(redis.ttl.get(INFLIGHT)).toBe(120);
  });

  it("recomputes when the stored record is unreadable or belongs to another action", async () => {
    for (const stored of ["{not json", JSON.stringify({ status: "updated", action: "change_owner" }), JSON.stringify({ action: "clear_task" }), "[]"]) {
      const redis = new FakeRedis();
      redis.store.set(KEY, stored);
      const run = await sendAction(clearTask(), { redis, salesforce: clearing() });
      expect(run.response?.body, stored).toMatchObject({ status: "cleared", replayed: false });
      expect(JSON.parse(redis.store.get(KEY)!), stored).toMatchObject({ status: "cleared", action: "clear_task" });
    }
  });

  it("carries on without Redis and says so in problems", async () => {
    const redis = new FakeRedis();
    redis.down.add("*");
    const run = await sendAction(clearTask(), { redis, salesforce: clearing() });
    expect(run.response?.httpCode).toBe(200);
    expect(run.response?.body).toMatchObject({ status: "cleared" });
    expect(run.response?.body.problems).toEqual([
      "Redis idempotency lookup failed; continued without it",
      "Redis in-flight check failed; continued without it",
      "Redis idempotency record not saved",
    ]);

    const setDown = new FakeRedis();
    setDown.down.add("set");
    const partial = await sendAction(clearTask(), { redis: setDown, salesforce: clearing() });
    expect(partial.response?.body.problems).toEqual(["Redis idempotency record not saved"]);
    expect(setDown.store.has(INFLIGHT)).toBe(false);

    const deleteDown = new FakeRedis();
    deleteDown.down.add("delete");
    const stuck = await sendAction(clearTask(), { redis: deleteDown, salesforce: clearing() });
    expect(stuck.response?.body.problems).toEqual(["Redis in-flight key not released"]);
  });

  it("answers 503 when the token broker fails, and releases the in-flight key", async () => {
    const redis = new FakeRedis();
    for (const token of [{ fail: "Workflow could not be started" }, { access_token: "" }]) {
      const run = await sendAction(clearTask(), { redis, token, salesforce: noSalesforce });
      expect(run.response).toMatchObject({ httpCode: 503, body: { status: "error", error: "Salesforce token unavailable", retryable: true, problems: [] } });
      expect(run.requests).toEqual([]);
      expect(redis.store.has(KEY)).toBe(false);
      expect(redis.store.has(INFLIGHT)).toBe(false);
    }
  });

  it("answers the app's client with statuses it classifies as the contract says", async () => {
    // 401: n8n's secret differs from the app's (rotation); retried.
    const rotated = await postLeadAction(clearTask(), { fetch: workflowFetch({ env: { BTC_SCHEDULER_N8N_SIGNING_SECRET: "rotated" } }) });
    expect(rotated).toMatchObject({ ok: false, transient: true, httpStatus: 401 });
    // 503: secret not configured in n8n; retried.
    const unset = await postLeadAction(clearTask(), { fetch: workflowFetch({ env: {} }) });
    expect(unset).toMatchObject({ ok: false, transient: true, httpStatus: 503 });
    // 503 in_flight; retried.
    const redis = new FakeRedis();
    redis.store.set(INFLIGHT, "1");
    expect(await postLeadAction(clearTask(), { fetch: workflowFetch({ redis }) })).toMatchObject({ ok: false, transient: true, httpStatus: 503 });
    // 200 replay.
    const stored = new FakeRedis();
    await postLeadAction(clearTask(), { fetch: workflowFetch({ redis: stored, salesforce: clearing() }) });
    expect(await postLeadAction(clearTask(), { fetch: workflowFetch({ redis: stored }) })).toMatchObject({ ok: true, response: { status: "cleared", replayed: true } });
  });
});
