import "server-only";
import type { Db } from "@/server/db/client";
import { resolvePageSettings } from "@/server/teams/page-settings";
import type { NoteQuestion } from "@/server/salesforce/settings";

/**
 * Booking data the Salesforce lead job and the partner email job load to build the lead
 * payload (buildLeadPayload). Both run without a signed-in user, so pass the service
 * connection or a transaction on it.
 */

export type LeadBookingRow = {
  id: string;
  event_type_id: string;
  event_type_name: string;
  status: string;
  start_at: Date;
  end_at: Date;
  invitee_name: string;
  invitee_email: string;
  invitee_phone: string | null;
  invitee_timezone: string;
  language: string;
  sf_lead_id: string | null;
  rescheduled_from_id: string | null;
  import_source: string | null;
  team_name: string | null;
  team_page_settings: unknown;
};

export async function loadBooking(db: Db, bookingId: string): Promise<LeadBookingRow | null> {
  // A variant normally carries its parent's team; the parent's is used when it does not.
  const [b] = await db<LeadBookingRow[]>`
    select b.id, b.event_type_id, et.name as event_type_name, b.status, b.start_at, b.end_at,
           b.invitee_name, b.invitee_email::text as invitee_email, b.invitee_phone, b.invitee_timezone,
           b.language, b.sf_lead_id, b.rescheduled_from_id, b.import_source,
           t.name as team_name, t.page_settings as team_page_settings
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    left join app.event_types pet on pet.id = et.parent_event_type_id
    left join app.teams t on t.id = coalesce(et.team_id, pet.team_id)
    where b.id = ${bookingId}
  `;
  return b ?? null;
}

export type LatestBooking = { id: string; status: string; start_at: Date };

/**
 * The newest booking of the reschedule chain that starts at this booking: the booking itself
 * when it was never rescheduled, otherwise the booking it was last rescheduled to. Partner
 * emails use it, so a booking that was rescheduled and then cancelled gets none, and the
 * Meeting Booked email shows the current time. forUpdate locks that booking's row.
 */
export async function latestRescheduledBooking(db: Db, bookingId: string, opts: { forUpdate?: boolean } = {}): Promise<LatestBooking | null> {
  const [b] = await db<LatestBooking[]>`
    with recursive later(id, depth) as (
      select id, 0 from app.bookings where id = ${bookingId}
      union all
      select b.id, l.depth + 1 from app.bookings b join later l on b.rescheduled_from_id = l.id
      where l.depth < 100
    )
    select b.id, b.status, b.start_at from app.bookings b
    where b.id = (
      select l.id from later l join app.bookings x on x.id = l.id
      order by l.depth desc, x.created_at desc, x.id desc
      limit 1
    )
    ${opts.forUpdate ? db`for update of b` : db``}
  `;
  return b ?? null;
}

/**
 * The booking's primary host. A rescheduled booking has no active host any more; its hosts
 * at the time of the reschedule (not reassigned away) are used instead.
 */
export async function loadPrimaryHost(db: Db, bookingId: string): Promise<{ email: string; name: string } | null> {
  const [h] = await db<{ email: string; name: string }[]>`
    select u.email::text as email, u.name
    from app.booking_hosts bh
    join app.users u on u.id = bh.user_id
    join app.bookings b on b.id = bh.booking_id
    where bh.booking_id = ${bookingId}
      and (bh.active or (b.status = 'rescheduled' and bh.reassigned_at is null))
    order by bh.active desc, (bh.role = 'primary') desc, u.email
    limit 1
  `;
  return h ?? null;
}

/** Answers by question key, plus the metadata of the questions that still exist. */
export async function loadAnswers(db: Db, bookingId: string): Promise<{ answers: Record<string, string>; questions: NoteQuestion[] }> {
  const rows = await db<{ question_key: string; value: string; type: string | null; label: Record<string, string> | null; position: number | null }[]>`
    select a.question_key, a.value, q.type::text as type, q.label, q.position
    from app.booking_answers a left join app.event_type_questions q on q.id = a.question_id
    where a.booking_id = ${bookingId}
  `;
  return {
    answers: Object.fromEntries(rows.map((r) => [r.question_key, r.value])),
    questions: rows
      .filter((r) => r.type !== null)
      .map((r) => ({ key: r.question_key, type: r.type, label: r.label, position: r.position })),
  };
}

/** The partner (team) of the booking's page for the lead payload, or null for an individual page. */
export function leadPartner(booking: Pick<LeadBookingRow, "team_name" | "team_page_settings">): { displayName: string } | null {
  return booking.team_name ? { displayName: resolvePageSettings(booking.team_page_settings).displayName ?? booking.team_name } : null;
}
