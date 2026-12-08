import "server-only";
import { z } from "zod";
import { withUser, type Tx } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { writeBookingAudit } from "@/server/booking/audit";
import { LAUNCH_API_MESSAGES, type LaunchApiErrorCode } from "@/server/api/errors";
import { noShowErrorCode } from "@/server/no-shows/sql-errors";
import { loadBookingNoShows, type BookingNoShows } from "@/server/no-shows/summary";

/**
 * Merchant no-shows (spec 6.2, A12, A23). Marks and undos run as the caller under row-level
 * security: app.mark_merchant_no_show and app.undo_merchant_no_show lock the booking, check who
 * may act (active hosts from the start until 7 days after the end, admins any time) and raise or
 * withdraw a dispute on an active rep record. The booking audit entry is written in the same
 * transaction: booking.merchant_no_show only when a row was created (a replay writes nothing),
 * booking.merchant_no_show_undo on every undo. The note is never audited.
 *
 * Nothing goes to Salesforce, Slack or email; webhooks come from the table trigger.
 *
 * Callers: the booking page wraps calls in audited(fn, user); REST and MCP in
 * inCallerContext(caller, fn). Refusals throw MerchantNoShowError with a launch API error code.
 */

export type MerchantNoShowSurface = "web" | "api" | "mcp";
export type MerchantNoShowActor = { user: SessionUser; surface: MerchantNoShowSurface };

export class MerchantNoShowError extends Error {
  constructor(
    readonly code: LaunchApiErrorCode,
    message: string = LAUNCH_API_MESSAGES[code],
  ) {
    super(message);
    this.name = "MerchantNoShowError";
  }
}

export type MerchantNoShowMarkResult = { noShowId: string; created: boolean; noShows: BookingNoShows };
export type MerchantNoShowUndoResult = { noShowId: string; noShows: BookingNoShows };

/** Runs fn as the actor; no-show function errors become MerchantNoShowError. */
async function asActor<T>(actor: MerchantNoShowActor, bookingId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  // Belt and braces with the BTC24 check in SQL: refuse before opening the transaction.
  if (actor.user.impersonator) throw new MerchantNoShowError("impersonating");
  if (!z.uuid().safeParse(bookingId).success) throw new MerchantNoShowError("not_found");
  try {
    return await withUser(actor.user, fn);
  } catch (err) {
    const code = noShowErrorCode(err, "not_marked");
    if (code) throw new MerchantNoShowError(code);
    throw err;
  }
}

async function noShowsOf(tx: Tx, bookingId: string): Promise<BookingNoShows> {
  return (await loadBookingNoShows(tx, [bookingId])).get(bookingId)?.noShows ?? { merchant: null, rep: null };
}

/** Marks the merchant as a no-show. A second mark returns the active one with created: false. */
export async function markMerchantNoShow(actor: MerchantNoShowActor, bookingId: string, note?: string | null): Promise<MerchantNoShowMarkResult> {
  return asActor(actor, bookingId, async (tx) => {
    const [row] = await tx<{ id: string; created: boolean }[]>`
      select id, created from app.mark_merchant_no_show(${bookingId}, ${note ?? null}, ${actor.surface})
    `;
    if (row.created) {
      await writeBookingAudit(tx, {
        action: "booking.merchant_no_show",
        bookingId,
        actorUserId: actor.user.id,
        via: actor.surface,
        after: { noShowId: row.id, source: actor.surface },
      });
    }
    return { noShowId: row.id, created: row.created, noShows: await noShowsOf(tx, bookingId) };
  });
}

/** Undoes the active merchant no-show (not_marked when there is none). */
export async function undoMerchantNoShow(actor: MerchantNoShowActor, bookingId: string, reason?: string | null): Promise<MerchantNoShowUndoResult> {
  const why = reason?.trim() || null;
  return asActor(actor, bookingId, async (tx) => {
    const [row] = await tx<{ id: string }[]>`select app.undo_merchant_no_show(${bookingId}, ${why}) as id`;
    await writeBookingAudit(tx, {
      action: "booking.merchant_no_show_undo",
      bookingId,
      actorUserId: actor.user.id,
      via: actor.surface,
      after: { noShowId: row.id, reason: why },
    });
    return { noShowId: row.id, noShows: await noShowsOf(tx, bookingId) };
  });
}
