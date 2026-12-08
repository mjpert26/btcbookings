import "server-only";
import { z } from "zod";
import type { Db } from "@/server/db/client";
import type { HostSwapRef } from "@/server/jobs/kinds";

/**
 * Data of the three emails of a manual host change (spec 2.5 and 9), loaded from fresh state
 * when the email_send job runs. The payload carries the swap's ids only (HostSwapRef).
 *
 * Each email goes out only while it still applies:
 * - booking_host_changed (invitee): the swap's new host is still an active host; otherwise a
 *   later swap replaced them and sends its own email (superseded).
 * - host_booking_assigned (new host): the recipient is still an active host, so a host swapped
 *   away again never receives the merchant's details.
 * - host_booking_removed (old host): the recipient is still off the booking.
 */

export const SWAP_EMAIL_TEMPLATES = ["booking_host_changed", "host_booking_assigned", "host_booking_removed"] as const;
export type SwapEmailTemplate = (typeof SWAP_EMAIL_TEMPLATES)[number];

export const hostSwapRefSchema = z.object({ swapId: z.uuid(), actorUserId: z.uuid(), fromUserId: z.uuid(), toUserId: z.uuid() });

export function isSwapEmailTemplate(template: string): template is SwapEmailTemplate {
  return (SWAP_EMAIL_TEMPLATES as readonly string[]).includes(template);
}

/** What booking_host_changed adds to the invitee email data. */
export type HostChange = {
  newHostName: string;
  primaryChanged: boolean;
  organizerName: string;
  /** The new host's address when they are an active user (Reply-To). */
  newHostEmail: string | null;
};

/** The change the swap made, or null when its new host is no longer an active host (superseded). */
export async function loadHostChange(db: Db, bookingId: string, swap: Pick<HostSwapRef, "toUserId">): Promise<HostChange | null> {
  const hosts = await db<{ user_id: string; name: string; email: string; is_active: boolean; role: string }[]>`
    select bh.user_id, u.name, u.email::text as email, u.is_active, bh.role::text as role
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${bookingId} and bh.active and bh.reassigned_at is null
    order by (bh.role = 'primary') desc, u.name
  `;
  const to = hosts.find((h) => h.user_id === swap.toUserId);
  if (!to) return null;
  const organizer = hosts.find((h) => h.role === "primary") ?? to;
  return {
    newHostName: to.name,
    primaryChanged: to.role === "primary",
    organizerName: organizer.name,
    newHostEmail: to.is_active ? to.email : null,
  };
}

/** The removed host's name, address and zone, or null while they are on the booking. */
export type RemovedHost = { name: string; email: string; timezone: string };

export async function loadRemovedHost(db: Db, bookingId: string, userId: string): Promise<RemovedHost | null> {
  const [row] = await db<RemovedHost[]>`
    select u.name, u.email::text as email, u.timezone
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${bookingId} and bh.user_id = ${userId} and bh.reassigned_at is not null
  `;
  return row ?? null;
}

/** Display names of users by id (actor and new host of a swap). */
export async function userNames(db: Db, ids: string[]): Promise<Map<string, string>> {
  const rows = await db<{ id: string; name: string }[]>`select id, name from app.users where id = any(${ids}::uuid[])`;
  return new Map(rows.map((r) => [r.id, r.name]));
}
