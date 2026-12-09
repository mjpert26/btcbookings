import { DateTime } from "luxon";
import { isLateAssignment } from "@/lib/no-show-rules";
import { REP_NO_SHOW_ERROR_REASON, type RepNoShowOutcome } from "@/lib/launch-reasons";

/**
 * The no-show report (/admin/no-shows, spec 6.6): the date range and the per-rep aggregation.
 * Pure: the loader in src/server/no-shows/report.ts reads one fact per booking under the viewer's
 * row-level security and passes them here.
 */

/** One booking of the report: started in the range, ended, not imported, held or cancelled at or after its start. */
export type NoShowReportFact = {
  bookingId: string;
  startAt: Date;
  createdAt: Date;
  status: "confirmed" | "flagged" | "cancelled";
  cancelledAt: Date | null;
  /** The rep the booking counts for: the rep row's user, else the check's rep, else the current primary host. */
  repUserId: string | null;
  repName: string | null;
  /** The current primary host row (reassigned_at null): assignment kind and time. */
  primaryAssignment: string | null;
  primaryAssignedAt: Date | null;
  /** The latest rep no-show check of the booking. */
  checkOutcome: RepNoShowOutcome | null;
  checkReason: string | null;
  /** The follow-up read found a user change after the window (spec 6.7). */
  lateAction: boolean;
  /** An active merchant no-show row. */
  merchantNoShow: boolean;
  /** The booking's rep no-show row, active (undone_at null) or cleared. */
  rep: { mode: "record" | "notify"; active: boolean; disputeOpen: boolean } | null;
};

export type NoShowReportRow = {
  /** Null for the "No host" row and the totals row. */
  repUserId: string | null;
  repName: string;
  meetingsEnded: number;
  held: number;
  /** Checks that decided: held plus rep no-show outcomes. */
  evaluated: number;
  /** Active rep no-shows in notify mode. */
  repNoShows: number;
  /** Active rep no-shows in record mode (shadow records). */
  shadow: number;
  openDisputes: number;
  cleared: number;
  merchantNoShows: number;
  /** Not evaluated and error outcomes by reason, most frequent first. Errors use attempts_exhausted. */
  notEvaluated: { reason: string; count: number }[];
  notEvaluatedTotal: number;
  cancelledAfterStart: number;
  /** The current primary host got the booking by a forced swap or a late assignment (spec 6.3 step 7). */
  forcedOrLate: number;
  lateActions: number;
  /** Active rep no-shows (both modes) / evaluated; null when nothing was evaluated. */
  rate: number | null;
};

export type NoShowReport = { rows: NoShowReportRow[]; totals: NoShowReportRow };

function emptyRow(repUserId: string | null, repName: string): NoShowReportRow & { reasons: Map<string, number> } {
  return {
    repUserId,
    repName,
    meetingsEnded: 0,
    held: 0,
    evaluated: 0,
    repNoShows: 0,
    shadow: 0,
    openDisputes: 0,
    cleared: 0,
    merchantNoShows: 0,
    notEvaluated: [],
    notEvaluatedTotal: 0,
    cancelledAfterStart: 0,
    forcedOrLate: 0,
    lateActions: 0,
    rate: null,
    reasons: new Map(),
  };
}

function add(row: ReturnType<typeof emptyRow>, f: NoShowReportFact): void {
  row.meetingsEnded++;
  if (f.checkOutcome === "held") row.held++;
  if (f.checkOutcome === "held" || f.checkOutcome === "rep_no_show") row.evaluated++;
  if (f.checkOutcome === "not_evaluated" || f.checkOutcome === "error") {
    const reason = f.checkOutcome === "error" ? (f.checkReason ?? REP_NO_SHOW_ERROR_REASON) : (f.checkReason ?? "unknown");
    row.reasons.set(reason, (row.reasons.get(reason) ?? 0) + 1);
    row.notEvaluatedTotal++;
  }
  if (f.rep) {
    if (!f.rep.active) row.cleared++;
    else {
      if (f.rep.mode === "notify") row.repNoShows++;
      else row.shadow++;
      if (f.rep.disputeOpen) row.openDisputes++;
    }
  }
  if (f.merchantNoShow) row.merchantNoShows++;
  if (f.status === "cancelled" && f.cancelledAt && f.cancelledAt.getTime() >= f.startAt.getTime()) row.cancelledAfterStart++;
  if (
    f.primaryAssignment === "swap_forced" ||
    isLateAssignment({ assignedAt: f.primaryAssignedAt, bookingCreatedAt: f.createdAt, startAt: f.startAt })
  ) {
    row.forcedOrLate++;
  }
  if (f.lateAction) row.lateActions++;
}

