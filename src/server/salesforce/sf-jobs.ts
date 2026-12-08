import "server-only";
import { z } from "zod";
import { withUser, type DbActor } from "@/server/db/client";
import { writeAdminOnlyAudit } from "@/server/booking/audit";
import type { JobRow } from "@/server/jobs/types";
import { SALESFORCE_JOB_KINDS, type SalesforceJobKind } from "@/server/jobs/kinds";
import { REP_NO_SHOW_CHECK_MAX_ATTEMPTS } from "@/server/no-shows/job-enqueue";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";

/**
 * Admin retries of Salesforce lane jobs (spec section 7), through app.retry_sf_job and
 * app.retry_sf_jobs under the admin's row-level security. Each writes its admin-only audit
 * entry (sf_job.retry, sf_job.retry_bulk) in the same transaction. Admin > Salesforce jobs
 * (work package F) calls these.
 *
 * Skipped outcomes are succeeded jobs and are not retried here: an admin redoes an owner sync
 * with Re-sync Salesforce owner.
 */

export type SfJobRetryErrorCode = "forbidden" | "not_found" | "refused" | "rescheduled" | "invalid";

export class SfJobRetryError extends Error {
  constructor(
    readonly code: SfJobRetryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SfJobRetryError";
  }
}

export type SfJobRetryResult = {
  id: string;
  kind: SalesforceJobKind;
  bookingId: string | null;
  status: string;
  attempts: number;
  maxAttempts: number;
  prevStatus: string;
};

/** Attempts a retried job gets: 12 for a rep no-show check, the lead budget otherwise. */
export function sfJobRetryBudget(kind: SalesforceJobKind): number {
  return kind === "rep_no_show_check" ? REP_NO_SHOW_CHECK_MAX_ATTEMPTS : sfLeadMaxAttempts();
}

export function isSalesforceJobKind(value: unknown): value is SalesforceJobKind {
  return typeof value === "string" && (SALESFORCE_JOB_KINDS as readonly string[]).includes(value);
}

function mapRetryError(err: unknown): never {
  const e = err as { code?: string; message?: string };
  switch (e?.code) {
    case "42501":
      throw new SfJobRetryError("forbidden", "Only admins can retry Salesforce jobs.");
    case "P0002":
      throw new SfJobRetryError("not_found", "Job not found.");
    case "55000":
      throw new SfJobRetryError("refused", String(e.message ?? "This job cannot be retried."));
    case "BTC01":
      throw new SfJobRetryError("rescheduled", "This booking was rescheduled. Retry the Salesforce job of the new booking instead.");
    case "22023":
      throw new SfJobRetryError("invalid", String(e.message ?? "The request is invalid."));
    default:
      throw err;
  }
}

/** Retries one dead or failed lane job. An id that is not a uuid is not found. */
export async function retrySfJob(actor: DbActor, jobId: string): Promise<SfJobRetryResult> {
  if (!z.uuid().safeParse(jobId).success) throw new SfJobRetryError("not_found", "Job not found.");
  const actorUserId = typeof actor === "string" ? actor : actor.id;
  try {
    return await withUser(actor, async (tx) => {
      const [job] = await tx<Pick<JobRow, "kind">[]>`select kind from app.sf_jobs where id = ${jobId}`;
      if (!job || !isSalesforceJobKind(job.kind)) throw new SfJobRetryError("not_found", "Job not found.");
      const [row] = await tx<
        { id: string; kind: SalesforceJobKind; booking_id: string | null; status: string; attempts: number; max_attempts: number; prev_status: string }[]
      >`
        select id, kind, booking_id, status::text as status, attempts, max_attempts, prev_status::text as prev_status
        from app.retry_sf_job(${jobId}, ${sfJobRetryBudget(job.kind)})
      `;
      await writeAdminOnlyAudit(tx, {
        action: "sf_job.retry",
        entityId: row.id,
        actorUserId,
        before: { status: row.prev_status },
        after: { kind: row.kind, bookingId: row.booking_id, status: row.status, maxAttempts: row.max_attempts },
      });
      return {
        id: row.id,
        kind: row.kind,
        bookingId: row.booking_id,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        prevStatus: row.prev_status,
      };
    });
  } catch (err) {
    if (err instanceof SfJobRetryError) throw err;
    mapRetryError(err);
  }
}

/**
 * Retries up to 500 dead jobs of one kind created in [from, to), applying each job's refusals.
 * `from` and `to` must be valid Dates.
 */
export async function retrySfJobs(
  actor: DbActor,
  input: { kind: SalesforceJobKind; from: Date; to: Date },
): Promise<{ retried: number; refused: number }> {
  if (!isSalesforceJobKind(input.kind)) throw new SfJobRetryError("invalid", "Unknown Salesforce job kind.");
  if (!z.date().safeParse(input.from).success || !z.date().safeParse(input.to).success) {
    throw new SfJobRetryError("invalid", "The range needs a valid start and end.");
  }
  const actorUserId = typeof actor === "string" ? actor : actor.id;
  try {
    return await withUser(actor, async (tx) => {
      const [r] = await tx<{ retried: number; refused: number }[]>`
        select retried, refused from app.retry_sf_jobs(${input.kind}, ${input.from}, ${input.to}, ${sfJobRetryBudget(input.kind)})
      `;
      await writeAdminOnlyAudit(tx, {
        action: "sf_job.retry_bulk",
        entityId: input.kind,
        actorUserId,
        after: { kind: input.kind, from: input.from.toISOString(), to: input.to.toISOString(), retried: r.retried, refused: r.refused },
      });
      return { retried: r.retried, refused: r.refused };
    });
  } catch (err) {
    if (err instanceof SfJobRetryError) throw err;
    mapRetryError(err);
  }
}
