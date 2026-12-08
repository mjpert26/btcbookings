import "server-only";
import { service, type Sql } from "@/server/db/client";
import { SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
import { jobHandlers } from "@/server/jobs/registry";
import { RetryAfterError, type JobHandler } from "@/server/jobs/types";
import { runJobs, type WorkerReport } from "@/server/jobs/worker";
import { breakerFor, openBreakers, recordBreakerFailure, recordBreakerSuccess, type BreakerName } from "@/server/salesforce/circuit-breaker";
import { SF_LEAD_TIMEOUT_MS } from "@/server/salesforce/jobs";
import { LEAD_ACTION_TIMEOUT_MS } from "@/server/salesforce/n8n-client";

/**
 * The Salesforce lane (spec section 7): runs SALESFORCE_JOB_KINDS one job at a time, behind the
 * n8n circuit breakers. /api/cron/salesforce-jobs calls it after the rep no-show sweep.
 *
 * Breaker accounting wraps each handler:
 * - the handler returns: success, the breaker closes;
 * - it throws RetryAfterError or a subclass (N8nTransientError, the lead job's retryable
 *   errors, a 429 with Retry-After): a transient n8n failure, counted;
 * - anything else (DeferJobError, PermanentJobError, database errors): not counted.
 * So lane handlers must throw RetryAfterError only for transient n8n failures.
 */

export type LaneReport = WorkerReport & { paused: BreakerName[] };

/**
 * Time kept free at the end of a lane run, in place of the main worker's JOB_HEADROOM_MS: the
 * longest n8n request (sf_lead_create's 20 seconds) plus 10 seconds for the job's database work.
 * A job started just before the deadline then finishes, and its timeout reaches the circuit
 * breaker, before the platform stops the function. /api/cron/salesforce-jobs passes
 * deadlineMs = maxDuration * 1000 - SALESFORCE_LANE_HEADROOM_MS - elapsed.
 */
export const SALESFORCE_LANE_HEADROOM_MS = Math.max(SF_LEAD_TIMEOUT_MS, ...Object.values(LEAD_ACTION_TIMEOUT_MS)) + 10_000;

/** Wraps lane handlers with breaker accounting on `sql`. */
export function withBreakers(handlers: Record<string, JobHandler>, sql: Sql): Record<string, JobHandler> {
  const out: Record<string, JobHandler> = {};
  for (const [kind, handler] of Object.entries(handlers)) {
    const breaker = breakerFor(kind);
    if (!breaker) continue;
    out[kind] = async (job, ctx) => {
      try {
        const result = await handler(job, ctx);
        await recordBreakerSuccess(sql, breaker);
        return result;
      } catch (err) {
        if (err instanceof RetryAfterError) await recordBreakerFailure(sql, breaker);
        throw err;
      }
    };
  }
  return out;
}

/** The registered handlers of the lane's kinds. */
export function laneHandlers(): Record<string, JobHandler> {
  return Object.fromEntries(SALESFORCE_JOB_KINDS.filter((k) => jobHandlers[k]).map((k) => [k, jobHandlers[k]]));
}

/**
 * Runs lane jobs until the deadline, re-reading the breakers before each claim so that an
 * opening breaker stops its kinds at once. `handlers` defaults to the registered ones.
 */
export async function runSalesforceLane(opts: { deadlineMs: number; sql?: Sql; handlers?: Record<string, JobHandler> }): Promise<LaneReport> {
  const sql = opts.sql ?? service();
  const handlers = withBreakers(opts.handlers ?? laneHandlers(), sql);
  const deadline = Date.now() + opts.deadlineMs;
  const report: LaneReport = { claimed: 0, succeeded: 0, retried: 0, dead: 0, unknownKind: 0, paused: [] };

  while (Date.now() < deadline) {
    const open = await openBreakers(sql);
    for (const name of open) if (!report.paused.includes(name)) report.paused.push(name);
    const kinds = Object.keys(handlers).filter((k) => !open.includes(breakerFor(k)!));
    if (!kinds.length) break;
    const r = await runJobs(handlers, { sql, kinds, deadlineMs: deadline - Date.now(), maxJobs: 1 });
    report.claimed += r.claimed;
    report.succeeded += r.succeeded;
    report.retried += r.retried;
    report.dead += r.dead;
    report.unknownKind += r.unknownKind;
    if (r.claimed === 0) break;
  }
  return report;
}
