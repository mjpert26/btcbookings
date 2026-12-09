import "server-only";
import type { Db } from "@/server/db/client";
import { isLocale, type Locale } from "@/i18n/locales";
import { eventPath } from "@/server/booking/load";
import type { PublicBookingView } from "@/server/booking/types";

/** Booking columns the service reads for views, emails and manage flows. */
export type BookingRow = {
  id: string;
  event_type_id: string;
  language: string;
  status: "confirmed" | "cancelled" | "rescheduled" | "flagged";
  start_at: Date;
  end_at: Date;
  invitee_name: string;
  invitee_email: string;
  invitee_phone: string | null;
  invitee_timezone: string;
  location_type: PublicBookingView["locationType"];
  location_detail: string | null;
  online_meeting_url: string | null;
  cancel_reason: string | null;
  rescheduled_from_id: string | null;
  sf_lead_id: string | null;
  sf_lead_status: string | null;
  /** The Lead Id an admin's API booking supplied (never copied into sf_lead_id at insert). */
  sf_lead_id_requested: string | null;
  created_at: Date;
  /** When the invitee agreed to reminder texts (null: no merchant texts). */
  sms_consent_at: Date | null;
};

export async function bookingById(db: Db, id: string, opts: { forUpdate?: boolean } = {}): Promise<BookingRow | null> {
  const [row] = await db<BookingRow[]>`
    select id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email,
           invitee_phone, invitee_timezone, location_type, location_detail, online_meeting_url,
           cancel_reason, rescheduled_from_id, sf_lead_id, sf_lead_status, sf_lead_id_requested, created_at, sms_consent_at
    from app.bookings where id = ${id}
    ${opts.forUpdate ? db`for update` : db``}
  `;
  return row ?? null;
}

export async function bookingIdByTokenHash(db: Db, hash: string): Promise<string | null> {
  const [row] = await db<{ id: string }[]>`select id from app.bookings where manage_token_hash = ${hash}`;
  return row?.id ?? null;
}

export type BookingHostRow = {
  user_id: string;
  name: string;
  email: string;
  photo_url: string | null;
  timezone: string;
  role: "primary" | "collective";
  active: boolean;
  graph_event_id: string | null;
  team_member_id: string | null;
};

/** Hosts of a booking, primary first. `activeOnly` limits to current assignments. */
/**
 * False for a user who was deactivated (or does not exist). Host-directed messages (reminder
 * emails, texts and Slack messages, booking notices) are skipped for them: a departed rep
 * still listed on bookings must not keep receiving merchant details.
 */
export async function isActiveUser(db: Db, userId: string): Promise<boolean> {
  const [row] = await db<{ is_active: boolean }[]>`select is_active from app.users where id = ${userId}`;
  return row?.is_active ?? false;
}

export async function bookingHosts(db: Db, bookingId: string, activeOnly: boolean): Promise<BookingHostRow[]> {
  return db<BookingHostRow[]>`
    select bh.user_id, u.name, u.email, u.photo_url, u.timezone, bh.role, bh.active, bh.graph_event_id, bh.team_member_id
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${bookingId} ${activeOnly ? db`and bh.active` : db``}
    order by (bh.role = 'primary') desc, u.name
  `;
}

type EventInfo = {
  name: string;
  slug: string;
  language: string;
  is_active: boolean;
  booking_window_days: number;
  owner_kind: "user" | "team";
  owner_slug: string | null;
  owner_active: boolean;
  /**
   * Where the invitee books this meeting again (and whether they may reschedule): the page's
   * public path when it is bookable now, else null. A personal page merged into a shared
   * meeting type points to the shared type for that person; a shared meeting type points to
   * the booking's primary host's address while that person's assignment is on.
   */
  book_path: string | null;
};

export async function eventInfo(db: Db, eventTypeId: string, bookingId?: string | null): Promise<EventInfo | null> {
  const [row] = await db<Omit<EventInfo, "book_path">[]>`
    select e.name, e.slug, e.language, e.is_active, e.booking_window_days,
           case when e.team_id is not null then 'team' else 'user' end as owner_kind,
           coalesce(u.slug, t.slug) as owner_slug,
           coalesce(u.is_active, true) as owner_active
    from app.event_types e
    left join app.users u on u.id = e.owner_user_id
    left join app.teams t on t.id = e.team_id
    where e.id = ${eventTypeId}
  `;
  if (!row) return null;
  return { ...row, book_path: await bookPath(db, eventTypeId, bookingId ?? null) };
}

