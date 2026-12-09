import "server-only";
import { service, type Sql } from "@/server/db/client";
import { backoffSeconds } from "@/server/jobs/queue";
import { logError } from "@/server/errors/log";
import {
  DeferJobError,
  PermanentJobError,
  RetryAfterError,
  type AttemptLog,
  type JobHandler,
  type JobRow,
} from "@/server/jobs/types";

/**
 * How long a claimed job stays locked. It is longer than the 60-second limit of the cron
 * routes that run jobs, so a job is only claimed again after the invocation that ran it
 * has ended.
 */
export const LOCK_SECONDS = 90;

/**
 * Time kept free for the last job of a cron invocation. A route passes
 * deadlineMs = maxDuration * 1000 - JOB_HEADROOM_MS, so no job starts within the last
 * 15 seconds before the platform stops the function.
 */
export const JOB_HEADROOM_MS = 15_000;

/** Error recorded for an attempt whose worker stopped before the attempt finished. */
export const WORKER_STOPPED_ERROR = "The worker stopped before the attempt finished";

export type WorkerReport = { claimed: number; succeeded: number; retried: number; dead: number; unknownKind: number };

type ClaimedJob = JobRow & { status: "running" | "dead"; stale: boolean };

/**
 * Claims the next ready job of the given kinds with FOR UPDATE SKIP LOCKED, so overlapping
 * workers never run the same job twice. Ready means pending or failed with run_at in the
 * past, or running with an expired lock (its worker stopped). The oldest run_at comes
 * first, so the jobs of one booking run in the order they were enqueued. With `firstKind`,
 * ready jobs of that kind come before all others (still oldest run_at first within each group).
 *
 * A job claimed again after its worker stopped during the final attempt is marked dead
 * instead of being run again.
 */
async function claimNext(sql: Sql, kinds: string[], firstKind?: string): Promise<ClaimedJob | null> {
  const order = firstKind ? sql`(kind = ${firstKind}) desc, run_at` : sql`run_at`;
  const [job] = await sql<ClaimedJob[]>`
    with next as (
      select id, status = 'running' as stale from app.jobs
      where kind = any(${kinds})
        and ((status in ('pending', 'failed') and run_at <= now())
             or (status = 'running' and locked_until < now()))
      order by ${order}
      limit 1
      for update skip locked
    )
    update app.jobs j set
      status = (case when next.stale and j.attempts >= j.max_attempts then 'dead' else 'running' end)::app.job_status,
      attempts = case when next.stale and j.attempts >= j.max_attempts then j.attempts else j.attempts + 1 end,
      locked_until = case when next.stale and j.attempts >= j.max_attempts then null
                          else now() + make_interval(secs => ${LOCK_SECONDS}) end,
      last_error = case when next.stale and j.attempts >= j.max_attempts then ${WORKER_STOPPED_ERROR} else j.last_error end
    from next
    where j.id = next.id
    returning j.id, j.kind, j.payload, j.attempts, j.max_attempts, j.idempotency_key, j.booking_id, j.team_id,
              j.status, next.stale
  `;
  return job ?? null;
}

/**
 * Runs ready jobs one at a time, in run_at order, with the registered handlers. The
 * deadline is checked before each job: no job starts after deadlineMs, so a caller with a
 * hard time limit sets deadlineMs to that limit minus JOB_HEADROOM_MS. Because jobs are
 * claimed one at a time, none is left claimed but not started when the deadline passes.
 * `maxJobs` stops after that many claims (the Salesforce lane re-reads its circuit breakers
 * between jobs). `firstKind` claims ready jobs of that kind before the others.
 */
