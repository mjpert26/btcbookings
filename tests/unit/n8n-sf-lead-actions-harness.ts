import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Offline runner for the n8n workflow files of the Lead Actions package
 * (n8n/sf-lead-actions.json, n8n/sf-lead-contact-count.json). It follows the node graph from the
 * trigger to the end, the way n8n runs a single item:
 *
 * - Code nodes run with stand-ins for $, $input, $env and require (crypto only).
 * - IF and Switch nodes evaluate their conditions; expressions are rendered with $ and $json.
 * - HTTP Request nodes call an injected fake Salesforce. Network errors become { error } items,
 *   as with onError "continueRegularOutput".
 * - Redis nodes (get, set, incr, delete) use an in-memory store that can be made unavailable.
 * - Execute Workflow nodes call the token broker stub, or run a sub-workflow file through this
 *   runner and return its last node's item, as n8n does.
 * - Respond to Webhook records the HTTP status and body.
 *
 * Every run records the nodes that ran, each node's output and every HTTP request, so tests can
 * assert what reached Salesforce. Each output feeds at most one node (checked by the structure
 * tests), so a run is a single path.
 */

export type N8nNode = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown>;
  credentials?: Record<string, { id: string; name: string }>;
  onError?: string;
  alwaysOutputData?: boolean;
  retryOnFail?: boolean;
  webhookId?: string;
};
export type Connection = { node: string; type: string; index: number };
export type Workflow = {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main: Connection[][] }>;
  settings: Record<string, unknown>;
  [key: string]: unknown;
};

export const TOKEN_BROKER_ID = "7wen5ULQg7DBlCvC";
export const TEST_TOKEN = "test-access-token-00D";
export const SF_BASE = "https://bigthink.my.salesforce.com/services/data/v60.0";

export function loadWorkflow(file: string): Workflow {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../../n8n/${file}`, import.meta.url)), "utf8")) as Workflow;
}

export function nodeByName(wf: Workflow, name: string): N8nNode {
  const n = wf.nodes.find((x) => x.name === name);
  if (!n) throw new Error(`Missing node ${name}`);
  return n;
}

export function jsCode(wf: Workflow, name: string): string {
  const c = nodeByName(wf, name).parameters.jsCode;
  if (typeof c !== "string") throw new Error(`${name} has no jsCode`);
  return c;
}

export function targets(wf: Workflow, name: string, output: number): string[] {
  return (wf.connections[name]?.main[output] ?? []).map((c) => c.node);
}

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

export type SfRequest = {
  node: string;
  method: string;
  url: string;
  /** Path after the API base, without the query string ("/query", "/sobjects/Lead/00Q..."). */
  path: string;
  /** The decoded q parameter of a query or queryAll request. */
  soql: string | null;
  headers: Record<string, string>;
  body: unknown;
};

export type SfReply = { status: number; body?: unknown } | { networkError: string };
export type FakeSalesforce = (req: SfRequest) => SfReply;

/** A Salesforce that fails the test when called. */
export const noSalesforce: FakeSalesforce = (req) => {
  throw new Error(`unexpected Salesforce request from ${req.node}: ${req.method} ${req.path}`);
};

export class FakeRedis {
  readonly store = new Map<string, string>();
  readonly ttl = new Map<string, number>();
  readonly ops: { op: string; key: string }[] = [];
  /** Operations that fail as if Redis were unreachable. */
  down = new Set<string>();

  run(op: string, key: string, fn: () => Record<string, unknown>): Record<string, unknown> {
    this.ops.push({ op, key });
    if (this.down.has(op) || this.down.has("*")) throw new Error("connect ECONNREFUSED 127.0.0.1:6379");
    return fn();
  }
}

export type TokenStub = { access_token: string; source?: string } | { fail: string };

export type RunOptions = {
  /** The raw request body. null leaves the binary data out (no raw body). */
  rawBody?: string | null;
  headers?: Record<string, string>;
  env?: Record<string, string | undefined>;
  salesforce?: FakeSalesforce;
  redis?: FakeRedis;
  token?: TokenStub;
  /** Sub-workflows by the id the Execute Workflow node names. */
  subWorkflows?: Record<string, Workflow>;
  /** Input item of a sub-workflow run (Execute Workflow Trigger). */
  input?: Record<string, unknown>;
};

export type RunResult = {
  /** Set when a Respond to Webhook node ran. */
  response: { httpCode: number; body: Record<string, unknown> } | null;
  /** The item of the last node that ran (the result of a sub-workflow). */
  last: Record<string, unknown> | null;
  ran: string[];
  outputs: Record<string, Record<string, unknown>>;
  requests: SfRequest[];
};

// ---------------------------------------------------------------------------
// Expressions
// ---------------------------------------------------------------------------

type Item = { json: Record<string, unknown>; binary?: Record<string, unknown> };
type Dollar = (name: string) => { first: () => Item; all: () => Item[] };

function dollar(outputs: Record<string, Record<string, unknown>>): Dollar {
  return (name: string) => {
    if (!(name in outputs)) throw new Error(`Node '${name}' hasn't been executed`);
    const item = { json: outputs[name] };
    return { first: () => item, all: () => [item] };
  };
}

