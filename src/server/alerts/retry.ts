import "server-only";
import { z } from "zod";
import { withUser } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { maxAttemptsFor } from "@/server/jobs/queue";
import { sanitizeText, truncate } from "@/server/errors/sanitize";

export type RetriedJob = { id: string; kind: string; bookingId: string | null; status: string; attempts: number; maxAttempts: number };

/**
 * Re-queues a dead graph_event_upsert, graph_event_delete or email_send job to run now, for
 * an admin, with an audit entry in the same transaction. The attempt counter and history are
 * kept and the ceiling becomes attempts + the kind's usual max_attempts, so the job gets a
 * full new budget (app.retry_dead_job). Errors from the database function keep their SQLSTATE:
 * 42501 not an admin, P0002 not found, 22023 kind not retryable, 55000 not dead.
 */
export async function retryDeadJob(actor: { id: string }, jobId: string): Promise<RetriedJob> {
  z.uuid().parse(jobId);
  return withUser(actor.id, async (tx) => {
    // RLS shows jobs to admins only; app.retry_dead_job checks the role again.
    const [job] = await tx<{ kind: string }[]>`select kind from app.jobs where id = ${jobId}`;
    const extra = maxAttemptsFor(job?.kind ?? "");
    const [row] = await tx<{
      id: string;
      kind: string;
      booking_id: string | null;
      status: string;
      attempts: number;
      max_attempts: number;
      prev_status: string;
      prev_max_attempts: number;
      prev_last_error: string | null;
    }[]>`select * from app.retry_dead_job(${jobId}, ${extra})`;
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: "job.retry",
      entityType: "job",
      entityId: jobId,
      before: {
        status: row.prev_status,
        maxAttempts: row.prev_max_attempts,
        lastError: row.prev_last_error ? truncate(sanitizeText(row.prev_last_error), 500) : null,
      },
      after: { status: row.status, kind: row.kind, attempts: row.attempts, maxAttempts: row.max_attempts, bookingId: row.booking_id },
    });
    return {
      id: row.id,
      kind: row.kind,
      bookingId: row.booking_id,
      status: row.status,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
    };
  });
}
