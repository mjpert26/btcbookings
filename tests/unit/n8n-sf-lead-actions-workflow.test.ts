import { describe, expect, it } from "vitest";
import { signRequest } from "@/server/crypto/hmac";
import { leadActionErrorBodySchema, leadActionKey, type LeadActionRequest } from "@/server/salesforce/lead-actions";
import {
  FakeRedis,
  TEST_SECRET,
  jsCode,
  loadWorkflow,
  noSalesforce,
  nodeByName,
  runCode,
  runWorkflow,
  signedHeaders,
  targets,
  type RunOptions,
} from "./n8n-sf-lead-actions-harness";

/**
 * Static checks and offline runs of n8n/sf-lead-actions.json ("BTC Scheduler - SF Lead Actions",
 * spec section 8). The workflow is run with tests/unit/n8n-sf-lead-actions-harness.ts; requests
 * are signed with the app's own signRequest().
 */

const wf = loadWorkflow("sf-lead-actions.json");

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const LEAD = "00Q5e00000AbCdEEAV";
const ENV = { BTC_SCHEDULER_N8N_SIGNING_SECRET: TEST_SECRET };

const leadStatus = (): LeadActionRequest => ({
  source: "btc-scheduler",
  contract: 1,
  action: "lead_status",
  idempotencyKey: leadActionKey.leadStatus(BOOKING, 1),
  bookingId: BOOKING,
  leadId: LEAD,
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
});

type Sign = { secret?: string; ts?: number; idempotencyKey?: string; headers?: Record<string, string> };

/** Runs the workflow with a signed request (raw body as given). */
function send(raw: string | null, sign: Sign = {}, opts: RunOptions = {}) {
  const headers = raw === null ? signedHeaders(signRequest, "", sign) : signedHeaders(signRequest, raw, sign);
  return runWorkflow(wf, {
    rawBody: raw,
    headers: { ...headers, ...(sign.headers ?? {}) },
    env: ENV,
    salesforce: noSalesforce,
    redis: new FakeRedis(),
    ...opts,
  });
}

/** Runs Verify Signature alone on a signed request. */
async function verify(body: unknown, sign: Sign = {}) {
  const raw = JSON.stringify(body);
  const out = await runCode(wf, "Verify Signature", {}, {
    json: { headers: signedHeaders(signRequest, raw, sign), params: {}, query: {}, body },
    binary: { data: { raw } },
  }, ENV);
  return out[0].json as { ok: boolean; httpCode?: number; response?: Record<string, unknown> } & Record<string, unknown>;
}

