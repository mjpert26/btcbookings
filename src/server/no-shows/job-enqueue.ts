import "server-only";
import { z } from "zod";
import type { Db } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";

/**
 * Enqueuing the rep no-show jobs (spec 6.3, 6.4, 6.5 and 6.7). Handlers: rep_no_show_check and
 * rep_no_show_followup in src/server/no-shows/jobs.ts, sf_rep_no_show_task in
 * src/server/salesforce/no-show-task.ts. All run on the Salesforce lane.
 *
 * Job keys (unique per kind):
 *   rep_no_show_check     <bookingId>:rep_no_show_check:<attempt>
 *   rep_no_show_followup  <bookingId>:rep_no_show_followup:<checkId>
 *   sf_rep_no_show_task   <bookingId>:sf_task:rep_no_show:<noShowId>          (create)
 *                         <bookingId>:sf_task:rep_no_show_clear:<noShowId>    (clear; also enqueued
 *                                                                              by app.clear_rep_no_show)
 */

/** 12 attempts on the lead retry schedule: the 12-hour step repeats, about 74 hours in all. */
export const REP_NO_SHOW_CHECK_MAX_ATTEMPTS = 12;

export const repNoShowCheckPayloadSchema = z.object({ bookingId: z.uuid(), attempt: z.number().int().min(1).max(100) });
export const repNoShowFollowupPayloadSchema = z.object({ bookingId: z.uuid(), checkId: z.uuid() });
export const repNoShowTaskPayloadSchema = z.object({ bookingId: z.uuid(), noShowId: z.uuid(), action: z.enum(["create", "clear"]) });

export type RepNoShowCheckPayload = JobPayloads["rep_no_show_check"];
export type RepNoShowFollowupPayload = JobPayloads["rep_no_show_followup"];
export type RepNoShowTaskPayload = JobPayloads["sf_rep_no_show_task"];

export function repNoShowCheckKey(p: RepNoShowCheckPayload): string {
  return `${p.bookingId}:rep_no_show_check:${p.attempt}`;
}

export function repNoShowFollowupKey(p: RepNoShowFollowupPayload): string {
  return `${p.bookingId}:rep_no_show_followup:${p.checkId}`;
}

export function repNoShowTaskKey(p: RepNoShowTaskPayload): string {
  return p.action === "create"
    ? `${p.bookingId}:sf_task:rep_no_show:${p.noShowId}`
    : `${p.bookingId}:sf_task:rep_no_show_clear:${p.noShowId}`;
}

export async function enqueueRepNoShowCheck(db: Db, p: RepNoShowCheckPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "rep_no_show_check",
    payload: { bookingId: p.bookingId, attempt: p.attempt },
    idempotencyKey: repNoShowCheckKey(p),
    maxAttempts: REP_NO_SHOW_CHECK_MAX_ATTEMPTS,
    bookingId: p.bookingId,
  });
}

/** `runAt` is the check's due_at plus 24 hours (REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS). */
export async function enqueueRepNoShowFollowup(db: Db, p: RepNoShowFollowupPayload & { runAt: Date }): Promise<string | null> {
  return enqueue(db, {
    kind: "rep_no_show_followup",
    payload: { bookingId: p.bookingId, checkId: p.checkId },
    idempotencyKey: repNoShowFollowupKey(p),
    runAt: p.runAt,
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: p.bookingId,
  });
}

export async function enqueueRepNoShowTask(db: Db, p: RepNoShowTaskPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "sf_rep_no_show_task",
    payload: { bookingId: p.bookingId, noShowId: p.noShowId, action: p.action },
    idempotencyKey: repNoShowTaskKey(p),
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: p.bookingId,
  });
}
