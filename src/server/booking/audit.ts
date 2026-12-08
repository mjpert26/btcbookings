import "server-only";
import type { Db } from "@/server/db/client";
import { writeAudit, type AuditVia } from "@/server/audit";

/**
 * Booking lifecycle audit entries (BTCSCHED-47). Every create, reschedule, cancel, reassign
 * and flag writes exactly one booking.* entry in the same transaction as the change:
 *
 * - invitees on the public pages: actor null, via 'public';
 * - signed-in users (web, REST, MCP): their user id, via from the request context;
 * - background jobs and webhooks: actor null, via 'system'.
 *
 * Entries hold times, statuses, host names and ids, and reasons. They never hold manage
 * tokens, invitee contact details or answers. Bookings copied by the Calendly import get no
 * per-booking entries; the import run writes import.calendly.* entries instead.
 */
export type BookingAuditAction =
  | "booking.create"
  | "booking.reschedule"
  | "booking.cancel"
  | "booking.reassign"
  | "booking.flag"
  // Launch APIs (spec section 11). Readable by anyone who can read the booking.
  | "booking.salesforce_owner"
  | "booking.salesforce_owner_resync"
  | "booking.merchant_no_show"
  | "booking.merchant_no_show_undo"
  | "booking.rep_no_show"
  | "booking.rep_no_show_clear"
  | "booking.rep_no_show_keep";

/**
 * Admin-only audit actions and their entity types (spec section 11). Entries whose entity type
 * is not "booking" are not part of a booking's history; audit_log_select limits them to
 * managers and admins, and booking_swap entries to admins.
 */
export const ADMIN_ONLY_AUDIT_ENTITY = {
  "booking_swap.detail": "booking_swap",
  "booking_swap.owner_override": "booking_swap",
  "rep_no_show.dispute": "rep_no_show",
  "rep_no_show.recorded": "rep_no_show",
  "rep_no_show.clear": "rep_no_show",
  "rep_no_show.keep": "rep_no_show",
  "sf_job.retry": "sf_job",
  "sf_job.retry_bulk": "sf_job",
} as const;
export type AdminOnlyAuditAction = keyof typeof ADMIN_ONLY_AUDIT_ENTITY;

/**
 * Writes an admin-only entry in the caller's transaction. entityId: the swap id (booking_swap),
 * the booking_no_shows row id (rep_no_show), the job id or the kind (sf_job).
 */
export async function writeAdminOnlyAudit(
  db: Db,
  e: {
    action: AdminOnlyAuditAction;
    entityId: string;
    actorUserId: string | null;
    via?: AuditVia;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  await writeAudit(db, {
    actorUserId: e.actorUserId,
    action: e.action,
    entityType: ADMIN_ONLY_AUDIT_ENTITY[e.action],
    entityId: e.entityId,
    before: e.before ?? undefined,
    after: e.after ?? undefined,
    via: e.via ?? (e.actorUserId ? undefined : "system"),
  });
}

export async function writeBookingAudit(
  db: Db,
  e: {
    action: BookingAuditAction;
    bookingId: string;
    actorUserId: string | null;
    /** Defaults to 'public' without an actor, otherwise to the request context's channel. */
    via?: AuditVia;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  await writeAudit(db, {
    actorUserId: e.actorUserId,
    action: e.action,
    entityType: "booking",
    entityId: e.bookingId,
    before: e.before ?? undefined,
    after: e.after ?? undefined,
    via: e.via ?? (e.actorUserId ? undefined : "public"),
  });
}

/** Display names for host user ids, in the order given. */
export async function hostNames(db: Db, userIds: string[]): Promise<string[]> {
  if (!userIds.length) return [];
  const rows = await db<{ id: string; name: string }[]>`select id, name from app.users where id = any(${userIds}::uuid[])`;
  const byId = new Map(rows.map((r) => [r.id, r.name]));
  return userIds.map((id) => byId.get(id) ?? "Unknown user");
}
