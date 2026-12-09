import "server-only";
import { actorId, service, withUser, type DbActor } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import { writeBookingAudit } from "@/server/booking/audit";
import type { JobPayloads } from "@/server/jobs/kinds";
import { cancelPendingReminders } from "@/server/booking/side-effects";
import { enqueueBookingSlackNotices } from "@/server/slack/booking-notices";
import { codePointLength } from "@/lib/code-points";

export type HostCancelResult =
  | { ok: true; alreadyCancelled: boolean }
  | { ok: false; reason: "not_found" | "not_cancellable" | "imported" | "started" | "reason_required" };

/** A reason of at least this many characters is needed to cancel a booking after its start (spec 6.8). */
export const CANCEL_AFTER_START_REASON_MIN = 3;

/**
 * Cancels a booking on behalf of a signed-in host, event owner, team admin or admin.
 *
 * Authorization pattern (two steps):
 *   1. Under withUser (RLS), read the booking and update its status columns. app_user
 *      may only update status/cancel columns, and only on bookings it can read, so a
 *      caller without access gets "not_found" and nothing changes.
 *   2. Only after step 1 succeeds, use the service connection to deactivate the
 *      booking_hosts rows (app_user has no update grant there, by design: the exclusion
 *      constraint that prevents double booking must only be changed by trusted code) and
 *      to enqueue the Outlook delete and invitee email jobs (app_user cannot insert jobs).
 *
 * Step 2 is idempotent (active=false, unique job idempotency keys), so if it fails after
 * step 1 committed, calling this function again completes the cancellation.
 *
 * Once the booking has started, only admins may cancel it, with a reason of at least 3
 * characters (spec 6.8): others get "started", admins without a reason "reason_required". The
 * check reads the clock and app.is_admin() in the same transaction as the trigger
 * app.guard_cancel_after_start(), which enforces the same rule in the database, so the two agree.
 * The audit entry then records afterStart: true.
 */
export async function cancelBookingAsHost(actor: DbActor, bookingId: string, reason: string | null): Promise<HostCancelResult> {
  const actorUserId = actorId(actor);
  // Pass the signed-in user from the web so that an admin signed in as them is recorded.
  const step1 = await withUser(actor, async (tx) => {
    // start_at <= now() uses the transaction's clock, the same one the cancel guard trigger uses.
    const [b] = await tx<{ id: string; status: string; cancelled_by: string | null; import_source: string | null; started: boolean; is_admin: boolean }[]>`
      select id, status, cancelled_by, import_source, start_at <= now() as started, app.is_admin() as is_admin
      from app.bookings where id = ${bookingId}
    `;
    if (!b) return { kind: "not_found" as const };
    // Imported bookings are records only; the source system (Calendly) still owns them.
    if (b.import_source) return { kind: "imported" as const };
    if (b.status === "cancelled") {
      return { kind: "already" as const, finishable: b.cancelled_by === "host" };
    }
    if (b.status === "rescheduled") return { kind: "not_cancellable" as const };
    if (b.started) {
      if (!b.is_admin) return { kind: "started" as const };
      if (codePointLength((reason ?? "").trim()) < CANCEL_AFTER_START_REASON_MIN) return { kind: "reason_required" as const };
    }
    // RLS (bookings_update) only lets current hosts, owners and admins write. A caller who
    // can read but not write the booking gets zero rows and must not reach step 2.
    const updated = await tx`
      update app.bookings
      set status = 'cancelled', cancelled_by = 'host', cancelled_at = now(), cancel_reason = ${reason}
      where id = ${bookingId}
      returning id
    `;
    if (updated.length === 0) return { kind: "not_found" as const };
    await writeBookingAudit(tx, {
      action: "booking.cancel",
      bookingId,
      actorUserId,
      before: { status: b.status },
      after: { status: "cancelled", cancelledBy: "host", reason, ...(b.started ? { afterStart: true } : {}) },
    });
    return { kind: "cancelled" as const };
  }).catch((err: unknown) => {
    // The trigger app.guard_cancel_after_start() raises 23514 for a reason that is too short. The
    // transaction has rolled back, so nothing changed.
    if ((err as { code?: string } | null)?.code === "23514") return { kind: "reason_required" as const };
    throw err;
  });

  if (step1.kind === "not_found") return { ok: false, reason: "not_found" };
  if (step1.kind === "not_cancellable") return { ok: false, reason: "not_cancellable" };
  if (step1.kind === "imported") return { ok: false, reason: "imported" };
  if (step1.kind === "started") return { ok: false, reason: "started" };
  if (step1.kind === "reason_required") return { ok: false, reason: "reason_required" };
  if (step1.kind === "already" && !step1.finishable) return { ok: true, alreadyCancelled: true };

  await service().begin(async (tx) => {
    const hosts = await tx<{ user_id: string; graph_event_id: string | null }[]>`
      update app.booking_hosts set active = false
      where booking_id = ${bookingId}
      returning user_id, graph_event_id
    `;
    for (const h of hosts) {
      const payload: JobPayloads["graph_event_delete"] = { bookingId, userId: h.user_id, graphEventId: h.graph_event_id };
      await enqueue(tx, {
        kind: "graph_event_delete",
        payload,
        idempotencyKey: `cancel:${bookingId}:${h.user_id}`,
        bookingId,
      });
    }
    await cancelPendingReminders(tx, bookingId);
    const email: JobPayloads["email_send"] = { template: "booking_cancelled", bookingId, recipient: "invitee" };
    await enqueue(tx, {
      kind: "email_send",
      payload: email,
      idempotencyKey: `booking_cancelled:${bookingId}:invitee`,
      bookingId,
    });
    await enqueueBookingSlackNotices(tx, { bookingId, event: "cancelled" });
  });

  return { ok: true, alreadyCancelled: step1.kind === "already" };
}

