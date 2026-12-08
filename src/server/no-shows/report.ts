import "server-only";
import { z } from "zod";
import { withSessionUser } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { can } from "@/lib/permissions";
import type { RepNoShowOutcome } from "@/lib/launch-reasons";
import { aggregateNoShowReport, reportRange, type NoShowReport, type NoShowReportFact, type ReportRange } from "@/lib/no-show-report";

/**
 * Data of the no-show report (/admin/no-shows, spec 6.6), for admins and managers
 * (bookings.read_all). One fact per booking is read under the viewer's row-level security and
 * aggregated per rep by aggregateNoShowReport(). Reads only rep names, counts and reason codes:
 * no invitee details, notes, Salesforce Ids or Task Ids.
 *
 * A booking counts when it is not imported, started in the range (the viewer's zone), has ended,
 * and is confirmed or flagged, or was cancelled at or after its start: the bookings the rep
 * no-show sweep selects (spec 6.3).
 */

export class NoShowReportForbiddenError extends Error {
  constructor() {
    super("Only admins and managers can open the no-show report.");
    this.name = "NoShowReportForbiddenError";
  }
}

const inputSchema = z.object({
  from: z.string().max(10).optional().catch(undefined),
  to: z.string().max(10).optional().catch(undefined),
  team: z.string().uuid().optional().catch(undefined),
});

export type NoShowReportPage = {
  range: ReportRange;
  /** The team filter, or null for every team. */
  team: { id: string; name: string } | null;
  /** Every team, for the filter. */
  teams: { id: string; name: string }[];
  report: NoShowReport;
};

type FactRow = {
  id: string;
  start_at: Date;
  created_at: Date;
  status: "confirmed" | "flagged" | "cancelled";
  cancelled_at: Date | null;
  rep_user_id: string | null;
  rep_name: string | null;
  primary_assignment: string | null;
  primary_assigned_at: Date | null;
  check_outcome: RepNoShowOutcome | null;
  check_reason: string | null;
  late_action: boolean;
  merchant_no_show: boolean;
  rep_mode: "record" | "notify" | null;
  rep_active: boolean | null;
  rep_dispute_open: boolean | null;
};

export async function loadNoShowReport(user: SessionUser, input: Record<string, unknown>, opts: { now?: Date } = {}): Promise<NoShowReportPage> {
  if (!can(user.role, "bookings.read_all")) throw new NoShowReportForbiddenError();
  const now = opts.now ?? new Date();
  const q = inputSchema.parse(input);
  const range = reportRange(q, user.timezone, now);

  return withSessionUser(user, async (tx) => {
    const teams = await tx<{ id: string; name: string }[]>`select id, name from app.teams order by name, id`;
    const team = q.team ? (teams.find((t) => t.id === q.team) ?? null) : null;

    const rows = await tx<FactRow[]>`
      select b.id, b.start_at, b.created_at, b.status, b.cancelled_at,
             ru.id as rep_user_id, ru.name as rep_name,
             ph.assignment as primary_assignment, ph.assigned_at as primary_assigned_at,
             chk.outcome as check_outcome, chk.reason as check_reason,
             coalesce(jsonb_typeof(chk.evidence -> 'lateAction') = 'object', false) as late_action,
             exists (
               select 1 from app.booking_no_shows mn
               where mn.booking_id = b.id and mn.kind = 'merchant' and mn.undone_at is null
             ) as merchant_no_show,
             rn.mode as rep_mode,
             case when rn.id is null then null else rn.undone_at is null end as rep_active,
             case when rn.id is null then null else rn.disputed_at is not null and rn.dispute_closed_at is null end as rep_dispute_open
      from app.bookings b
      join app.event_types et on et.id = b.event_type_id
      left join lateral (
        select c.rep_user_id, c.outcome, c.reason, c.evidence
        from app.rep_no_show_checks c
        where c.booking_id = b.id
        order by c.attempt desc
        limit 1
      ) chk on true
      left join app.booking_no_shows rn on rn.booking_id = b.id and rn.kind = 'rep'
      left join lateral (
        select bh.user_id, bh.assignment, bh.assigned_at
        from app.booking_hosts bh
        where bh.booking_id = b.id and bh.role = 'primary' and bh.reassigned_at is null
        order by bh.active desc, bh.assigned_at desc nulls last
        limit 1
      ) ph on true
      left join app.users ru on ru.id = coalesce(rn.user_id, chk.rep_user_id, ph.user_id)
      where b.import_source is null
        and b.start_at >= ${range.fromAt} and b.start_at < ${range.toAt}
        and b.end_at <= ${now}
        and (b.status in ('confirmed', 'flagged') or (b.status = 'cancelled' and b.cancelled_at >= b.start_at))
        ${team ? tx`and et.team_id = ${team.id}` : tx``}
    `;

    const facts: NoShowReportFact[] = rows.map((r) => ({
      bookingId: r.id,
      startAt: r.start_at,
      createdAt: r.created_at,
      status: r.status,
      cancelledAt: r.cancelled_at,
      repUserId: r.rep_user_id,
      repName: r.rep_name,
      primaryAssignment: r.primary_assignment,
      primaryAssignedAt: r.primary_assigned_at,
      checkOutcome: r.check_outcome,
      checkReason: r.check_reason,
      lateAction: r.late_action,
      merchantNoShow: r.merchant_no_show,
      rep: r.rep_mode ? { mode: r.rep_mode, active: Boolean(r.rep_active), disputeOpen: Boolean(r.rep_dispute_open) } : null,
    }));
    return { range, team, teams, report: aggregateNoShowReport(facts) };
  });
}