function finish(row: ReturnType<typeof emptyRow>): NoShowReportRow {
  const { reasons, ...rest } = row;
  return {
    ...rest,
    notEvaluated: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    rate: row.evaluated ? (row.repNoShows + row.shadow) / row.evaluated : null,
  };
}

/** Per-rep rows sorted by name (bookings without a rep last), and a totals row. */
export function aggregateNoShowReport(facts: readonly NoShowReportFact[]): NoShowReport {
  const byRep = new Map<string | null, ReturnType<typeof emptyRow>>();
  const totals = emptyRow(null, "All reps");
  for (const f of facts) {
    let row = byRep.get(f.repUserId);
    if (!row) {
      row = emptyRow(f.repUserId, f.repUserId ? (f.repName ?? "Unknown user") : "No host");
      byRep.set(f.repUserId, row);
    }
    add(row, f);
    add(totals, f);
  }
  const rows = [...byRep.values()]
    .sort((a, b) => (a.repUserId === null ? 1 : 0) - (b.repUserId === null ? 1 : 0) || a.repName.localeCompare(b.repName))
    .map(finish);
  return { rows, totals: finish(totals) };
}

export const REPORT_DEFAULT_DAYS = 30;
export const REPORT_MAX_DAYS = 366;

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type ReportRange = {
  /** Inclusive local dates (YYYY-MM-DD) in the viewer's zone. */
  from: string;
  to: string;
  /** Start of `from` and start of the day after `to`, in the viewer's zone. */
  fromAt: Date;
  toAt: Date;
};

function parseDay(value: string | null | undefined, zone: string): DateTime | null {
  if (!value || !DATE_RE.test(value)) return null;
  const day = DateTime.fromISO(value, { zone });
  return day.isValid ? day.startOf("day") : null;
}

/**
 * The report's date range in the viewer's zone: by default the last 30 days, today included. A
 * reversed range is swapped and a range longer than 366 days keeps its last 366 days.
 */
export function reportRange(input: { from?: string | null; to?: string | null }, zone: string, now: Date): ReportRange {
  const today = DateTime.fromJSDate(now, { zone }).startOf("day");
  let to = parseDay(input.to, zone) ?? today;
  let from = parseDay(input.from, zone) ?? to.minus({ days: REPORT_DEFAULT_DAYS });
  if (from > to) [from, to] = [to, from];
  if (to.diff(from, "days").days > REPORT_MAX_DAYS) from = to.minus({ days: REPORT_MAX_DAYS });
  return {
    from: from.toISODate()!,
    to: to.toISODate()!,
    fromAt: from.toJSDate(),
    toAt: to.plus({ days: 1 }).startOf("day").toJSDate(),
  };
}

/**
 * The past bookings of a report row: the range, and the rep, team and no-show filter when given.
 * `repMode` narrows a `rep` filter to notify-mode rows or to record-mode (shadow) rows, so the
 * list matches the Rep no-shows or the Shadow records count.
 */
export function reportBookingsHref(p: {
  from: string;
  to: string;
  host?: string | null;
  team?: string | null;
  noShow?: string | null;
  repMode?: "notify" | "record" | null;
}): string {
  const q = new URLSearchParams({ tab: "past", from: p.from, to: p.to });
  if (p.host) q.set("host", p.host);
  if (p.team) q.set("team", p.team);
  if (p.noShow) q.set("noShow", p.noShow);
  if (p.repMode) q.set("repMode", p.repMode);
  return `/bookings?${q.toString()}`;
}
