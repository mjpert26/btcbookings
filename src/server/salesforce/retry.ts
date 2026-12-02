import "server-only";
import { env } from "@/server/env";

/**
 * Retry schedule of sf_lead_create jobs. A lead job that n8n cannot accept (n8n down, the
 * workflow inactive, a signing secret mismatch) keeps retrying for more than a day, so a
 * configuration problem fixed the same day does not lose leads. Early retries are quick for
 * short outages; later ones are spaced out.
 *
 * SF_LEAD_RETRY_DELAYS_SECONDS[n - 1] is the wait after the nth failed attempt of a retry
 * budget. The last value repeats when SF_LEAD_MAX_ATTEMPTS allows more attempts. With the
 * minimum budget of 8 attempts, the last attempt runs about 26.6 hours after the first.
 */
export const SF_LEAD_RETRY_DELAYS_SECONDS: readonly number[] = [60, 5 * 60, 30 * 60, 2 * 3600, 4 * 3600, 8 * 3600, 12 * 3600];

/** Fewest attempts per budget: enough to use the whole schedule once. */
export const SF_LEAD_MIN_ATTEMPTS = SF_LEAD_RETRY_DELAYS_SECONDS.length + 1;

/** Share of the delay added as random jitter, so jobs that failed together do not retry together. */
const JITTER = 0.1;

/**
 * Attempts per retry budget: SF_LEAD_MAX_ATTEMPTS, but never fewer than SF_LEAD_MIN_ATTEMPTS
 * so the retries always span the whole schedule. Used when a job is enqueued and when an
 * admin re-queues it.
 */
export function sfLeadMaxAttempts(): number {
  return Math.max(env().SF_LEAD_MAX_ATTEMPTS, SF_LEAD_MIN_ATTEMPTS);
}

/**
 * Seconds to wait after a failed attempt. `attempts` and `maxAttempts` are the job's counters
 * at the time of the attempt. A manual retry raises max_attempts to attempts + budget, so
 * the position in the current budget, and with it the schedule, starts again from the first
 * delay. Up to 10% jitter is added.
 */
export function sfLeadRetryDelaySeconds(
  attempts: number,
  maxAttempts: number,
  budget: number = sfLeadMaxAttempts(),
  random: () => number = Math.random,
): number {
  const budgetStart = Math.max(0, maxAttempts - budget);
  const n = Math.min(Math.max(1, attempts - budgetStart), SF_LEAD_RETRY_DELAYS_SECONDS.length);
  const base = SF_LEAD_RETRY_DELAYS_SECONDS[n - 1];
  return Math.round(base * (1 + JITTER * random()));
}

/** Shortest time from the first to the last attempt of a budget (no jitter). */
export function sfLeadRetryWindowSeconds(budget: number): number {
  let total = 0;
  for (let attempt = 1; attempt < budget; attempt++) total += sfLeadRetryDelaySeconds(attempt, budget, budget, () => 0);
  return total;
}
