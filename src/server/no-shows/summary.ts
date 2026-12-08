import "server-only";
import { z } from "zod";
import type { Db, Tx } from "@/server/db/client";

/**
 * No-show data of bookings as the REST API, MCP and the booking pages show it (spec 6.6). Read
 * in the caller's row-level security transaction, so record-mode rep rows and check rows appear
 * only for managers and admins. Never includes sf_task_id.
 */

export type MerchantNoShowSummary = {
  id: string;
  markedAt: string;
  markedBy: { id: string; name: string } | null;
  source: string;
  note: string | null;
};

export type RepNoShowSummary = {
  id: string;
  recordedAt: string;
  user: { id: string; name: string };
  mode: "record" | "notify";
  disputedAt: string | null;
  disputeClosedAt: string | null;
  cleared: { at: string; by: { id: string; name: string } | null; reason: string | null } | null;
};

export type BookingNoShows = { merchant: MerchantNoShowSummary | null; rep: RepNoShowSummary | null };

export type RepNoShowCheckSummary = { outcome: string; reason: string | null; checkedAt: string | null };

export type BookingNoShowInfo = { noShows: BookingNoShows; repNoShowCheck: RepNoShowCheckSummary | null };

export const EMPTY_NO_SHOW_INFO: BookingNoShowInfo = { noShows: { merchant: null, rep: null }, repNoShowCheck: null };

type Row = {
  id: string;
  booking_id: string;
  kind: "merchant" | "rep";
  created_at: Date;
  marked_by: string | null;
  marked_by_name: string | null;
  source: string;
  note: string | null;
  user_id: string | null;
  user_name: string | null;
  mode: "record" | "notify" | null;
  disputed_at: Date | null;
  dispute_closed_at: Date | null;
  undone_at: Date | null;
  undone_by: string | null;
  undone_by_name: string | null;
  undo_reason: string | null;
};

/**
 * The active merchant mark and the rep record (active or cleared) of each booking, and its
 * latest rep no-show check. Bookings without any get EMPTY_NO_SHOW_INFO.
 */
export async function loadBookingNoShows(tx: Tx, bookingIds: string[]): Promise<Map<string, BookingNoShowInfo>> {
  const out = new Map<string, BookingNoShowInfo>();
  if (!bookingIds.length) return out;
  const rows = await tx<Row[]>`
    select n.id, n.booking_id, n.kind, n.created_at, n.marked_by, mb.name as marked_by_name, n.source, n.note,
           n.user_id, ru.name as user_name, n.mode, n.disputed_at, n.dispute_closed_at,
           n.undone_at, n.undone_by, ub.name as undone_by_name, n.undo_reason
    from app.booking_no_shows n
    left join app.users mb on mb.id = n.marked_by
    left join app.users ru on ru.id = n.user_id
    left join app.users ub on ub.id = n.undone_by
    where n.booking_id = any(${bookingIds}::uuid[])
      and (n.kind = 'rep' or n.undone_at is null)
  `;
  const checks = await tx<{ booking_id: string; outcome: string; reason: string | null; checked_at: Date | null }[]>`
    select distinct on (c.booking_id) c.booking_id, c.outcome, c.reason, c.checked_at
    from app.rep_no_show_checks c
    where c.booking_id = any(${bookingIds}::uuid[])
    order by c.booking_id, c.attempt desc
  `;
  const info = (id: string): BookingNoShowInfo => {
    let v = out.get(id);
    if (!v) {
      v = { noShows: { merchant: null, rep: null }, repNoShowCheck: null };
      out.set(id, v);
    }
    return v;
  };
  for (const r of rows) {
    if (r.kind === "merchant") {
      info(r.booking_id).noShows.merchant = {
        id: r.id,
        markedAt: r.created_at.toISOString(),
        markedBy: r.marked_by ? { id: r.marked_by, name: r.marked_by_name ?? "Unknown user" } : null,
        source: r.source,
        note: r.note,
      };
    } else {
      info(r.booking_id).noShows.rep = {
        id: r.id,
        recordedAt: r.created_at.toISOString(),
        user: { id: r.user_id!, name: r.user_name ?? "Unknown user" },
        mode: r.mode!,
        disputedAt: r.disputed_at?.toISOString() ?? null,
        disputeClosedAt: r.dispute_closed_at?.toISOString() ?? null,
        cleared: r.undone_at
          ? { at: r.undone_at.toISOString(), by: r.undone_by ? { id: r.undone_by, name: r.undone_by_name ?? "Unknown user" } : null, reason: r.undo_reason }
          : null,
      };
    }
  }
  for (const c of checks) {
    info(c.booking_id).repNoShowCheck = { outcome: c.outcome, reason: c.reason, checkedAt: c.checked_at?.toISOString() ?? null };
  }
  return out;
}

/** Values of the noShow filter (REST, MCP and the bookings list). */
export const NO_SHOW_FILTERS = ["merchant", "rep", "rep_disputed", "any", "none"] as const;
export type NoShowFilter = (typeof NO_SHOW_FILTERS)[number];
export const noShowFilterSchema = z.enum(NO_SHOW_FILTERS);

/**
 * The SQL condition of a noShow filter on a query whose bookings alias is `b`, starting with
 * "and". Only active rows count; under row-level security, record-mode rep rows match only for
 * managers and admins.
 */
export function noShowFilterSql(db: Db, filter: NoShowFilter | undefined) {
  const active = (kind: "merchant" | "rep" | null, disputed = false) => db`
    exists (
      select 1 from app.booking_no_shows ns
      where ns.booking_id = b.id and ns.undone_at is null
        ${kind ? db`and ns.kind = ${kind}` : db``}
        ${disputed ? db`and ns.disputed_at is not null and ns.dispute_closed_at is null` : db``}
    )
  `;
  switch (filter) {
    case "merchant":
      return db`and ${active("merchant")}`;
    case "rep":
      return db`and ${active("rep")}`;
    case "rep_disputed":
      return db`and ${active("rep", true)}`;
    case "any":
      return db`and ${active(null)}`;
    case "none":
      return db`and not ${active(null)}`;
    default:
      return db``;
  }
}
