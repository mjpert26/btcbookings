import { describe, expect, it, vi } from "vitest";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Static checks of n8n/sf-queue-snapshot-poller.json and offline runs of its Code nodes, with
 * stand-ins for the n8n globals ($, $input, $env, this.helpers). The signatures are checked
 * with the app's own HMAC code, and the snapshot is posted to the real queue-snapshot route
 * handler, so the n8n side and the app side of the contract are tested together.
 */

const SYNC_SECRET = "unit-sf-sync-signing-secret";
const N8N_SECRET = "unit-n8n-signing-secret";

// The route handler reads its secret from the settings module and records nonces in the
// database; both are replaced so the test runs without a database.
const applied = vi.hoisted(() => ({ snapshots: [] as unknown[], nonces: [] as string[] }));
vi.mock("@/server/settings/integrations", () => ({
  integrationSettings: async () => ({ SF_SYNC_SIGNING_SECRET: "unit-sf-sync-signing-secret" }),
}));
vi.mock("@/server/sync/apply", () => ({
  applySnapshot: async (snapshot: { queues: { queueId: string }[] }) => {
    applied.snapshots.push(snapshot);
    return { teams: snapshot.queues.map(() => ({ teamId: "t", status: "applied", events: 0, reassignJobs: 0 })), rejectedQueueIds: [] };
  },
}));
vi.mock("@/server/sync/http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/sync/http")>()),
  claimNonce: async (_source: string, nonce: string) => {
    if (applied.nonces.includes(nonce)) return false;
    applied.nonces.push(nonce);
    return true;
  },
}));

const { POST: snapshotPOST, maxDuration } = await import("@/app/api/sync/queue-snapshot/route");
const { checkSyncHmac } = await import("@/server/sync/http");
const { signRequest, verifySignature } = await import("@/server/crypto/hmac");
const { QUEUE_SYNC_NOW_PATH } = await import("@/server/sync/admin");
const { normalizeQueueId, toSalesforceId18 } = await import("@/server/sync/diff");

type N8nNode = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown> & { jsCode?: string };
  credentials?: Record<string, { id: string; name: string }>;
  onError?: string;
  webhookId?: string;
  retryOnFail?: boolean;
  maxTries?: number;
  waitBetweenTries?: number;
  executeOnce?: boolean;
};
type Connection = { node: string; type: string; index: number };
type Workflow = {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main: Connection[][] }>;
  settings: Record<string, unknown>;
};
type HeaderParams = { parameters: { name: string; value: string }[] };

const wf = JSON.parse(readFileSync(fileURLToPath(new URL("../../n8n/sf-queue-snapshot-poller.json", import.meta.url)), "utf8")) as Workflow;
const byName = new Map(wf.nodes.map((n) => [n.name, n]));
const TRIGGERS = ["Every 2 Minutes", "Sync Now Webhook"];
const HTTP_NODES = ["Get Linked Queues", "Query Queue Members", "Query Nested Group Members", "Query Users", "Post Snapshot"];
const SF_QUERY_NODES = ["Query Queue Members", "Query Nested Group Members", "Query Users"];
const BASE_URL = "https://book.example.test";
const ENV = { BTC_SCHEDULER_SIGNING_SECRET: SYNC_SECRET, BTC_SCHEDULER_N8N_SIGNING_SECRET: N8N_SECRET, BTC_SCHEDULER_BASE_URL: BASE_URL };

const Q1 = toSalesforceId18("00GVy000000AAAA");
const Q2 = toSalesforceId18("00GVy000000BBBB");
const Q3 = toSalesforceId18("00GVy000000EEEE");
const NESTED = toSalesforceId18("00GVy000000CCCC");
const DEEPER = toSalesforceId18("00GVy000000DDDD");
const U1 = "005Vy000000U001AAA";
const U2 = "005Vy000000U002AAA";
const U3 = "005Vy000000U003AAA";
const NO_EMAIL = "005Vy000000U004AAA";

function node(name: string): N8nNode {
  const n = byName.get(name);
  if (!n) throw new Error(`Missing node ${name}`);
  return n;
}

function targets(name: string, output: number): string[] {
  return (wf.connections[name]?.main[output] ?? []).map((c) => c.node);
}

