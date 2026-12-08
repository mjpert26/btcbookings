import "server-only";
import { env } from "@/server/env";
import { signRequest } from "@/server/crypto/hmac";
import { integrationSettings } from "@/server/settings/integrations";
import { PermanentJobError, RetryAfterError, type AttemptLog, type JobRow } from "@/server/jobs/types";
import { reportN8nOutcome } from "@/server/salesforce/circuit-breaker";
import { n8nLeadActionUrl } from "@/server/salesforce/readiness";
import { sfLeadMaxAttempts, sfLeadRetryDelaySeconds } from "@/server/salesforce/retry";
import { isSalesforceJobKind, sfJobRetryBudget } from "@/server/salesforce/sf-jobs";
import {
  LEAD_ACTIONS,
  leadActionErrorBodySchema,
  leadActionRequestSchema,
  leadActionResponseSchemas,
  type LeadActionErrorBody,
  type LeadActionName,
  type LeadActionRequestFor,
  type LeadActionResponseFor,
} from "@/server/salesforce/lead-actions";

/**
 * Client of the n8n workflow "BTC Scheduler - SF Lead Actions" (spec 8.2). Same signing,
 * classification and retry rules as sf_lead_create (src/server/salesforce/jobs.ts), which keeps
 * its own code in this release:
 *
 * - The body must pass leadActionRequestSchema, the rules n8n applies before any SOQL. A body
 *   that does not is never sent: the outcome is a permanent failure that names the fields
 *   (never their values). Every Lead Actions request passes through here, so this check does
 *   not depend on the n8n workflow repeating it.
 * - The body is signed with N8N_SIGNING_SECRET (X-BTC-Timestamp, X-BTC-Signature) and carries
 *   Idempotency-Key = body.idempotencyKey.
 * - A 2xx answer whose body parses with the action's schema is a success.
 * - Transient (retried, and counted by the circuit breaker): network errors and timeouts,
 *   401 (secret rotation), 404 (workflow inactive), 429 (honouring Retry-After) and 5xx,
 *   whatever the body says; an error body with retryable: true; an error body that does not
 *   say whether it is retryable, unless the status is 400, 413 or 422; and a missing
 *   signing secret.
 * - Permanent: an error body with retryable: false (on a status not listed above), and 400,
 *   413 and 422 without retryable: true.
 *
 * Timeouts: 10 seconds for lead_status, 15 seconds for writes. The attempt log holds the
 * action, the URL and the body's field names, never values.
 *
 * Every request that is sent, or fails for want of the signing secret, is reported to the
 * Salesforce lane's circuit breaker (reportN8nOutcome): "transient" for a transient failure,
 * "answered" otherwise. A body refused by the schema check is not reported: n8n was not asked.
 */

export const LEAD_ACTION_TIMEOUT_MS: Readonly<Record<LeadActionName, number>> = {
  lead_status: 10_000,
  change_owner: 15_000,
  create_task: 15_000,
  clear_task: 15_000,
};

export type LeadActionDeps = {
  fetch?: typeof fetch;
  /** Unix seconds, for signing. */
  now?: () => number;
  timeoutMs?: number;
  /** Records the request summary and response code of this attempt (JobContext.log). */
  log?: (entry: AttemptLog) => void;
};

export type LeadActionSuccess<A extends LeadActionName> = { ok: true; httpStatus: number; response: LeadActionResponseFor<A> };

export type LeadActionFailure = {
  ok: false;
  /** True when the request may succeed later (retry, and count towards the circuit breaker). */
  transient: boolean;
  httpStatus: number | null;
  /** Short, value-free description for last_error. */
  message: string;
  /** From Retry-After on a 429, in seconds. */
  retryAfterSeconds: number | null;
  /** The error body, when n8n answered with one. */
  body: LeadActionErrorBody | null;
};

export type LeadActionOutcome<A extends LeadActionName> = LeadActionSuccess<A> | LeadActionFailure;

/** Summary of a request for job_attempts: action, URL and field names only. */
export function leadActionSummary(url: string, body: { action: string }): Record<string, unknown> {
  return { method: "POST", url, action: body.action, fields: Object.keys(body).sort() };
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(1, Math.min(3600, Math.ceil((at - Date.now()) / 1000)));
}

function failure(transient: boolean, message: string, httpStatus: number | null, extra: Partial<LeadActionFailure> = {}): LeadActionFailure {
  return { ok: false, transient, message, httpStatus, retryAfterSeconds: null, body: null, ...extra };
}

/** The fields of a body that breaks the request schema: paths and unknown key names only. */
function invalidFields(issues: readonly { code: string; path: readonly PropertyKey[]; keys?: readonly string[] }[]): string {
  const fields = new Set<string>();
  for (const issue of issues) {
    const path = issue.path.map(String).join(".");
    if (issue.code === "unrecognized_keys" && issue.keys?.length) {
      for (const key of issue.keys) fields.add(path ? `${path}.${key}` : key);
    } else {
      fields.add(path || "body");
    }
  }
  return [...fields].join(", ");
}

