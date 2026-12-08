import "server-only";
import type { Db } from "@/server/db/client";
import { generateSlots } from "@/server/scheduling";
import { loadAvailability, loadPoolHost, slotSettings, type LoadedEventType, type PoolHost } from "@/server/booking/load";
import type { BookingHostInsert } from "@/server/booking/engine";
import { MAX_SLOT_RANGE_DAYS } from "@/server/booking/slots";
import type { PublicSlot } from "@/server/booking/types";

/**
 * Pinned hosts on reschedule (spec 2.8, A22). A manual host swap must survive a reschedule:
 * otherwise the reschedule re-runs the page's pool, drops the swapped host and the reschedule
 * lead job moves the Lead back.
 *
 * When the booking being rescheduled has an active host whose `assignment` is set (a swap),
 * every reschedule path (rescheduleSlots and rescheduleByInvitee in manage.ts; the REST and MCP
 * reschedules call the latter) uses the booking's active hosts instead of the page's pool:
 * each with their own schedule, time off, Outlook and BTC holds (loadPoolHost and
 * loadAvailability with hostSchedules), all of them required, in their roles, without
 * chooseHosts. There is no forcing: any conflict makes the time unavailable. The new rows copy
 * assigned_at; swapped rows get assignment 'swap' (the new time was checked free) and the
 * others keep none.
 */

export type PinnedHost = {
  userId: string;
  role: "primary" | "collective";
  teamMemberId: string | null;
  assignedAt: Date | null;
  assignment: "swap" | "swap_forced" | null;
};

/** The booking's active hosts, primary first, when one of them was swapped in; else null. */
export async function loadPinnedHosts(db: Db, bookingId: string): Promise<PinnedHost[] | null> {
  const rows = await db<{ user_id: string; role: "primary" | "collective"; team_member_id: string | null; assigned_at: Date | null; assignment: PinnedHost["assignment"] }[]>`
    select user_id, role::text as role, team_member_id, assigned_at, assignment
    from app.booking_hosts where booking_id = ${bookingId} and active
    order by (role = 'primary') desc, user_id
  `;
  if (!rows.some((r) => r.assignment !== null)) return null;
  return rows.map((r) => ({ userId: r.user_id, role: r.role, teamMemberId: r.team_member_id, assignedAt: r.assigned_at, assignment: r.assignment }));
}

/** Pool hosts for the pinned hosts, or null when one of them is no longer an active user. */
export async function pinnedPool(db: Db, loaded: LoadedEventType, pinned: PinnedHost[]): Promise<PoolHost[] | null> {
  const teamId = loaded.owner.kind === "team" ? loaded.owner.id : null;
  const pool: PoolHost[] = [];
  for (const h of pinned) {
    const host = await loadPoolHost(db, h.userId, teamId);
    if (!host) return null;
    pool.push(host);
  }
  return pool;
}

/** The new booking's host rows: same users, roles and member rows; assigned_at copied. */
export function pinnedRows(pinned: PinnedHost[]): BookingHostInsert[] {
  return pinned.map((h) => ({
    userId: h.userId,
    role: h.role,
    teamMemberId: h.teamMemberId ?? undefined,
    assignment: h.assignment ? "swap" : null,
    assignedAt: h.assignedAt,
  }));
}

/** Reschedule slots where every pinned host is free by their own rules (as slotsFor for the pool). */
export async function pinnedSlots(
  db: Db,
  loaded: LoadedEventType,
  pool: PoolHost[],
  opts: { from: number; to: number; durationMin: number; now: number; excludeBookingId: string },
): Promise<PublicSlot[]> {
  if (!(opts.to > opts.from)) return [];
  const from = Math.max(opts.from, opts.now);
  const to = Math.min(opts.to, from + MAX_SLOT_RANGE_DAYS * 86_400_000);
  if (to <= from) return [];
  const ctx = await loadAvailability(db, loaded, pool, { from, to }, { excludeBookingId: opts.excludeBookingId, hostSchedules: true });
  const slots = generateSlots({
    mode: "collective",
    settings: slotSettings(loaded.resolved.eventType, opts.durationMin, ctx.schedule),
    hosts: ctx.hosts,
    now: opts.now,
    from,
    to,
    eventBookingsPerDay: ctx.eventBookingsPerDay,
  });
  return slots.map((s) => ({ start: new Date(s.start).toISOString(), end: new Date(s.end).toISOString() }));
}