function headers(name: string): HeaderParams["parameters"] {
  return (node(name).parameters.headerParameters as HeaderParams).parameters;
}

type Ran = Record<string, unknown | unknown[]>;

/** Stand-in for n8n's $(): data of nodes that ran (an array means several items); unexecuted nodes throw, like n8n. */
function dollar(ran: Ran) {
  return (name: string) => {
    if (!(name in ran)) throw new Error(`Node '${name}' has not been executed`);
    const items = (Array.isArray(ran[name]) ? (ran[name] as unknown[]) : [ran[name]]).map((json) => ({ json }));
    return { first: () => items[0], all: () => items, item: items[0] };
  };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

type RunOpts = { ran?: Ran; input?: unknown[]; binary?: string | null; env?: Record<string, string | undefined> };

async function runCode(name: string, opts: RunOpts = {}): Promise<Record<string, unknown>> {
  const code = node(name).parameters.jsCode;
  if (typeof code !== "string") throw new Error(`${name} has no jsCode`);
  const inputItems = (opts.input ?? [{}]).map((json, i) => ({
    json,
    ...(i === 0 && typeof opts.binary === "string" ? { binary: { data: { mimeType: "application/json" } } } : {}),
  }));
  const helpers = {
    getBinaryDataBuffer: async (index: number, property: string) => {
      expect([index, property]).toEqual([0, "data"]);
      return Buffer.from(opts.binary ?? "", "utf8");
    },
  };
  const requireStub = (m: string) => {
    if (m === "crypto") return nodeCrypto;
    throw new Error(`require('${m}') is not allowed`);
  };
  const fn = new AsyncFunction("$", "$input", "$env", "require", code);
  const out = (await fn.call(
    { helpers },
    dollar(opts.ran ?? {}),
    { first: () => inputItems[0], all: () => inputItems },
    opts.env ?? ENV,
    requireStub,
  )) as { json: Record<string, unknown> }[];
  expect(out).toHaveLength(1);
  return out[0].json;
}

/** Renders an n8n "={{ ... }}" parameter. */
function render(template: string, ctx: { ran?: Ran; json?: unknown; env?: Record<string, string | undefined>; response?: unknown } = {}): string {
  expect(template.startsWith("=")).toBe(true);
  return template
    .slice(1)
    .replace(/\{\{([\s\S]+?)\}\}/g, (_m, expr: string) =>
      String(new Function("$", "$json", "$env", "$response", `return (${expr});`)(dollar(ctx.ran ?? {}), ctx.json, ctx.env ?? ENV, ctx.response)),
    );
}

/** Evaluates the single condition of an If node for the given $json. */
function ifPasses(name: string, json: unknown): boolean {
  const c = (node(name).parameters as { conditions: { conditions: { leftValue: string; rightValue: unknown; operator: { type: string; operation: string } }[] } })
    .conditions.conditions;
  expect(c).toHaveLength(1);
  const left = new Function("$json", `return (${c[0].leftValue.replace(/^=\{\{([\s\S]+)\}\}$/, "$1")});`)(json);
  if (c[0].operator.type === "boolean" && c[0].operator.operation === "true") return left === true;
  if (c[0].operator.type === "number" && c[0].operator.operation === "gt") return Number(left) > Number(c[0].rightValue);
  throw new Error(`Unsupported operator in ${name}`);
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

describe("n8n/sf-queue-snapshot-poller.json: structure", () => {
  it("is an importable workflow with the agreed settings", () => {
    expect(wf.name).toBe("BTC Scheduler - SF Queue Snapshot Poller");
    expect(wf.settings).toEqual({
      executionOrder: "v1",
      saveDataSuccessExecution: "none",
      saveManualExecutions: true,
      callerPolicy: "workflowsFromSameOwner",
      errorWorkflow: "Q3Ld5IrQCtGimErY",
      timezone: "America/New_York",
    });

    const names = wf.nodes.map((n) => n.name);
    expect(new Set(names).size).toBe(names.length);
    const ids = wf.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of wf.nodes) {
      expect(n.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(n.position.every((v) => Number.isFinite(v))).toBe(true);
      // Secrets come from the n8n environment and the token broker, never from stored credentials.
      expect(n.credentials, n.name).toBeUndefined();
    }
    const positions = wf.nodes.map((n) => n.position.join(","));
    expect(new Set(positions).size).toBe(positions.length);

    const VERSIONS: Record<string, number> = {
      "n8n-nodes-base.scheduleTrigger": 1.2,
      "n8n-nodes-base.webhook": 2,
      "n8n-nodes-base.code": 2,
      "n8n-nodes-base.if": 2.2,
      "n8n-nodes-base.respondToWebhook": 1.1,
      "n8n-nodes-base.httpRequest": 4.3,
      "n8n-nodes-base.executeWorkflow": 1.2,
    };
    for (const n of wf.nodes) expect(VERSIONS[n.type], `${n.name} (${n.type})`).toBe(n.typeVersion);

    // Every connection exists and every node is reachable from one of the triggers.
    for (const [src, conn] of Object.entries(wf.connections)) {
      expect(byName.has(src), src).toBe(true);
      for (const output of conn.main) for (const c of output) expect(c).toMatchObject({ type: "main", index: 0 });
    }
    const seen = new Set<string>(TRIGGERS);
    const queue = [...TRIGGERS];
    while (queue.length) {
      for (const output of wf.connections[queue.shift()!]?.main ?? []) {
        for (const c of output) {
          expect(byName.has(c.node), c.node).toBe(true);
          if (!seen.has(c.node)) {
            seen.add(c.node);
            queue.push(c.node);
          }
        }
      }
    }
    expect(wf.nodes.filter((n) => !seen.has(n.name)).map((n) => n.name)).toEqual([]);
  });

  it("polls every 2 minutes and serves the app's Sync now path without stored credentials", () => {
    expect(node("Every 2 Minutes").parameters).toEqual({ rule: { interval: [{ field: "minutes", minutesInterval: 2 }] } });
    const hook = node("Sync Now Webhook");
    // The app posts to N8N_BASE_URL + QUEUE_SYNC_NOW_PATH; n8n serves production webhooks under /webhook/.
    expect(`/webhook/${hook.parameters.path}`).toBe(QUEUE_SYNC_NOW_PATH);
    // The HMAC check needs the exact bytes the app signed.
    expect(hook.parameters).toEqual({ httpMethod: "POST", path: "btc-scheduler/queue-sync-now", responseMode: "responseNode", options: { rawBody: true } });
    expect(hook.webhookId).toMatch(/^[0-9a-f-]{36}$/);
    expect(node("Respond 202").parameters).toEqual({ respondWith: "json", responseBody: '{"status":"accepted"}', options: { responseCode: 202 } });
    expect(node("Respond 401").parameters).toMatchObject({ respondWith: "json", options: { responseCode: 401 } });
  });

  it("wires the triggers, the queries and the post in order", () => {
    expect(targets("Every 2 Minutes", 0)).toEqual(["Sign Linked Queues Request"]);
    expect(targets("Sync Now Webhook", 0)).toEqual(["Verify Sync Now Signature"]);
    expect(targets("Verify Sync Now Signature", 0)).toEqual(["Signature Valid?"]);
    expect(targets("Signature Valid?", 0)).toEqual(["Respond 202"]);
    expect(targets("Signature Valid?", 1)).toEqual(["Respond 401"]);
    expect(targets("Respond 401", 0)).toEqual([]);
    expect(targets("Respond 202", 0)).toEqual(["Sign Linked Queues Request"]);
    expect(targets("Sign Linked Queues Request", 0)).toEqual(["Get Linked Queues"]);
    expect(targets("Get Linked Queues", 0)).toEqual(["Has Linked Queues?"]);
    expect(targets("Has Linked Queues?", 0)).toEqual(["Build Queue Member Query"]);
    expect(targets("Has Linked Queues?", 1)).toEqual([]);
    expect(targets("Build Queue Member Query", 0)).toEqual(["Get SF Token"]);
    expect(targets("Get SF Token", 0)).toEqual(["Query Queue Members"]);
    expect(targets("Query Queue Members", 0)).toEqual(["Collect Members"]);
    expect(targets("Collect Members", 0)).toEqual(["Has Nested Groups?"]);
    expect(targets("Has Nested Groups?", 0)).toEqual(["Query Nested Group Members"]);
    expect(targets("Has Nested Groups?", 1)).toEqual(["Query Users"]);
    expect(targets("Query Nested Group Members", 0)).toEqual(["Query Users"]);
    expect(targets("Query Users", 0)).toEqual(["Build Signed Snapshot"]);
    expect(targets("Build Signed Snapshot", 0)).toEqual(["Post Snapshot"]);
    expect(targets("Post Snapshot", 0)).toEqual([]);
    expect(node("Get SF Token").parameters).toMatchObject({ workflowId: { __rl: true, value: "7wen5ULQg7DBlCvC", mode: "id" } });
  });

  it("retries the reads, runs Query Users once, and never retries or swallows a failed post", () => {
    for (const name of ["Get Linked Queues", ...SF_QUERY_NODES]) {
      expect(node(name), name).toMatchObject({ retryOnFail: true });
      expect(node(name).parameters.method ?? "GET", name).toBe("GET");
    }
    expect(node("Query Users").executeOnce).toBe(true);
    for (const name of HTTP_NODES) {
      expect(node(name).onError, name).toBeUndefined();
      expect(JSON.stringify(node(name).parameters.options), name).not.toContain("neverError");
    }
    // The snapshot nonce may be used once; the next scheduled run is the retry.
    const post = node("Post Snapshot");
    expect(post.retryOnFail).toBeUndefined();
    // n8n must give up before the route's own limit, so a slow apply is reported as a failure.
    const postTimeout = (post.parameters.options as { timeout: number }).timeout;
    expect(postTimeout).toBeLessThan(maxDuration * 1000);
    expect(postTimeout).toBeGreaterThanOrEqual(30_000);
  });
});

describe("n8n/sf-queue-snapshot-poller.json: Sync now signature", () => {
  const body = JSON.stringify({ teamId: "6b0a9a8e-5d5c-4f4b-9a39-6f1f5d6f2a10", queueIds: [Q1], requestedAt: "2026-12-02T15:00:00.000Z" });
  // n8n lowercases incoming header names; the app sends the X-BTC-* headers from signRequest.
  const verify = (h: Record<string, string>, raw: string | null = body, env: Record<string, string | undefined> = ENV) =>
    runCode("Verify Sync Now Signature", { input: [{ headers: h, body: {} }], binary: raw, env });

  it("accepts a request signed by the app's requestSyncNow signer", async () => {
    const signed = signRequest(N8N_SECRET, body);
    expect(Object.keys(signed).sort()).toEqual(["x-btc-signature", "x-btc-timestamp"]);
    const out = await verify(signed);
    expect(out).toEqual({ valid: true, reason: "ok" });
    expect(ifPasses("Signature Valid?", out)).toBe(true);
  });

  it("rejects tampered, stale, unsigned and unconfigured requests", async () => {
    const signed = signRequest(N8N_SECRET, body);
    expect(await verify(signed, body.replace("15:00", "16:00"))).toEqual({ valid: false, reason: "bad_signature" });
    expect(await verify(signRequest("another-secret", body))).toEqual({ valid: false, reason: "bad_signature" });
    // The app's SF_SYNC_SIGNING_SECRET is the other direction and must not be accepted here.
    expect(await verify(signRequest(SYNC_SECRET, body))).toEqual({ valid: false, reason: "bad_signature" });
    expect(await verify(signRequest(N8N_SECRET, body, nowSeconds() - 301))).toEqual({ valid: false, reason: "stale" });
    expect(await verify(signRequest(N8N_SECRET, body, nowSeconds() + 301))).toEqual({ valid: false, reason: "stale" });
    expect(await verify({ ...signed, "x-btc-timestamp": "soon" })).toEqual({ valid: false, reason: "stale" });
    expect(await verify({ "x-btc-timestamp": signed["x-btc-timestamp"] })).toEqual({ valid: false, reason: "missing" });
    expect(await verify(signed, null)).toEqual({ valid: false, reason: "missing" });
    expect(await verify(signed, body, { ...ENV, BTC_SCHEDULER_N8N_SIGNING_SECRET: undefined })).toEqual({ valid: false, reason: "not_configured" });
    // A signature of another length must not throw in timingSafeEqual.
    expect(await verify({ ...signed, "x-btc-signature": "sha256=abc" })).toEqual({ valid: false, reason: "bad_signature" });

    const rejected = { valid: false, reason: "bad_signature" };
    expect(ifPasses("Signature Valid?", rejected)).toBe(false);
    // The truthy string "true" does not pass the boolean check.
    expect(ifPasses("Signature Valid?", { valid: "true" })).toBe(false);
    expect(JSON.parse(render(node("Respond 401").parameters.responseBody as string, { json: rejected }))).toEqual({ error: "unauthorized", reason: "bad_signature" });
  });
});

describe("n8n/sf-queue-snapshot-poller.json: linked queues", () => {
  it("signs GET /api/sync/linked-queues so the app's HMAC check accepts it", async () => {
    const out = await runCode("Sign Linked Queues Request");
    expect(Object.keys(out).sort()).toEqual(["signature", "timestamp"]);
    expect(verifySignature(SYNC_SECRET, "", out.timestamp as string, out.signature as string)).toEqual({ ok: true });

    const get = node("Get Linked Queues");
    const url = render(get.parameters.url as string, { json: out });
    expect(url).toBe(`${BASE_URL}/api/sync/linked-queues`);
    const h = Object.fromEntries(headers("Get Linked Queues").map((p) => [p.name, render(p.value, { json: out })]));
    expect(Object.keys(h)).toEqual(["X-BTC-Timestamp", "X-BTC-Signature"]);
    expect(await checkSyncHmac(new Request(url, { headers: h }), "")).toEqual({ ok: true });
  });

  it("stops with an error when the signing secret or base URL is missing", async () => {
    await expect(runCode("Sign Linked Queues Request", { env: { ...ENV, BTC_SCHEDULER_SIGNING_SECRET: undefined } })).rejects.toThrow(
      "BTC_SCHEDULER_SIGNING_SECRET is not set",
    );
    await expect(runCode("Sign Linked Queues Request", { env: { ...ENV, BTC_SCHEDULER_BASE_URL: undefined } })).rejects.toThrow(
      "BTC_SCHEDULER_BASE_URL is not set",
    );
  });

  it("stops when no queue is linked", () => {
    expect(ifPasses("Has Linked Queues?", { queueIds: [Q1] })).toBe(true);
    expect(ifPasses("Has Linked Queues?", { queueIds: [] })).toBe(false);
    expect(ifPasses("Has Linked Queues?", {})).toBe(false);
  });

  it("builds the GroupMember query only from well-formed 18-character queue ids", async () => {
    const out = await runCode("Build Queue Member Query", { ran: { "Get Linked Queues": { queueIds: [Q1, Q2] } } });
    expect(out).toEqual({ queueIds: [Q1, Q2], soql: `SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN ('${Q1}','${Q2}')` });

    // The app stores and returns 18-character ids, so a 15-character link still reaches n8n as 18.
    const id18 = normalizeQueueId(Q1.slice(0, 15));
    expect(id18).toBe(Q1);

    for (const bad of [Q1.slice(0, 15), "00GVy000000AAAA' OR Id != '", "005Vy000000U001AAA", `${Q1} `]) {
      await expect(runCode("Build Queue Member Query", { ran: { "Get Linked Queues": { queueIds: [Q1, bad] } } }), bad).rejects.toThrow(
        "Unexpected queue id from BTC Scheduler",
      );
    }
  });

  it("queries Salesforce with the broker token and follows nextRecordsUrl", () => {
    const ran = {
      "Build Queue Member Query": { queueIds: [Q1], soql: "SELECT GroupId FROM GroupMember WHERE GroupId IN ('x')" },
      "Collect Members": { nestedSoql: "SELECT GroupId FROM GroupMember WHERE GroupId IN ('y')", userSoql: "SELECT Id FROM User WHERE Id IN ('z')" },
      "Get SF Token": { access_token: "tok" },
    };
    const expected: Record<string, string> = {
      "Query Queue Members": ran["Build Queue Member Query"].soql,
      "Query Nested Group Members": ran["Collect Members"].nestedSoql,
      "Query Users": ran["Collect Members"].userSoql,
    };
    for (const name of SF_QUERY_NODES) {
      const p = node(name).parameters as { url: string; options: { timeout: number; pagination: { pagination: Record<string, unknown> } } };
      const [base, q] = render(p.url, { ran }).split("?q=");
      expect(base, name).toBe("https://bigthink.my.salesforce.com/services/data/v60.0/query");
      expect(decodeURIComponent(q), name).toBe(expected[name]);
      expect(render(p.url, { ran, env: { ...ENV, SF_INSTANCE_URL: "https://test.my.salesforce.com" } })).toMatch(/^https:\/\/test\.my\.salesforce\.com\//);
      const auth = headers(name).find((h) => h.name === "Authorization")!;
      expect(render(auth.value, { ran }), name).toBe("Bearer tok");

      const pg = p.options.pagination.pagination;
      expect(pg).toMatchObject({ paginationMode: "responseContainsNextURL", paginationCompleteWhen: "other", limitPagesFetched: true, maxRequests: 100 });
      const next = "/services/data/v60.0/query/01gVy-2000";
      expect(render(pg.nextURL as string, { response: { body: { nextRecordsUrl: next } } })).toBe(`https://bigthink.my.salesforce.com${next}`);
      const complete = (body: unknown) => render(pg.completeExpression as string, { response: { body } });
      expect(complete({ done: true, records: [] })).toBe("true");
      expect(complete({ done: false, nextRecordsUrl: next })).toBe("false");
      expect(complete({ done: false })).toBe("true");
    }
  });
});

describe("n8n/sf-queue-snapshot-poller.json: Collect Members and Build Signed Snapshot", () => {
  const page = (records: { GroupId: string; UserOrGroupId: string }[], done = true) => ({ totalSize: records.length, done, records });

  it("splits direct users from nested groups across pages and builds the next queries", async () => {
    const out = await runCode("Collect Members", {
      ran: { "Build Queue Member Query": { queueIds: [Q1, Q2] } },
      input: [
        page([{ GroupId: Q1, UserOrGroupId: U1 }, { GroupId: Q1, UserOrGroupId: NESTED }], false),
        page([{ GroupId: Q2, UserOrGroupId: NESTED }, { GroupId: Q2, UserOrGroupId: "00EVy000000ROLEAAA" }]),
      ],
    });
    expect(out).toEqual({
      queueIds: [Q1, Q2],
      direct: [{ queueId: Q1, userId: U1 }],
      nestedParents: { [NESTED]: [Q1, Q2] },
      nestedGroupIds: [NESTED],
      nestedSoql: `SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN ('${NESTED}')`,
      userSoql: `SELECT Id, Email, IsActive FROM User WHERE Id IN (SELECT UserOrGroupId FROM GroupMember WHERE GroupId IN ('${Q1}','${Q2}','${NESTED}'))`,
    });
    expect(ifPasses("Has Nested Groups?", out)).toBe(true);

    const flat = await runCode("Collect Members", { ran: { "Build Queue Member Query": { queueIds: [Q1] } }, input: [page([])] });
    expect(flat).toMatchObject({ direct: [], nestedGroupIds: [], nestedSoql: "" });
    expect(ifPasses("Has Nested Groups?", flat)).toBe(false);
  });

  const users = [
    { attributes: { type: "User" }, Id: U1, Email: "ana.rep@bigthinkcapital.com", IsActive: true },
    { attributes: { type: "User" }, Id: U2, Email: "bo.rep@bigthinkcapital.com", IsActive: false },
    { attributes: { type: "User" }, Id: U3, Email: "cy.rep@bigthinkcapital.com", IsActive: true },
    { attributes: { type: "User" }, Id: NO_EMAIL, Email: null, IsActive: true },
  ];
  const collected = {
    queueIds: [Q1, Q2, Q3],
    direct: [
      { queueId: Q1, userId: U1 },
      { queueId: Q1, userId: NO_EMAIL },
      { queueId: Q2, userId: U2 },
    ],
    nestedParents: { [NESTED]: [Q1, Q2] },
    nestedGroupIds: [NESTED],
    nestedSoql: "unused",
    userSoql: "unused",
  };
  const ranNested = {
    "Collect Members": collected,
    "Query Users": [{ records: users.slice(0, 2) }, { records: users.slice(2) }],
    "Query Nested Group Members": [{ records: [{ GroupId: NESTED, UserOrGroupId: U3 }, { GroupId: NESTED, UserOrGroupId: U1 }, { GroupId: NESTED, UserOrGroupId: DEEPER }] }],
  };

  it("builds a snapshot with every linked queue, one level of nesting and no duplicates", async () => {
    const out = await runCode("Build Signed Snapshot", { ran: ranNested });
    const snapshot = JSON.parse(out.rawBody as string) as { snapshotId: string; takenAt: string; queues: { queueId: string; members: unknown[] }[] };
    expect(snapshot.snapshotId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Math.abs(Date.parse(snapshot.takenAt) - Date.now())).toBeLessThan(5000);
    expect(snapshot.queues).toEqual([
      {
        queueId: Q1,
        members: [
          { sfUserId: U1, email: "ana.rep@bigthinkcapital.com", isActive: true },
          { sfUserId: U3, email: "cy.rep@bigthinkcapital.com", isActive: true },
        ],
      },
      {
        queueId: Q2,
        members: [
          { sfUserId: U2, email: "bo.rep@bigthinkcapital.com", isActive: false },
          { sfUserId: U3, email: "cy.rep@bigthinkcapital.com", isActive: true },
          { sfUserId: U1, email: "ana.rep@bigthinkcapital.com", isActive: true },
        ],
      },
      // An empty linked queue is still sent, so the app can apply its empty-queue safety rail.
      { queueId: Q3, members: [] },
    ]);
    expect(out).toMatchObject({ nonce: snapshot.snapshotId, queueCount: 3, memberCount: 5, skippedNested: 1 });
    expect(verifySignature(SYNC_SECRET, out.rawBody as string, out.timestamp as string, out.signature as string)).toEqual({ ok: true });
  });

  it("does not read the nested query when there are no nested groups", async () => {
    const out = await runCode("Build Signed Snapshot", {
      ran: {
        "Collect Members": { ...collected, nestedParents: {}, nestedGroupIds: [] },
        "Query Users": [{ records: users }],
      },
    });
    expect(out).toMatchObject({ queueCount: 3, memberCount: 2, skippedNested: 0 });
  });

  it("refuses to sign without the signing secret", async () => {
    await expect(runCode("Build Signed Snapshot", { ran: ranNested, env: { ...ENV, BTC_SCHEDULER_SIGNING_SECRET: undefined } })).rejects.toThrow(
      "BTC_SCHEDULER_SIGNING_SECRET is not set",
    );
  });

  it("posts a snapshot the app's queue-snapshot route accepts, once", async () => {
    applied.snapshots.length = 0;
    const out = await runCode("Build Signed Snapshot", { ran: ranNested });
    const post = node("Post Snapshot").parameters as { method: string; url: string; contentType: string; rawContentType: string; body: string; sendBody: boolean };
    expect(post).toMatchObject({ method: "POST", sendBody: true, contentType: "raw", rawContentType: "application/json" });
    const url = render(post.url, { json: out });
    expect(url).toBe(`${BASE_URL}/api/sync/queue-snapshot`);
    const h = Object.fromEntries(headers("Post Snapshot").map((p) => [p.name, render(p.value, { json: out })]));
    expect(h).toEqual({ "X-BTC-Timestamp": out.timestamp, "X-BTC-Signature": out.signature, "X-BTC-Nonce": out.nonce });
    const body = render(post.body, { json: out });
    expect(body).toBe(out.rawBody);

    const send = () => snapshotPOST(new Request(url, { method: "POST", headers: { ...h, "content-type": "application/json" }, body }));
    const res = await send();
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, snapshotId: out.nonce, rejectedQueueIds: [] });
    expect(applied.snapshots).toEqual([JSON.parse(out.rawBody as string)]);

    // A replay of the same signed snapshot is refused by its snapshotId.
    const again = await send();
    expect(again.status).toBe(409);
    expect(applied.snapshots).toHaveLength(1);

    // A body changed after signing is refused.
    const tampered = await snapshotPOST(new Request(url, { method: "POST", headers: h, body: body.replace("ana.rep", "eve.rep") }));
    expect(tampered.status).toBe(401);
  });
});
