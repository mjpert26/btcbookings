import { signRequest } from "@/server/crypto/hmac";
import {
  leadActionKey,
  type ChangeOwnerRequest,
  type ClearTaskRequest,
  type CreateTaskRequest,
  type LeadActionRequest,
  type LeadStatusRequest,
} from "@/server/salesforce/lead-actions";
import {
  FakeRedis,
  TEST_SECRET,
  loadWorkflow,
  noSalesforce,
  runCode,
  runWorkflow,
  signedHeaders,
  type FakeSalesforce,
  type RunOptions,
  type RunResult,
  type SfReply,
  type SfRequest,
} from "./n8n-sf-lead-actions-harness";

/** Requests and helpers shared by the n8n Lead Actions tests. Ids are made up. */

export const actionsWf = loadWorkflow("sf-lead-actions.json");

export const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
export const REQUEST_ID = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";
export const NO_SHOW_ID = "5b0d6a7e-2f3c-4e8d-9a1b-7c6d5e4f3a2b";
export const LEAD = "00Q5e00000AbCdEEAV";
export const TASK = "00THp00000xYzAbMAK";
export const ENV = { BTC_SCHEDULER_N8N_SIGNING_SECRET: TEST_SECRET };

/** Salesforce users of the fixtures (18-character Ids). */
export const USERS = {
  oldRep: "005Hp00000OldRpAAA",
  newRep: "005Hp00000NewRpAAA",
  rep: "005Hp00000RepOnAAA",
  manager: "005Hp00000MgrOnAAA",
  integration: "005Vy00000TpHNtIAN",
  portal: "005Vy00000a8wLRIAY",
  parking: "005Hp00000j5OGEIA2",
  queue: "00GHp00000QueueAAA",
} as const;

const envelope = { source: "btc-scheduler" as const, contract: 1 as const, bookingId: BOOKING, leadId: LEAD };

export const changeOwner = (over: Partial<ChangeOwnerRequest> = {}): ChangeOwnerRequest => ({
  ...envelope,
  action: "change_owner",
  idempotencyKey: leadActionKey.changeOwner(BOOKING, REQUEST_ID),
  newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: null },
  acceptableOwners: [
    { email: "old.rep@bigthinkcapital.com", sfUserId: null },
    { email: "new.rep@bigthinkcapital.com", sfUserId: null },
  ],
  moveMeetingTask: true,
  overrideOwnerGuard: false,
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z" },
  ...over,
});

export const leadStatus = (over: Partial<LeadStatusRequest> = {}): LeadStatusRequest => ({
  ...envelope,
  action: "lead_status",
  idempotencyKey: leadActionKey.leadStatus(BOOKING, 1),
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
  ...over,
});

export const createTask = (over: Partial<CreateTaskRequest> = {}): CreateTaskRequest => ({
  ...envelope,
  action: "create_task",
  idempotencyKey: leadActionKey.createTask(BOOKING, NO_SHOW_ID),
  kind: "rep_no_show",
  owner: { email: "rep@bigthinkcapital.com", sfUserId: null },
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z", timezone: "America/New_York" },
  ...over,
});

export const clearTask = (over: Partial<ClearTaskRequest> = {}): ClearTaskRequest => ({
  ...envelope,
  action: "clear_task",
  idempotencyKey: leadActionKey.clearTask(BOOKING, NO_SHOW_ID),
  kind: "rep_no_show",
  taskId: TASK,
  ...over,
});

export type VerifyOutput = { ok: boolean; httpCode?: number; response?: Record<string, unknown> } & Record<string, unknown>;

/** Runs Verify Signature alone on a correctly signed request. */
export async function verifyBody(body: unknown, sign: { ts?: number; idempotencyKey?: string } = {}): Promise<VerifyOutput> {
  const raw = JSON.stringify(body);
  const out = await runCode(actionsWf, "Verify Signature", {}, {
    json: { headers: signedHeaders(signRequest, raw, sign), params: {}, query: {}, body },
    binary: { data: { raw } },
  }, ENV);
  return out[0].json as VerifyOutput;
}

/** Runs the whole workflow with a signed request. Salesforce is not reachable unless given. */
export function sendAction(body: LeadActionRequest | Record<string, unknown>, opts: RunOptions = {}) {
  const raw = JSON.stringify(body);
  return runWorkflow(actionsWf, {
    rawBody: raw,
    headers: signedHeaders(signRequest, raw),
    env: ENV,
    salesforce: noSalesforce,
    redis: new FakeRedis(),
    ...opts,
  });
}

// ---------------------------------------------------------------------------
// Fake Salesforce answers
// ---------------------------------------------------------------------------

/** Answers by node name; a request no route answers fails the test. */
export function fakeSalesforce(routes: Record<string, SfReply | ((req: SfRequest) => SfReply)>): FakeSalesforce {
  return (req) => {
    const route = routes[req.node];
    if (!route) throw new Error(`no fake answer for ${req.node}: ${req.method} ${req.path} ${req.soql ?? ""}`);
    return typeof route === "function" ? route(req) : route;
  };
}

/** A query answer. */
export const rows = (records: unknown[], extra: Record<string, unknown> = {}): SfReply => ({
  status: 200,
  body: { totalSize: records.length, done: true, records, ...extra },
});

/** A Salesforce error answer whose message quotes data that must never be passed on. */
export const sfError = (status: number, errorCode: string): SfReply => ({
  status,
  body: [{ errorCode, message: `Rejected for merchant ana.ruiz@example.com (${errorCode})`, fields: [] }],
});

/**
 * A fetch that answers postLeadAction() by running the workflow offline, so the app's real
 * client signs the request and classifies the answer.
 */
export function workflowFetch(opts: RunOptions = {}, runs: RunResult[] = []): typeof fetch {
  return (async (_url: unknown, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const run = await runWorkflow(actionsWf, { rawBody: String(init?.body), headers, env: ENV, salesforce: noSalesforce, redis: new FakeRedis(), ...opts });
    runs.push(run);
    if (!run.response) throw new Error("the workflow did not respond");
    return new Response(JSON.stringify(run.response.body), { status: run.response.httpCode, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}