async function bookPath(db: Db, eventTypeId: string, bookingId: string | null): Promise<string | null> {
  const [row] = await db<{ slug: string; language: string; owner_kind: "user" | "team"; owner_slug: string | null; bookable: boolean }[]>`
    with src as (
      select coalesce(e.merged_into_event_type_id, e.id) as target_id,
             case when e.merged_into_event_type_id is not null then e.owner_user_id end as merged_owner
      from app.event_types e where e.id = ${eventTypeId}
    ),
    host as (
      select coalesce(
        (select merged_owner from src),
        (select bh.user_id from app.booking_hosts bh
          where bh.booking_id = ${bookingId}::uuid and bh.role = 'primary'
          order by (bh.assignment is null) desc, bh.active desc, bh.assigned_at desc nulls last, bh.user_id limit 1)
      ) as user_id
    )
    select t.slug, t.language,
           case when t.team_id is not null then 'team' else 'user' end as owner_kind,
           case when t.owner_user_id is not null then u.slug when t.team_id is not null then tm.slug else hu.slug end as owner_slug,
           t.is_active and case
             when t.owner_user_id is not null then u.is_active
             when t.team_id is not null then true
             else coalesce(hu.is_active and a.is_active, false)
           end as bookable
    from src
    join app.event_types t on t.id = src.target_id
    left join app.users u on u.id = t.owner_user_id
    left join app.teams tm on tm.id = t.team_id
    left join host on true
    left join app.users hu on hu.id = host.user_id
    left join app.event_type_assignments a on a.event_type_id = t.id and a.user_id = hu.id
  `;
  if (!row || !row.bookable || !row.owner_slug) return null;
  return eventPath(row.owner_kind, row.owner_slug, row.slug, row.language);
}

/** Public-safe view of a booking for the invitee holding its manage token. */
export async function buildPublicView(db: Db, booking: BookingRow, now = Date.now()): Promise<PublicBookingView> {
  const [info, hosts] = await Promise.all([
    eventInfo(db, booking.event_type_id, booking.id),
    bookingHosts(db, booking.id, booking.status === "confirmed" || booking.status === "flagged"),
  ]);
  const language: Locale = isLocale(booking.language) ? booking.language : "en";
  const isPast = booking.start_at.getTime() <= now;
  const hasEnded = booking.end_at.getTime() <= now;
  // "flagged" is an internal state; the invitee still has a confirmed meeting.
  const status = booking.status === "flagged" ? "confirmed" : booking.status;
  const live = status === "confirmed" && !isPast;
  const bookable = !!info?.book_path;
  return {
    status,
    isPast,
    hasEnded,
    start: booking.start_at.toISOString(),
    end: booking.end_at.toISOString(),
    durationMin: Math.round((booking.end_at.getTime() - booking.start_at.getTime()) / 60_000),
    language,
    eventName: info?.name ?? "",
    eventPath: info?.book_path ?? null,
    inviteeName: booking.invitee_name,
    inviteeTimezone: booking.invitee_timezone,
    hosts: hosts.map((h) => ({ name: h.name, photoUrl: h.photo_url })),
    locationType: booking.location_type,
    locationDetail: booking.location_type === "teams" ? null : booking.location_detail,
    onlineMeetingUrl: booking.online_meeting_url,
    canCancel: live,
    canReschedule: live && bookable,
    windowEnd: info ? new Date(now + (info.booking_window_days + 1) * 86_400_000).toISOString() : null,
    createdAt: booking.created_at.toISOString(),
  };
}

/** First booking in a reschedule chain and the chain depth (ICS UID and SEQUENCE). */
export async function chainRoot(sql: Db, bookingId: string): Promise<{ rootId: string; depth: number }> {
  const rows = await sql<{ id: string; depth: number }[]>`
    with recursive chain as (
      select id, rescheduled_from_id, 0 as depth from app.bookings where id = ${bookingId}
      union all
      select b.id, b.rescheduled_from_id, c.depth + 1
      from app.bookings b join chain c on b.id = c.rescheduled_from_id
      where c.depth < 50
    )
    select id, depth from chain order by depth desc limit 1
  `;
  return { rootId: rows[0]?.id ?? bookingId, depth: rows[0]?.depth ?? 0 };
}