export async function runJobs(
  handlers: Record<string, JobHandler>,
  opts: { deadlineMs?: number; kinds?: string[]; sql?: Sql; maxJobs?: number; firstKind?: string } = {},
): Promise<WorkerReport> {
  const sql = opts.sql ?? service();
  const deadline = Date.now() + (opts.deadlineMs ?? 45_000);
  const report: WorkerReport = { claimed: 0, succeeded: 0, retried: 0, dead: 0, unknownKind: 0 };
  const kinds = opts.kinds ?? Object.keys(handlers);

  while (Date.now() < deadline && report.claimed < (opts.maxJobs ?? Number.POSITIVE_INFINITY)) {
    const claimed = await claimNext(sql, kinds, opts.firstKind);
    if (!claimed) break;
    report.claimed++;
    const { status, stale, ...job } = claimed;
    if (stale) {
      // The previous attempt was cut off before it could record its outcome.
      await sql`
        insert into app.job_attempts (job_id, attempt_no, error)
        values (${job.id}, ${status === "dead" ? job.attempts : job.attempts - 1}, ${WORKER_STOPPED_ERROR})
      `;
    }
    if (status === "dead") {
      await logJobFailure(sql, job, new Error(WORKER_STOPPED_ERROR), "dead");
      report.dead++;
      continue;
    }
    const outcome = await executeJob(sql, handlers, job);
    report[outcome]++;
  }
  return report;
}

export async function executeJob(
  sql: Sql,
  handlers: Record<string, JobHandler>,
  job: JobRow,
): Promise<"succeeded" | "retried" | "dead" | "unknownKind"> {
  const handler = handlers[job.kind];
  const started = Date.now();
  let log: AttemptLog = {};
  const ctx = { log: (e: AttemptLog) => void (log = { ...log, ...e }) };

  const recordAttempt = (error: string | null) => sql`
    insert into app.job_attempts (job_id, attempt_no, request_summary, response_code, error, duration_ms)
    values (${job.id}, ${job.attempts}, ${log.request ? sql.json(log.request as never) : null},
            ${log.responseCode ?? null}, ${error}, ${Date.now() - started})
  `;

  if (!handler) {
    await sql`update app.jobs set status = 'dead', last_error = ${"No handler for kind " + job.kind}, locked_until = null where id = ${job.id}`;
    await logJobFailure(sql, job, new Error(`No handler for kind ${job.kind}`), "dead");
    return "unknownKind";
  }

  try {
    const out = await handler(job, ctx);
    await recordAttempt(null);
    await sql`
      update app.jobs set status = 'succeeded', locked_until = null, last_error = null,
             result = ${out && out.result ? sql.json(out.result as never) : null}
      where id = ${job.id}
    `;
    return "succeeded";
  } catch (err) {
    const message = (err as Error).message?.slice(0, 1000) ?? String(err);
    if (err instanceof DeferJobError) {
      // Not a failure: give the attempt back and run again after the delay.
      await sql`
        update app.jobs set status = 'pending', attempts = greatest(attempts - 1, 0), locked_until = null,
               last_error = ${message}, run_at = now() + make_interval(secs => ${Math.max(1, Math.ceil(err.delaySeconds))})
        where id = ${job.id}
      `;
      return "retried";
    }
    await recordAttempt(message);
    const permanent = err instanceof PermanentJobError;
    if (permanent || job.attempts >= job.max_attempts) {
      const result = permanent && (err as PermanentJobError).result ? sql.json((err as PermanentJobError).result as never) : null;
      await sql`
        update app.jobs set status = 'dead', locked_until = null, last_error = ${message},
               result = coalesce(${result}, result)
        where id = ${job.id}
      `;
      await logJobFailure(sql, job, err, "dead");
      return "dead";
    }
    const delay = err instanceof RetryAfterError ? err.retryAfterSeconds : backoffSeconds(job.attempts);
    await sql`
      update app.jobs set status = 'failed', locked_until = null, last_error = ${message},
             run_at = now() + make_interval(secs => ${delay})
      where id = ${job.id}
    `;
    await logJobFailure(sql, job, err, "retried");
    return "retried";
  }
}

/**
 * Records a failed attempt in the error log. Only the job kind and attempt counters are
 * stored; the payload may hold personal data and is never logged.
 */
function logJobFailure(sql: Sql, job: JobRow, err: unknown, outcome: "retried" | "dead"): Promise<void> {
  return logError(err, {
    source: "job",
    route: job.kind,
    db: sql,
    context: { jobKind: job.kind, jobId: job.id, attempt: job.attempts, maxAttempts: job.max_attempts, outcome },
  });
}
