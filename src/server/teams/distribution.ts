import "server-only";
import type { Tx } from "@/server/db/client";

export type DistributionRow = {
  user_id: string;
  name: string;
  booked: number;
  cancelled: number;
  /** Bookings with an active merchant no-show. */
  merchant_no_shows: number;
  /** Bookings with an active rep no-show the viewer can read. */
  rep_no_shows: number;
};

/**
 * The team page's Distribution card (spec 6.6): bookings that started in [fromAt, toAt) on the
 * team's booking pages, per current primary host (reassigned_at null, so a swapped booking counts
 * once, for its new host), with merchant and rep no-show counts. Call it inside the viewer's
 * row-level security transaction (withSessionUser): team admins then count only notify-mode rep
 * no-shows, while managers and admins count record-mode rows too.
 */
export async function loadTeamDistribution(tx: Tx, p: { teamId: string; fromAt: Date; toAt: Date }): Promise<DistributionRow[]> {
  return tx<DistributionRow[]>`
    select bh.user_id, u.name,
           count(*) filter (where b.status in ('confirmed', 'flagged', 'rescheduled'))::int as booked,
           count(*) filter (where b.status = 'cancelled')::int as cancelled,
           count(*) filter (where exists (
             select 1 from app.booking_no_shows ns
             where ns.booking_id = b.id and ns.kind = 'merchant' and ns.undone_at is null
           ))::int as merchant_no_shows,
           count(*) filter (where exists (
             select 1 from app.booking_no_shows ns
             where ns.booking_id = b.id and ns.kind = 'rep' and ns.undone_at is null
           ))::int as rep_no_shows
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id and et.team_id = ${p.teamId}
    join app.booking_hosts bh on bh.booking_id = b.id and bh.role = 'primary' and bh.reassigned_at is null
    join app.users u on u.id = bh.user_id
    where b.start_at >= ${p.fromAt} and b.start_at < ${p.toAt}
    group by bh.user_id, u.name
    order by booked desc, u.name
  `;
}
