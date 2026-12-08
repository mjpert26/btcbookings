import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@/server/db/client";
import type { SalesforceJobKind } from "@/server/jobs/kinds";
import { RetryAfterError } from "@/server/jobs/types";

/**
 * Circuit breakers of the Salesforce lane (spec section 7), one per n8n workflow, so an inactive
 * Lead Actions workflow cannot pause Lead Create:
 *
 *   n8n_lead_create   sf_lead_create
 *   n8n_lead_actions  sf_lead_owner_sync, rep_no_show_check, rep_no_show_followup, sf_rep_no_show_task
 *
 * BREAKER_THRESHOLD transient n8n failures in a row (timeout, network error, 401, 404, 429,
 * 5xx) open the breaker for BREAKER_PAUSE_SECONDS. While it is open the lane does not claim the
 * breaker's kinds, so their jobs stay pending and use no attempts. After the pause the lane
 * tries a job again: another failure re-opens the breaker at once (the count is still at or
 * above the threshold); an n8n answer resets it.
 *
 * The count follows n8n, not the jobs: the n8n clients (postLeadAction() and sf_lead_create)
 * report how each request ended with reportN8nOutcome(), and the lane applies breakerChange()
 * to each job. A job that ends without calling n8n (no Lead, a cancelled booking, a switch
 * off) leaves the count as it was, so it cannot hide an inactive workflow.
 *
 * State lives in app.circuit_breakers (no app_user grants): read and write it on the service
 * connection only.
 */

export const BREAKER_THRESHOLD = 5;
export const BREAKER_PAUSE_SECONDS = 300;

export const BREAKER_NAMES = ["n8n_lead_create", "n8n_lead_actions"] as const;
export type BreakerName = (typeof BREAKER_NAMES)[number];

export const BREAKER_KINDS: Readonly<Record<BreakerName, readonly SalesforceJobKind[]>> = {
  n8n_lead_create: ["sf_lead_create"],
  n8n_lead_actions: ["sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"],
};

/** The breaker that guards a job kind, or null for kinds outside the Salesforce lane. */
export function breakerFor(kind: string): BreakerName | null {
  for (const name of BREAKER_NAMES) if ((BREAKER_KINDS[name] as readonly string[]).includes(kind)) return name;
  return null;
}

export type BreakerState = { name: BreakerName; consecutiveFailures: number; openUntil: Date | null };

/** Both breakers; a breaker without a row has never failed. */
export async function breakerStates(db: Db): Promise<BreakerState[]> {
  const rows = await db<{ name: BreakerName; consecutive_failures: number; open_until: Date | null }[]>`
    select name, consecutive_failures, open_until from app.circuit_breakers
  `;
  const byName = new Map(rows.map((r) => [r.name, r]));
  return BREAKER_NAMES.map((name) => {
    const r = byName.get(name);
    return { name, consecutiveFailures: r?.consecutive_failures ?? 0, openUntil: r?.open_until ?? null };
  });
}

/** Breakers whose pause has not ended (database time). */
export async function openBreakers(db: Db): Promise<BreakerName[]> {
  const rows = await db<{ name: BreakerName }[]>`
    select name from app.circuit_breakers where open_until is not null and open_until > now()
  `;
  return rows.map((r) => r.name);
}

/** Counts one transient failure; the threshold-th failure in a row (and any after it) opens the breaker. */
export async function recordBreakerFailure(db: Db, name: BreakerName): Promise<BreakerState> {
  const [r] = await db<{ consecutive_failures: number; open_until: Date | null }[]>`
    insert into app.circuit_breakers (name, consecutive_failures, open_until, updated_at)
    values (${name}, 1,
            case when 1 >= ${BREAKER_THRESHOLD} then now() + make_interval(secs => ${BREAKER_PAUSE_SECONDS}) end,
            now())
    on conflict (name) do update set
      consecutive_failures = app.circuit_breakers.consecutive_failures + 1,
      open_until = case
        when app.circuit_breakers.consecutive_failures + 1 >= ${BREAKER_THRESHOLD}
          then now() + make_interval(secs => ${BREAKER_PAUSE_SECONDS})
        else app.circuit_breakers.open_until
      end,
      updated_at = now()
    returning consecutive_failures, open_until
  `;
  return { name, consecutiveFailures: r.consecutive_failures, openUntil: r.open_until };
}

/** A success closes the breaker and resets its count. */
export async function recordBreakerSuccess(db: Db, name: BreakerName): Promise<void> {
  await db`
    update app.circuit_breakers set consecutive_failures = 0, open_until = null, updated_at = now()
    where name = ${name} and (consecutive_failures <> 0 or open_until is not null)
  `;
}

/**
 * How one request to n8n ended, for the breaker:
 * - "answered": n8n gave a definite answer, a success or a permanent rejection (400, 413, 422,
 *   retryable: false, a duplicate);
 * - "transient": a failure the breaker counts (timeout, network error, 401, 404, 429, 5xx,
 *   retryable: true, an answer that does not parse, no signing secret).
 */
export type N8nOutcome = "answered" | "transient";

const n8nOutcomes = new AsyncLocalStorage<N8nOutcome[]>();

/**
 * Records how a request to n8n ended. The n8n clients call it after every request; outside a
 * lane job (collectN8nOutcomes) it does nothing.
 */
export function reportN8nOutcome(outcome: N8nOutcome): void {
  n8nOutcomes.getStore()?.push(outcome);
}

/** Runs `fn`, appending to `into` the n8n outcomes reported while it runs. */
export function collectN8nOutcomes<T>(into: N8nOutcome[], fn: () => Promise<T>): Promise<T> {
  return n8nOutcomes.run(into, fn);
}

export type BreakerChange = "failure" | "success" | "none";

/**
 * What one lane job does to its breaker, from the n8n outcomes it reported and the error it
 * threw (undefined when it returned):
 * - a transient outcome: a failure, counted;
 * - otherwise an answer: a success, which closes the breaker and resets the count, also when
 *   the job then fails permanently on that answer;
 * - no request to n8n: no change. A RetryAfterError without a reported outcome still counts:
 *   lane handlers throw RetryAfterError only for transient n8n failures.
 */
export function breakerChange(outcomes: readonly N8nOutcome[], error?: unknown): BreakerChange {
  if (outcomes.includes("transient")) return "failure";
  if (outcomes.includes("answered")) return "success";
  return error instanceof RetryAfterError ? "failure" : "none";
}

/** Applies a breakerChange() result. */
export async function applyBreakerChange(db: Db, name: BreakerName, change: BreakerChange): Promise<void> {
  if (change === "failure") await recordBreakerFailure(db, name);
  else if (change === "success") await recordBreakerSuccess(db, name);
}
