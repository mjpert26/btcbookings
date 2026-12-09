import "server-only";
import type { Db } from "@/server/db/client";
import type { EnqueueInput } from "@/server/jobs/types";

/** max_attempts of a job whose kind has no entry in KIND_MAX_ATTEMPTS. */
export const DEFAULT_MAX_ATTEMPTS = 8;

/**
 * max_attempts by job kind, used when the caller does not pass maxAttempts.
 *
 * - Outlook event writes retry for about 3.5 to 7 hours (backoffSeconds, capped at one
 *   hour), so a Graph outage of a few hours does not leave a booking without its event.
 * - A delta sync gives up quickly: the next change notification or the 15-minute cron
 *   starts a new one, so retrying an old one only costs worker time.
 */
export const KIND_MAX_ATTEMPTS: Readonly<Record<string, number>> = {
  graph_event_upsert: 14,
  graph_event_delete: 14,
  graph_delta_sync: 3,
  org_calendar_check: 3,
};

export function maxAttemptsFor(kind: string): number {
  return KIND_MAX_ATTEMPTS[kind] ?? DEFAULT_MAX_ATTEMPTS;
}

/**
 * Adds a job to the outbox. Call it inside the transaction that makes the change so the
 * job exists only if the change commits. Duplicate (kind, idempotencyKey) pairs are ignored.
 * Returns the job id, or null when an identical job already exists.
 *
 * Without runAt the job is due at clock_timestamp(), which increases within a transaction,
 * so jobs enqueued one after another run in that order.
 */
export async function enqueue(db: Db, input: EnqueueInput): Promise<string | null> {
  const rows = await db<{ id: string }[]>`
    insert into app.jobs (kind, payload, idempotency_key, run_at, max_attempts, booking_id, team_id)
    values (${input.kind}, ${db.json(input.payload as never)}, ${input.idempotencyKey ?? null},
            coalesce(${input.runAt ?? null}::timestamptz, clock_timestamp()), ${input.maxAttempts ?? maxAttemptsFor(input.kind)},
            ${input.bookingId ?? null}, ${input.teamId ?? null})
    on conflict (kind, idempotency_key) do nothing
    returning id
  `;
  return rows[0]?.id ?? null;
}

/** Exponential backoff with full jitter: 30s, 60s, 120s ... capped at 1 hour. */
export function backoffSeconds(attempt: number, random = Math.random): number {
  const base = Math.min(30 * 2 ** Math.max(0, attempt - 1), 3600);
  return Math.round(base / 2 + random() * (base / 2));
}
