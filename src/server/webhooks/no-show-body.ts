import "server-only";
import type { Db } from "@/server/db/client";
import { partnerDisplayName } from "@/server/email/partner";
import { isRepNoShowWebhookEvent, type NoShowWebhookBody, type NoShowWebhookEvent } from "@/server/webhooks/payload";

/**
 * The slim body of the no-show webhook events (spec 10, A25). It is built from the
 * booking_no_shows row named by the dispatch payload (noShowId), so a mark and an undo sent after
 * each other give two correct bodies, and a merchant row and a rep row on one booking are told
 * apart. The booking part has times, status, page, team and host names only: never the invitee's
 * name, email or phone, answers, location, notes, undo or clear reasons, the mode or Salesforce
 * Ids.
 *
 * Returns null, and nothing is sent, when the row does not fit the event: another booking, the
 * wrong kind, a rep row that is not in notify mode, a removal event for a row that is still
 * active, or an imported booking.
 */

const REMOVAL_EVENTS: readonly NoShowWebhookEvent[] = ["booking.no_show_removed", "booking.rep_no_show_cleared"];

type Role = "host" | "admin" | "system";

type Row = {
  id: string;
  booking_id: string;
  kind: "merchant" | "rep";
  user_id: string | null;
  mode: "record" | "notify" | null;
  marked_by_role: Role;
  created_at: Date;
  undone_at: Date | null;
  undone_by_role: Role | null;
  status: string;
  start_at: Date;
  end_at: Date;
  import_source: string | null;
  event_type_id: string;
  event_type_name: string;
  event_type_slug: string;
  team_id: string | null;
  team_name: string | null;
  team_slug: string | null;
  team_display_name: string | null;
};

export async function buildNoShowEventBody(
  db: Db,
  input: { bookingId: string; event: NoShowWebhookEvent; eventId: string; occurredAt: string; noShowId: string },
): Promise<NoShowWebhookBody | null> {
  const [r] = await db<Row[]>`
    select n.id, n.booking_id, n.kind, n.user_id, n.mode, n.marked_by_role, n.created_at, n.undone_at, n.undone_by_role,
           b.status, b.start_at, b.end_at, b.import_source,
           et.id as event_type_id, et.name as event_type_name, et.slug as event_type_slug,
           t.id as team_id, t.name as team_name, t.slug as team_slug, t.page_settings->>'displayName' as team_display_name
    from app.booking_no_shows n
    join app.bookings b on b.id = n.booking_id
    join app.event_types et on et.id = b.event_type_id
    left join app.teams t on t.id = et.team_id
    where n.id = ${input.noShowId} and n.booking_id = ${input.bookingId}
  `;
  if (!r || r.import_source) return null;
  const rep = isRepNoShowWebhookEvent(input.event);
  if (rep ? r.kind !== "rep" || r.mode !== "notify" : r.kind !== "merchant") return null;
  const removal = REMOVAL_EVENTS.includes(input.event);
  if (removal && !r.undone_at) return null;

  const hosts = await db<{ name: string; role: string; active: boolean }[]>`
    select u.name, bh.role, bh.active
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${r.booking_id}
    order by bh.active desc, (bh.role = 'primary') desc, u.name
  `;
  return {
    id: input.eventId,
    type: input.event,
    createdAt: input.occurredAt,
    data: {
      booking: {
        id: r.booking_id,
        status: r.status,
        start: r.start_at.toISOString(),
        end: r.end_at.toISOString(),
        eventType: { id: r.event_type_id, name: r.event_type_name, slug: r.event_type_slug },
        team: r.team_id
          ? {
              id: r.team_id,
              name: r.team_name ?? "",
              slug: r.team_slug ?? "",
              partnerName: partnerDisplayName({ name: r.team_name ?? "" }, r.team_display_name) ?? "",
            }
          : null,
        hosts: hosts.map((h) => ({ name: h.name, role: h.role, active: h.active })),
      },
      noShow: {
        id: r.id,
        kind: r.kind,
        markedAt: r.created_at.toISOString(),
        markedBy: r.marked_by_role,
        // A mark event describes the mark, even when it is sent after an undo.
        removedAt: removal ? r.undone_at!.toISOString() : null,
        removedBy: removal ? r.undone_by_role : null,
        userId: rep ? r.user_id : null,
      },
    },
  };
}