/**
 * Renders an n8n parameter. "={{ expr }}" alone keeps the value's type; text with expressions
 * inside is a string, as in n8n.
 */
export function evaluate(template: unknown, $: Dollar, json: Record<string, unknown>): unknown {
  if (typeof template !== "string" || !template.startsWith("=")) return template;
  const body = template.slice(1);
  const run = (expr: string) => new Function("$", "$json", `return (${expr});`)($, json) as unknown;
  const single = /^\{\{([\s\S]*)\}\}$/.exec(body);
  if (single && body.split("{{").length === 2) return run(single[1]);
  return body.replace(/\{\{([\s\S]+?)\}\}/g, (_m, expr: string) => String(run(expr)));
}

type Condition = { leftValue: unknown; rightValue: unknown; operator: { type: string; operation: string } };
type Conditions = { conditions: Condition[]; combinator: string };

function conditionsHold(c: Conditions, $: Dollar, json: Record<string, unknown>): boolean {
  const results = c.conditions.map((cond) => {
    const left = evaluate(cond.leftValue, $, json);
    const right = evaluate(cond.rightValue, $, json);
    const { type, operation } = cond.operator;
    if (type === "boolean" && operation === "true") return left === true || left === "true";
    if (type === "boolean" && operation === "false") return left === false || left === "false";
    if (type === "string" && operation === "equals") return String(left) === String(right);
    if (type === "string" && operation === "notEmpty") return left !== undefined && left !== null && String(left) !== "";
    throw new Error(`operator ${type}.${operation} is not supported by the harness`);
  });
  return c.combinator === "or" ? results.some(Boolean) : results.every(Boolean);
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

function requireStub(m: string) {
  if (m !== "crypto") throw new Error(`unexpected require(${m})`);
  return nodeCrypto;
}

/** Runs one Code node with the given node outputs and input item. */
export async function runCode(
  wf: Workflow,
  name: string,
  outputs: Record<string, Record<string, unknown>>,
  input: Item = { json: {} },
  env: Record<string, string | undefined> = {},
): Promise<Item[]> {
  const fn = new AsyncFunction("$", "$input", "$env", "require", jsCode(wf, name));
  const helpers = {
    getBinaryDataBuffer: async (index: number, property: string) => {
      const data = input.binary?.[property] as { raw?: string } | undefined;
      if (index !== 0 || !data || typeof data.raw !== "string") throw new Error("no binary data");
      return Buffer.from(data.raw, "utf8");
    },
  };
  const $input = { first: () => input, all: () => [input], item: input };
  const out = (await fn.call({ helpers }, dollar(outputs), $input, env, requireStub)) as Item[];
  if (!Array.isArray(out) || out.length !== 1) throw new Error(`${name} must return exactly one item`);
  return out;
}

function parseSfUrl(url: string): { path: string; soql: string | null } {
  if (!url.startsWith(SF_BASE)) throw new Error(`request outside the Salesforce API base: ${url}`);
  const rest = url.slice(SF_BASE.length);
  const [path, query = ""] = rest.split("?");
  const q = new URLSearchParams(query).get("q");
  return { path, soql: q };
}

type ExecOut = { output: number | null; items: Item[] };

async function execNode(node: N8nNode, items: Item[], ctx: { wf: Workflow; opts: RunOptions; outputs: RunResult["outputs"]; requests: SfRequest[]; result: RunResult }): Promise<ExecOut> {
  const { opts, outputs } = ctx;
  const $ = dollar(outputs);
  const item = items[0];
  const json = item.json;
  const p = node.parameters;
  const failed = (err: unknown): ExecOut => {
    if (node.onError !== "continueRegularOutput") throw err;
    return { output: 0, items: [{ json: { error: (err as Error).message } }] };
  };

  switch (node.type) {
    case "n8n-nodes-base.webhook":
    case "n8n-nodes-base.executeWorkflowTrigger":
      return { output: 0, items };

    case "n8n-nodes-base.code":
      return { output: 0, items: await runCode(ctx.wf, node.name, outputs, item, opts.env ?? {}) };

    case "n8n-nodes-base.if": {
      const holds = conditionsHold(p.conditions as Conditions, $, json);
      return { output: holds ? 0 : 1, items: [{ json }] };
    }

    case "n8n-nodes-base.switch": {
      const rules = (p.rules as { values: { conditions: Conditions }[] }).values;
      const index = rules.findIndex((r) => conditionsHold(r.conditions, $, json));
      return { output: index >= 0 ? index : null, items: [{ json }] };
    }

    case "n8n-nodes-base.httpRequest": {
      const method = String(p.method ?? "GET");
      const url = String(evaluate(p.url, $, json));
      const headers: Record<string, string> = {};
      for (const h of (p.headerParameters as { parameters: { name: string; value: string }[] } | undefined)?.parameters ?? []) {
        headers[h.name] = String(evaluate(h.value, $, json));
      }
      let body: unknown = undefined;
      if (p.sendBody === true) {
        if (p.specifyBody !== "json") throw new Error(`${node.name}: only JSON bodies are supported`);
        body = JSON.parse(String(evaluate(p.jsonBody, $, json)));
      }
      const req: SfRequest = { node: node.name, method, url, ...parseSfUrl(url), headers, body };
      ctx.requests.push(req);
      const reply = (opts.salesforce ?? noSalesforce)(req);
      if ("networkError" in reply) return failed(new Error(reply.networkError));
      const full = (p.options as { response?: { response?: { fullResponse?: boolean; neverError?: boolean } } }).response?.response;
      if (!full?.fullResponse || !full.neverError) throw new Error(`${node.name}: harness expects fullResponse and neverError`);
      return { output: 0, items: [{ json: { statusCode: reply.status, statusMessage: "", headers: {}, body: reply.body ?? "" } }] };
    }

    case "n8n-nodes-base.redis": {
      const redis = opts.redis ?? new FakeRedis();
      const op = String(p.operation);
      const key = String(evaluate(p.key, $, json));
      try {
        const out = redis.run(op, key, () => {
          if (op === "get") return { ...json, [String(p.propertyName)]: redis.store.get(key) ?? null };
          if (op === "set") {
            redis.store.set(key, String(evaluate(p.value, $, json)));
            if (p.expire === true) redis.ttl.set(key, Number(p.ttl));
            return json;
          }
          if (op === "incr") {
            const n = Number(redis.store.get(key) ?? 0) + 1;
            redis.store.set(key, String(n));
            if (p.expire === true) redis.ttl.set(key, Number(p.ttl));
            return { [key]: n };
          }
          if (op === "delete") {
            redis.store.delete(key);
            redis.ttl.delete(key);
            return json;
          }
          throw new Error(`redis operation ${op} is not supported by the harness`);
        });
        return { output: 0, items: [{ json: out }] };
      } catch (err) {
        return failed(err);
      }
    }

    case "n8n-nodes-base.executeWorkflow": {
      const id = String((p.workflowId as { value: string }).value);
      try {
        if (id === TOKEN_BROKER_ID) {
          const token = opts.token ?? { access_token: TEST_TOKEN, source: "cached" };
          if ("fail" in token) throw new Error(token.fail);
          return { output: 0, items: [{ json: { ...token } }] };
        }
        const sub = opts.subWorkflows?.[id];
        if (!sub) throw new Error(`Workflow does not exist: ${id}`);
        const run = await runWorkflow(sub, { ...opts, input: json, rawBody: undefined, headers: undefined });
        for (const r of run.requests) ctx.requests.push({ ...r, node: `${sub.name} / ${r.node}` });
        if (!run.last) throw new Error(`${sub.name} returned no item`);
        return { output: 0, items: [{ json: run.last }] };
      } catch (err) {
        return failed(err);
      }
    }

    case "n8n-nodes-base.respondToWebhook": {
      const code = Number(evaluate((p.options as { responseCode?: unknown }).responseCode, $, json));
      const body = JSON.parse(String(evaluate(p.responseBody, $, json))) as Record<string, unknown>;
      ctx.result.response = { httpCode: code, body };
      return { output: 0, items };
    }

    default:
      throw new Error(`node type ${node.type} is not supported by the harness`);
  }
}

const TRIGGERS = ["n8n-nodes-base.webhook", "n8n-nodes-base.executeWorkflowTrigger"];

/** Runs a workflow from its trigger to the end of the path. */
export async function runWorkflow(wf: Workflow, opts: RunOptions = {}): Promise<RunResult> {
  const triggers = wf.nodes.filter((n) => TRIGGERS.includes(n.type));
  if (triggers.length !== 1) throw new Error(`${wf.name} must have exactly one trigger`);
  const result: RunResult = { response: null, last: null, ran: [], outputs: {}, requests: [] };
  const ctx = { wf, opts, outputs: result.outputs, requests: result.requests, result };

  let first: Item;
  if (triggers[0].type === "n8n-nodes-base.webhook") {
    const raw = opts.rawBody;
    let parsed: unknown = null;
    try {
      parsed = typeof raw === "string" ? JSON.parse(raw) : null;
    } catch {
      parsed = null;
    }
    first = {
      json: { headers: { ...(opts.headers ?? {}) }, params: {}, query: {}, body: parsed },
      ...(typeof raw === "string" ? { binary: { data: { raw, mimeType: "application/json" } } } : {}),
    };
  } else {
    first = { json: { ...(opts.input ?? {}) } };
  }

  let current: N8nNode | undefined = triggers[0];
  let items: Item[] = [first];
  let guard = 0;
  while (current) {
    if (++guard > 200) throw new Error("the run did not end");
    const node: N8nNode = current;
    result.ran.push(node.name);
    const out = await execNode(node, items, ctx);
    result.outputs[node.name] = out.items[0].json;
    result.last = out.items[0].json;
    if (out.output === null) break;
    const next = wf.connections[node.name]?.main[out.output] ?? [];
    if (next.length > 1) throw new Error(`${node.name} output ${out.output} feeds more than one node`);
    current = next.length ? nodeByName(wf, next[0].node) : undefined;
    items = out.items;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Signed requests
// ---------------------------------------------------------------------------

export const TEST_SECRET = "n8n-lead-actions-test-secret";

/** Headers and raw body of a request signed like postLeadAction() (src/server/crypto/hmac.ts). */
export function signedHeaders(
  sign: (secret: string, rawBody: string, nowSeconds?: number) => Record<string, string>,
  rawBody: string,
  opts: { secret?: string; ts?: number; idempotencyKey?: string } = {},
): Record<string, string> {
  let key = opts.idempotencyKey;
  if (key === undefined) {
    try {
      key = String((JSON.parse(rawBody) as { idempotencyKey?: unknown }).idempotencyKey ?? "");
    } catch {
      key = "";
    }
  }
  return {
    "content-type": "application/json",
    "idempotency-key": key,
    ...sign(opts.secret ?? TEST_SECRET, rawBody, opts.ts),
  };
}