describe("n8n/sf-lead-actions.json: structure", () => {
  it("is an importable workflow with a consistent node graph", () => {
    expect(wf.name).toBe("BTC Scheduler - SF Lead Actions");
    expect(wf.active ?? false).toBe(false);

    const names = wf.nodes.map((n) => n.name);
    expect(new Set(names).size).toBe(names.length);
    const ids = wf.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of wf.nodes) {
      expect(n.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(n.position).toHaveLength(2);
      expect(n.position.every((v) => Number.isFinite(v))).toBe(true);
    }
    const positions = wf.nodes.map((n) => n.position.join(","));
    expect(new Set(positions).size).toBe(positions.length);

    // The node type versions of the other BTC Scheduler workflows.
    const VERSIONS: Record<string, number> = {
      "n8n-nodes-base.webhook": 2,
      "n8n-nodes-base.code": 2,
      "n8n-nodes-base.if": 2.2,
      "n8n-nodes-base.switch": 3.2,
      "n8n-nodes-base.redis": 1,
      "n8n-nodes-base.executeWorkflow": 1.2,
      "n8n-nodes-base.httpRequest": 4.3,
      "n8n-nodes-base.respondToWebhook": 1.1,
      "n8n-nodes-base.stickyNote": 1,
    };
    for (const n of wf.nodes) expect(VERSIONS[n.type], `${n.name} (${n.type})`).toBe(n.typeVersion);

    // Every connection source and target exists; each output feeds at most one node, so a run
    // is a single path; every node is reachable from the webhook.
    for (const [src, conn] of Object.entries(wf.connections)) {
      expect(wf.nodes.some((n) => n.name === src), src).toBe(true);
      for (const output of conn.main) {
        expect(output.length, `${src} output`).toBeLessThanOrEqual(1);
        for (const c of output) {
          expect(wf.nodes.some((n) => n.name === c.node), `${src} -> ${c.node}`).toBe(true);
          expect(c).toMatchObject({ type: "main", index: 0 });
        }
      }
    }
    const seen = new Set<string>(["Lead Action Webhook"]);
    const queue = ["Lead Action Webhook"];
    while (queue.length) {
      for (const output of wf.connections[queue.shift()!]?.main ?? []) {
        for (const c of output) {
          if (seen.has(c.node)) continue;
          seen.add(c.node);
          queue.push(c.node);
        }
      }
    }
    expect(wf.nodes.filter((n) => n.type !== "n8n-nodes-base.stickyNote" && !seen.has(n.name)).map((n) => n.name)).toEqual([]);
  });

  it("listens on POST btc-scheduler/lead-action with the raw body and answers from a response node", () => {
    const hook = nodeByName(wf, "Lead Action Webhook");
    expect(hook.type).toBe("n8n-nodes-base.webhook");
    expect(hook.parameters).toEqual({ httpMethod: "POST", path: "btc-scheduler/lead-action", responseMode: "responseNode", options: { rawBody: true } });
    expect(hook.webhookId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(targets(wf, "Lead Action Webhook", 0)).toEqual(["Verify Signature"]);
    expect(targets(wf, "Verify Signature", 0)).toEqual(["Signature Valid?"]);
    expect(targets(wf, "Signature Valid?", 1)).toEqual(["Respond"]);
    expect(nodeByName(wf, "Respond").parameters).toEqual({
      respondWith: "json",
      responseBody: "={{ JSON.stringify($json.response) }}",
      options: { responseCode: "={{ $json.httpCode }}" },
    });
    expect(wf.nodes.filter((n) => n.type === "n8n-nodes-base.respondToWebhook")).toHaveLength(1);
  });

  it("keeps the settings of spec 8.1", () => {
    expect(wf.settings).toEqual({
      executionOrder: "v1",
      saveDataSuccessExecution: "none",
      // Kept during the pilot so failures of the new workflow can be debugged; the workflow
      // holds Ids, picklist values, times and employee emails only.
      saveDataErrorExecution: "all",
      saveManualExecutions: true,
      callerPolicy: "workflowsFromSameOwner",
      errorWorkflow: "Q3Ld5IrQCtGimErY",
      timezone: "America/New_York",
    });
  });

  it("has no Salesforce credential on any node", () => {
    for (const n of wf.nodes) {
      for (const [kind, cred] of Object.entries(n.credentials ?? {})) {
        // Redis (idempotency) is the only credential; Salesforce calls use the broker's token.
        expect(kind, n.name).toBe("redis");
        expect(cred, n.name).toEqual({ id: "4i3m00SkLAc8SzwE", name: "api n8n redis" });
      }
    }
  });

  it("compiles every Code node", () => {
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => unknown;
    for (const n of wf.nodes.filter((x) => x.type === "n8n-nodes-base.code")) {
      expect(() => new AsyncFunction("$", "$input", "$env", "require", jsCode(wf, n.name)), n.name).not.toThrow();
    }
  });
});

describe("n8n/sf-lead-actions.json: Verify Signature", () => {
  const rejected = async (run: Awaited<ReturnType<typeof send>>, httpCode: number, error: RegExp | string) => {
    expect(run.response?.httpCode).toBe(httpCode);
    const body = run.response!.body;
    expect(body).toMatchObject({ status: "error", leadId: null, reason: null, problems: [], replayed: false });
    expect(String(body.error)).toMatch(error);
    // The app's client reads the same body.
    expect(leadActionErrorBodySchema.safeParse(body).success).toBe(true);
    // Nothing reached the token broker or Salesforce.
    expect(run.ran).not.toContain("Get SF Token");
    expect(run.requests).toEqual([]);
    expect(run.ran.at(-1)).toBe("Respond");
  };

  it("accepts a request signed like postLeadAction()", async () => {
    const v = await verify(leadStatus());
    expect(v).toMatchObject({ ok: true, action: "lead_status", bookingId: BOOKING });
    expect(v.payload).toEqual(leadStatus());
  });

  it("refuses a stale, future or tampered signature with 401", async () => {
    const raw = JSON.stringify(leadStatus());
    const now = Math.floor(Date.now() / 1000);
    await rejected(await send(raw, { ts: now - 301 }), 401, "unauthorized");
    await rejected(await send(raw, { ts: now + 301 }), 401, "unauthorized");
    await rejected(await send(raw, { secret: "another-secret" }), 401, "unauthorized");
    // Signed over one body, sent with another.
    const signed = signedHeaders(signRequest, raw);
    const tampered = await runWorkflow(wf, {
      rawBody: raw.replace("rep@", "rex@"),
      headers: signed,
      env: ENV,
      salesforce: noSalesforce,
    });
    await rejected(tampered, 401, "unauthorized");
    // Within the window either way.
    expect((await verify(leadStatus(), { ts: now - 290 })).ok).toBe(true);
  });

  it("refuses a request without the raw body or the signature headers with 401", async () => {
    await rejected(await send(null), 401, "unauthorized");
    const raw = JSON.stringify(leadStatus());
    await rejected(await runWorkflow(wf, { rawBody: raw, headers: { "idempotency-key": leadStatus().idempotencyKey }, env: ENV, salesforce: noSalesforce }), 401, "unauthorized");
    await rejected(await send(raw, { headers: { "x-btc-signature": "sha256=" } }), 401, "unauthorized");
    await rejected(await send(raw, { headers: { "x-btc-timestamp": "12345" } }), 401, "unauthorized");
  });

  it("answers 503 retryable while the signing secret is not configured", async () => {
    const run = await send(JSON.stringify(leadStatus()), {}, { env: {} });
    expect(run.response?.httpCode).toBe(503);
    expect(run.response?.body).toMatchObject({ status: "error", error: "signing secret not configured", retryable: true });
    expect(run.requests).toEqual([]);
  });

  it("refuses an Idempotency-Key header that differs from the body with 400", async () => {
    const run = await send(JSON.stringify(leadStatus()), { idempotencyKey: `${BOOKING}:rep_no_show_check:2` });
    await rejected(run, 400, "invalid payload: Idempotency-Key header");
    expect(run.response?.body.action).toBe("lead_status");
  });

  it("refuses a body that is not a JSON object with 400", async () => {
    await rejected(await send("{not json"), 400, "invalid JSON body");
    await rejected(await send("[1,2]"), 400, "invalid payload: body");
    await rejected(await send("null"), 400, "invalid payload: body");
  });

  it("refuses a bad envelope with 400, naming the fields only", async () => {
    const bad = { ...leadStatus(), source: "calendly", contract: 2, bookingId: "not-a-uuid", leadId: "001Vy00000TpHNtIAN" };
    const run = await send(JSON.stringify(bad));
    await rejected(run, 400, "invalid payload: source, contract, bookingId, leadId");
    const unknown = await send(JSON.stringify({ ...leadStatus(), action: "delete_lead" }));
    await rejected(unknown, 400, /invalid payload: action/);
    expect(unknown.response?.body.action).toBeNull();
    const shortKey = { ...leadStatus(), idempotencyKey: "short" };
    await rejected(await send(JSON.stringify(shortKey)), 400, "invalid payload: idempotencyKey");
  });
});
