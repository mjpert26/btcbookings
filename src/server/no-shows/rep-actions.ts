import "server-only";
import { z } from "zod";
import { codePointLength } from "@/lib/code-points";
import { actorId, withUser, type DbActor, type Tx } from "@/server/db/client";
import { writeAdminOnlyAudit, writeBookingAudit } from "@/server/booking/audit";
import { LAUNCH_API_MESSAGES, type LaunchApiErrorCode } from "@/server/api/errors";
import { noShowErrorCode } from "@/server/no-shows/sql-errors";

/**
 * Admin actions on a rep no-show (spec 6.5), shared by the booking page, the REST API and MCP.
 * They run under the caller's row-level security and call the SECURITY DEFINER functions, which
 * lock the booking row and allow admins only (an admin signed in as someone has that person's
 * rights). The audit entry is written in the same transaction, by the record's mode:
 *
 * - notify rows: booking.rep_no_show_clear / booking.rep_no_show_keep on the booking, readable by
 *   anyone who can read the booking (they can already see the record and its clear reason);
 * - record rows: rep_no_show.clear / rep_no_show.keep (entity rep_no_show), admin-only, so nothing
 *   in a booking's history reveals a record-mode row.
 *
 * Clearing a notify row also queues the Salesforce Task's clear job (inside app.clear_rep_no_show).
 * The keep note is not stored on the row; it lives only in the audit entry.
 */

export class RepNoShowActionError extends Error {
  constructor(
    readonly code: LaunchApiErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RepNoShowActionError";
  }
}

export type RepNoShowClearResult = { noShowId: string; mode: "record" | "notify"; taskJobId: string | null };
export type RepNoShowKeepResult = { noShowId: string; mode: "record" | "notify" };

export const CLEAR_REASON_MESSAGE = "Give a reason of 3 to 500 characters.";
export const KEEP_NOTE_MESSAGE = "Keep the note under 500 characters.";

// Lengths are counted in code points, like char_length() in app.clear_rep_no_show().
export const clearReasonSchema = z
  .string()
  .trim()
  .refine((v) => codePointLength(v) >= 3 && codePointLength(v) <= 500, CLEAR_REASON_MESSAGE);
export const keepNoteSchema = z
  .string()
  .trim()
  .refine((v) => codePointLength(v) <= 500, KEEP_NOTE_MESSAGE)
  .nullish()
  .transform((v) => v || null);

const MESSAGES: Partial<Record<LaunchApiErrorCode, string>> = {
  forbidden: "Only admins can clear or keep a rep no-show.",
  not_found: "Booking not found.",
};

function fail(code: LaunchApiErrorCode, message?: string): never {
  throw new RepNoShowActionError(code, message ?? MESSAGES[code] ?? LAUNCH_API_MESSAGES[code]);
}

function rethrow(err: unknown, nothingActive: string): never {
  if (err instanceof RepNoShowActionError) throw err;
  const code = noShowErrorCode(err, "not_recorded");
  if (!code) throw err;
  fail(code, code === "not_recorded" ? nothingActive : undefined);
}

async function repUserOf(tx: Tx, noShowId: string): Promise<string | null> {
  const [r] = await tx<{ user_id: string | null }[]>`select user_id from app.booking_no_shows where id = ${noShowId}`;
  return r?.user_id ?? null;
}

/** Clears the booking's active rep no-show with a reason (3 to 500 characters). */
export async function clearRepNoShow(actor: DbActor, bookingId: string, rawReason: string): Promise<RepNoShowClearResult> {
  if (!z.uuid().safeParse(bookingId).success) fail("not_found");
  const parsed = clearReasonSchema.safeParse(rawReason ?? "");
  if (!parsed.success) fail("invalid_request", CLEAR_REASON_MESSAGE);
  const reason = parsed.data;
  try {
    return await withUser(actor, async (tx) => {
      const [r] = await tx<{ no_show_id: string; mode: "record" | "notify"; task_job_id: string | null }[]>`
        select no_show_id, mode, task_job_id from app.clear_rep_no_show(${bookingId}, ${reason})
      `;
      const userId = await repUserOf(tx, r.no_show_id);
      if (r.mode === "notify") {
        await writeBookingAudit(tx, {
          action: "booking.rep_no_show_clear",
          bookingId,
          actorUserId: actorId(actor),
          after: { noShowId: r.no_show_id, userId, reason },
        });
      } else {
        await writeAdminOnlyAudit(tx, {
          action: "rep_no_show.clear",
          entityId: r.no_show_id,
          actorUserId: actorId(actor),
          after: { bookingId, userId, reason, mode: "record" },
        });
      }
      return { noShowId: r.no_show_id, mode: r.mode, taskJobId: r.task_job_id };
    });
  } catch (err) {
    rethrow(err, LAUNCH_API_MESSAGES.not_recorded);
  }
}

/** Closes the open dispute of the booking's rep no-show and keeps the record. Web only. */
export async function keepRepNoShow(actor: DbActor, bookingId: string, rawNote: string | null): Promise<RepNoShowKeepResult> {
  if (!z.uuid().safeParse(bookingId).success) fail("not_found");
  const parsed = keepNoteSchema.safeParse(rawNote);
  if (!parsed.success) fail("invalid_request", KEEP_NOTE_MESSAGE);
  const note = parsed.data;
  try {
    return await withUser(actor, async (tx) => {
      const [r] = await tx<{ no_show_id: string; mode: "record" | "notify" }[]>`
        select no_show_id, mode from app.keep_rep_no_show(${bookingId}, ${note})
      `;
      const userId = await repUserOf(tx, r.no_show_id);
      if (r.mode === "notify") {
        await writeBookingAudit(tx, { action: "booking.rep_no_show_keep", bookingId, actorUserId: actorId(actor), after: { noShowId: r.no_show_id, userId, note } });
      } else {
        await writeAdminOnlyAudit(tx, {
          action: "rep_no_show.keep",
          entityId: r.no_show_id,
          actorUserId: actorId(actor),
          after: { bookingId, userId, note, mode: "record" },
        });
      }
      return { noShowId: r.no_show_id, mode: r.mode };
    });
  } catch (err) {
    rethrow(err, "No open dispute on this booking's rep no-show.");
  }
}
