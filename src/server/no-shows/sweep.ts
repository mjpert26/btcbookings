import "server-only";
import { service, type Sql } from "@/server/db/client";
import {
  REP_NO_SHOW_DUE_AFTER_END_MS,
  REP_NO_SHOW_RECHECK_MAX_AGE_MS,
  REP_NO_SHOW_SWEEP_BATCH,
  REP_NO_SHOW_SWEEP_LOOKBACK_MS,
} from "@/lib/no-show-rules";
import { enqueueRepNoShowCheck } from "@/server/no-shows/job-enqueue";
import { launchSwitchesIn } from "@/server/settings/switches";

/**
 * The rep no-show sweep (spec 6.3), run at the start of every /api/cron/salesforce-jobs run, in
 * one transaction on the service connection. Nothing is selected or enqueued while the effective
 * mode is off (REP_NO_SHOW_MODE off, or REP_NO_SHOW_SINCE missing).
 *
 * - First checks: bookings that are confirmed, flagged, or cancelled at or after their start (so
 *   no cancellation path removes a booking from the check), not imported, due (end + 30 minutes),
 *   and that ended no more than 24 hours ago and not before REP_NO_SHOW_SINCE. Oldest first, at
 *   most REP_NO_SHOW_SWEEP_BATCH per run.
 * - Re-checks: bookings whose latest check found a merchant no-show, that now have no active
 *   merchant mark, and whose last undo is at most 30 days old. They get attempt + 1 with the
 *   original due time, so marking and then undoing cannot dodge the check. A check records
 *   merchant_no_show only under the booking lock while a mark is active, and an undo takes the
 *   same lock, so "no active mark now" already proves the undo came after the check. undone_at is
 *   not compared with checked_at: both are transaction start times, and an undo whose transaction
 *   began before the check's can commit after it with the earlier time.
 *
 * Each new check row gets its rep_no_show_check job in the same transaction.
 */

export type SweepReport = { firstChecks: number; rechecks: number; mode: "off" | "record" | "notify" };

type Selected = { booking_id: string; attempt: number };

export async function runRepNoShowSweep(opts: { sql?: Sql; now?: Date } = {}): Promise<SweepReport> {
  const sql = opts.sql ?? service();
  return (await sql.begin(async (tx) => {
    const switches = await launchSwitchesIn(tx);
    if (switches.repNoShowMode === "off" || !switches.repNoShowSince) return { firstChecks: 0, rechecks: 0, mode: "off" };
    const [{ now }] = await tx<{ now: Date }[]>`select coalesce(${opts.now ?? null}::timestamptz, now()) as now`;
    const dueBefore = new Date(now.getTime() - REP_NO_SHOW_DUE_AFTER_END_MS);
    const endedAfter = new Date(Math.max(now.getTime() - REP_NO_SHOW_SWEEP_LOOKBACK_MS, switches.repNoShowSince.getTime()));

    const first = await tx<Selected[]>`
      insert into app.rep_no_show_checks (booking_id, attempt, due_at, outcome)
      select b.id, 1, b.end_at + make_interval(secs => ${REP_NO_SHOW_DUE_AFTER_END_MS / 1000}), 'pending'
      from app.bookings b
      where b.import_source is null
        and b.status in ('confirmed', 'flagged', 'cancelled')
        and (b.status <> 'cancelled' or b.cancelled_at >= b.start_at)
        and b.end_at <= ${dueBefore}
        and b.end_at >= ${endedAfter}
        and not exists (select 1 from app.rep_no_show_checks c where c.booking_id = b.id)
      order by b.end_at, b.id
      limit ${REP_NO_SHOW_SWEEP_BATCH}
      on conflict (booking_id, attempt) do nothing
      returning booking_id, attempt
    `;

    const room = REP_NO_SHOW_SWEEP_BATCH - first.length;
    const rechecks = room <= 0
      ? []
      : await tx<Selected[]>`
          insert into app.rep_no_show_checks (booking_id, attempt, due_at, outcome)
          select c.booking_id, c.attempt + 1, c.due_at, 'pending'
          from app.rep_no_show_checks c
          join app.bookings b on b.id = c.booking_id and b.import_source is null
          where c.outcome = 'merchant_no_show'
            and not exists (select 1 from app.rep_no_show_checks n where n.booking_id = c.booking_id and n.attempt > c.attempt)
            and not exists (
              select 1 from app.booking_no_shows m
              where m.booking_id = c.booking_id and m.kind = 'merchant' and m.undone_at is null
            )
            and exists (
              select 1 from app.booking_no_shows m
              where m.booking_id = c.booking_id and m.kind = 'merchant'
                and m.undone_at >= ${new Date(now.getTime() - REP_NO_SHOW_RECHECK_MAX_AGE_MS)}
            )
          order by c.due_at, c.booking_id
          limit ${room}
          on conflict (booking_id, attempt) do nothing
          returning booking_id, attempt
        `;

    for (const r of [...first, ...rechecks]) await enqueueRepNoShowCheck(tx, { bookingId: r.booking_id, attempt: r.attempt });
    return { firstChecks: first.length, rechecks: rechecks.length, mode: switches.repNoShowMode };
  })) as SweepReport;
}