export async function postLeadAction<A extends LeadActionName>(
  body: LeadActionRequestFor<A>,
  deps: LeadActionDeps = {},
): Promise<LeadActionOutcome<A>> {
  // Checked before anything else, so a body built from bad data never reaches n8n.
  const checked = leadActionRequestSchema.safeParse(body);
  if (!checked.success) {
    const name = (LEAD_ACTIONS as readonly unknown[]).includes(body.action) ? body.action : "lead action";
    return failure(false, `invalid ${name} request: ${invalidFields(checked.error.issues)}`.slice(0, 300), null);
  }
  const outcome = await send<A>(checked.data as LeadActionRequestFor<A>, deps);
  reportN8nOutcome(outcome.ok || !outcome.transient ? "answered" : "transient");
  return outcome;
}

/** Signs and sends a checked body, and classifies the answer. */
async function send<A extends LeadActionName>(request: LeadActionRequestFor<A>, deps: LeadActionDeps): Promise<LeadActionOutcome<A>> {
  const action = request.action as A;
  const url = n8nLeadActionUrl(env());
  deps.log?.({ request: leadActionSummary(url, request) });

  const secret = (await integrationSettings()).N8N_SIGNING_SECRET;
  if (!secret) return failure(true, "N8N_SIGNING_SECRET is not configured", null);

  const rawBody = JSON.stringify(request);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": request.idempotencyKey,
    ...signRequest(secret, rawBody, deps.now?.()),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? LEAD_ACTION_TIMEOUT_MS[action]);
  let res: Response;
  let text: string;
  try {
    res = await (deps.fetch ?? fetch)(url, { method: "POST", headers, body: rawBody, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    const reason = (err as Error).name === "AbortError" ? "timed out" : (err as Error).message;
    return failure(true, `n8n request failed: ${reason}`.slice(0, 300), null);
  } finally {
    clearTimeout(timer);
  }
  deps.log?.({ responseCode: res.status });

  if (res.status === 401) {
    return failure(
      true,
      "n8n rejected the request signature (HTTP 401). Check that N8N_SIGNING_SECRET matches BTC_SCHEDULER_N8N_SIGNING_SECRET in n8n.",
      401,
    );
  }

  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  // The HTTP status comes first (spec 8.2): 404, 429 and 5xx are retried whatever the body says.
  const transientStatus = res.status === 404 || res.status === 429 || res.status >= 500;
  const permanentStatus = [400, 413, 422].includes(res.status);

  const errorBody = leadActionErrorBodySchema.safeParse(json);
  if (errorBody.success) {
    const body = errorBody.data;
    const message = `n8n ${action} failed: ${body.error ?? "unknown error"}`.slice(0, 300);
    // Otherwise an explicit retryable decides; without one, 400, 413 and 422 are permanent and
    // anything else is retried, as in sf_lead_create.
    const transient = transientStatus || body.retryable === true || (body.retryable === null && !permanentStatus);
    const retryAfterSeconds = res.status === 429 ? parseRetryAfter(res.headers.get("retry-after")) : null;
    return failure(transient, message, res.status, { body, retryAfterSeconds });
  }

  if (res.ok) {
    const parsed = leadActionResponseSchemas[action].safeParse(json);
    if (parsed.success) return { ok: true, httpStatus: res.status, response: parsed.data };
    return failure(true, `n8n returned HTTP ${res.status} without a valid ${action} response`, res.status);
  }

  if (res.status === 429) {
    const after = parseRetryAfter(res.headers.get("retry-after"));
    return failure(true, "n8n rate limited the request", 429, { retryAfterSeconds: after });
  }
  if (permanentStatus) {
    return failure(false, `n8n rejected the ${action} request (HTTP ${res.status})`, res.status);
  }
  // 404 (workflow inactive), 5xx and anything else: retry until fixed.
  return failure(true, `n8n returned HTTP ${res.status} without a valid response body`, res.status);
}

/**
 * A transient n8n failure, retried on the lead retry schedule (or after Retry-After). The
 * Salesforce lane counts it once towards the job kind's circuit breaker: postLeadAction()
 * already reported the failure, and a RetryAfterError without a reported outcome is counted
 * as one (breakerChange).
 */
export class N8nTransientError extends RetryAfterError {
  constructor(message: string, retryAfterSeconds: number) {
    super(message, retryAfterSeconds);
    this.name = "N8nTransientError";
  }
}

/**
 * Throws the job error for a failed request: N8nTransientError or PermanentJobError.
 *
 * Pass the handler's job row itself: when it carries its kind, the delay follows that kind's
 * retry budget (sfJobRetryBudget: 12 attempts for rep_no_show_check, so the 12-hour step
 * repeats for about 74 hours; the lead budget otherwise). Without a kind the lead budget
 * applies.
 */
export function throwLeadActionFailure(
  outcome: LeadActionFailure,
  job: Pick<JobRow, "attempts" | "max_attempts">,
  result?: Record<string, unknown>,
): never {
  if (!outcome.transient) throw new PermanentJobError(outcome.message, result);
  const budget = "kind" in job && isSalesforceJobKind(job.kind) ? sfJobRetryBudget(job.kind) : sfLeadMaxAttempts();
  throw new N8nTransientError(outcome.message, outcome.retryAfterSeconds ?? sfLeadRetryDelaySeconds(job.attempts, job.max_attempts, budget));
}
