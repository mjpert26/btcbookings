import "server-only";
import { randomUUID } from "node:crypto";
import { service } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { loadEventTypeForBooking, loadPool } from "@/server/booking/load";
import { slotsFor } from "@/server/booking/slots";
import { tokenSchema } from "@/server/booking/validation";
import {
  blockedRange,
  chooseHosts,
  confirmSlot,
  EXCLUSION_VIOLATION,
  fetchLiveBusy,
  insertBookingHosts,
  lockAssignment,
  pgCode,
  recordRoundRobin,
  type BookingHostInsert,
} from "@/server/booking/engine";
import { loadPinnedHosts, pinnedPool, pinnedRows, pinnedSlots } from "@/server/booking/pinned-hosts";
import { insertBooking } from "@/server/booking/create";
import {
  enqueueBookingCancelled,
  enqueueBookingRescheduled,
  issueManageToken,
} from "@/server/booking/side-effects";
import { bookingById, bookingHosts, bookingIdByTokenHash, buildPublicView, type BookingRow } from "@/server/booking/view";
import { hostNames, writeBookingAudit } from "@/server/booking/audit";
import {
  BookingError,
  BookingNotFoundError,
  SlotTakenError,
  type BookingOptions,
  type BookingResult,
  type LiveBusyBlock,
  type PublicBookingView,
  type PublicSlot,
} from "@/server/booking/types";

const MINUTE = 60_000;

/**
 * Invitee self-service by manage token (/b/[token]).
 *
 * Reschedule decision: a reschedule creates a NEW booking (rescheduled_from_id = old id)
 * with a NEW manage token. The old link then shows "This booking was rescheduled" without
 * linking to the new one; the new link reaches the invitee only through the reschedule
 * email and the response to the reschedule request itself.
 */

async function resolveToken(token: string): Promise<string | null> {
  if (!tokenSchema.safeParse(token).success) return null;
  return bookingIdByTokenHash(service(), sha256Hex(token));
}

export async function getBookingByToken(token: string, now = Date.now()): Promise<PublicBookingView | null> {
  const id = await resolveToken(token);
  if (!id) return null;
  const booking = await bookingById(service(), id);
  return booking ? buildPublicView(service(), booking, now) : null;
}

/** Internal: booking row by token, for routes that need raw fields (ICS). */
export async function getBookingRowByToken(token: string): Promise<BookingRow | null> {
  const id = await resolveToken(token);
  return id ? bookingById(service(), id) : null;
}

function isLive(b: BookingRow, now: number): boolean {
  return (b.status === "confirmed" || b.status === "flagged") && b.start_at.getTime() > now;
}

export async function cancelByInvitee(token: string, reason: string | undefined, now = Date.now()): Promise<PublicBookingView> {
  const id = await resolveToken(token);
  if (!id) throw new BookingNotFoundError();
  const sql = service();
  await sql.begin(async (tx) => {
    const booking = await bookingById(tx, id, { forUpdate: true });
    if (!booking) throw new BookingNotFoundError();
    if (!isLive(booking, now)) throw new BookingError("not_allowed", "Booking can no longer be cancelled");
    const hosts = await bookingHosts(tx, id, true);
    const cancelReason = reason?.trim() ? reason.trim() : null;
    await tx`
      update app.bookings
      set status = 'cancelled', cancelled_by = 'invitee', cancelled_at = now(),
          cancel_reason = ${cancelReason}
      where id = ${id}
    `;
    await tx`update app.booking_hosts set active = false where booking_id = ${id}`;
    await writeBookingAudit(tx, {
      action: "booking.cancel",
      bookingId: id,
      actorUserId: null,
      before: { status: booking.status },
      after: { status: "cancelled", cancelledBy: "invitee", reason: cancelReason },
    });
    await enqueueBookingCancelled(tx, {
      bookingId: id,
      hosts: hosts.map((h) => ({ userId: h.user_id, graphEventId: h.graph_event_id })),
    });
  });
  const booking = (await bookingById(sql, id))!;
  return buildPublicView(sql, booking, now);
}

/**
 * Slots for rescheduling: the booking's own hold does not block its new time. A booking with a
 * manually swapped host keeps its hosts (pinned-hosts.ts): only times when all of them are
 * free by their own rules are offered.
 */
export async function rescheduleSlots(
  token: string,
  range: { from: Date; to: Date },
  now = Date.now(),
): Promise<PublicSlot[]> {
  const id = await resolveToken(token);
  if (!id) throw new BookingNotFoundError();
  const sql = service();
  const booking = await bookingById(sql, id);
  if (!booking || !isLive(booking, now)) throw new BookingError("not_allowed", "Booking cannot be rescheduled");
  const loaded = await loadEventTypeForBooking(sql, booking, { followMerge: true });
  if (!loaded || !loaded.active) throw new BookingError("not_allowed", "Booking cannot be rescheduled");
  const opts = {
    from: range.from.getTime(),
    to: range.to.getTime(),
    durationMin: Math.round((booking.end_at.getTime() - booking.start_at.getTime()) / MINUTE),
    now,
    excludeBookingId: id,
  };
  const pinned = await loadPinnedHosts(sql, id);
  if (pinned) {
    const pool = await pinnedPool(sql, loaded, pinned);
    return pool ? pinnedSlots(sql, loaded, pool, opts) : [];
  }
  return slotsFor(sql, loaded, opts);
}

/**
 * Live busy blocks without the Outlook event of the booking being moved. getSchedule (and
 * its busy_blocks fallback) reports that event as busy for the booking's hosts, which would
 * refuse any new time that overlaps the current one. For each old host, one block that
 * matches the booking's start and end exactly is dropped; every other block still counts.
 */
function withoutOwnEvent(
  liveBusy: Record<string, LiveBusyBlock[]> | null,
  hostUserIds: string[],
  startMs: number,
  endMs: number,
): Record<string, LiveBusyBlock[]> | null {
  if (!liveBusy) return liveBusy;
  const out = { ...liveBusy };
  for (const userId of hostUserIds) {
    const blocks = out[userId] ?? [];
    const i = blocks.findIndex((b) => b.start.getTime() === startMs && b.end.getTime() === endMs);
    if (i >= 0) out[userId] = blocks.filter((_, j) => j !== i);
  }
  return out;
}

/**
 * Moves a booking to a new time in one transaction: the old booking becomes
 * 'rescheduled' with inactive hosts, and a new linked booking is confirmed. Round-robin
 * prefers the original host when free. The Salesforce lead is carried over (sf_lead_id
 * and sf_lead_status are copied). When the event type's lead mode is not 'create', one
 * sf_lead_create job for the new booking updates the Lead with the new time (see
 * enqueueSfLeadOnReschedule); in 'create' mode Salesforce is not called. The REST and MCP
 * reschedule (src/server/api/services/bookings.ts) goes through this function too.
 *
 * A booking with a manually swapped host keeps its active hosts (spec 2.8, pinned-hosts.ts):
 * the new time must suit all of them by their own rules, their roles are kept, assigned_at is
 * copied, and no host is chosen or credited.
 */
export async function rescheduleByInvitee(
  token: string,
  input: { start: string; timezone?: string },
  opts: BookingOptions = {},
): Promise<BookingResult> {
  const now = opts.now ?? Date.now();
  const id = await resolveToken(token);
  if (!id) throw new BookingNotFoundError();
  const sql = service();
  const current = await bookingById(sql, id);
  if (!current || !isLive(current, now)) throw new BookingError("not_allowed", "Booking cannot be rescheduled");
  const loaded = await loadEventTypeForBooking(sql, current, { followMerge: true });
  if (!loaded || !loaded.active) throw new BookingError("not_allowed", "Booking cannot be rescheduled");
  const et = loaded.resolved.eventType;

  const startMs = Date.parse(input.start);
  const durationMin = Math.round((current.end_at.getTime() - current.start_at.getTime()) / MINUTE);
  const endMs = startMs + durationMin * MINUTE;
  if (!Number.isFinite(startMs) || startMs <= now || startMs % MINUTE !== 0) throw new SlotTakenError();
  if (startMs === current.start_at.getTime()) throw new BookingError("invalid", "Choose a different time");

  const range = blockedRange(loaded, startMs, endMs);
  const pinnedBefore = await loadPinnedHosts(sql, id);
  const prePool = !opts.liveBusy ? [] : pinnedBefore ? ((await pinnedPool(sql, loaded, pinnedBefore)) ?? []) : await loadPool(sql, loaded);
  const liveBusy = await fetchLiveBusy(
    opts.liveBusy,
    prePool.filter((p) => p.eligible).map((p) => p.userId),
    range.from,
    range.to,
    opts.liveBusyTimeoutMs,
  );

  let newId: string;
  let newToken: string;
  try {
    ({ newId, newToken } = await sql.begin(async (tx) => {
      await lockAssignment(tx, loaded);
      const old = await bookingById(tx, id, { forUpdate: true });
      if (!old || !isLive(old, now)) throw new BookingError("not_allowed", "Booking cannot be rescheduled");
      const oldHosts = await bookingHosts(tx, id, true);
      // Read under the booking lock: a swap committed meanwhile is pinned too.
      const pinned = await loadPinnedHosts(tx, id);
      const pinnedHostPool = pinned ? await pinnedPool(tx, loaded, pinned) : null;
      if (pinned && !pinnedHostPool) throw new SlotTakenError();
      await tx`update app.booking_hosts set active = false where booking_id = ${id}`;

      const confirmed = await confirmSlot(tx, loaded, {
        startMs,
        durationMin,
        now,
        liveBusy: withoutOwnEvent(liveBusy, oldHosts.map((h) => h.user_id), old.start_at.getTime(), old.end_at.getTime()),
        lockMembers: true,
        excludeBookingId: id,
        ...(pinnedHostPool ? { pool: pinnedHostPool, hostSchedules: true, mode: "collective" as const } : {}),
      });
      if (!confirmed) throw new SlotTakenError();

      const original = oldHosts.find((h) => h.role === "primary")?.user_id;
      const exclude = new Set<string>();
      for (let attempt = 0; attempt < 2; attempt++) {
        const hosts: BookingHostInsert[] | null = pinned
          ? pinnedRows(pinned)
          : chooseHosts(loaded, confirmed, { preferredUserIds: original ? [original] : [], exclude });
        if (!hosts) throw new SlotTakenError();
        const bookingId = randomUUID();
        const issued = issueManageToken(bookingId);
        try {
          await tx.savepoint(async (sp) => {
            await insertBooking(sp, loaded, {
              id: bookingId,
              startMs,
              endMs,
              name: old.invitee_name,
              email: old.invitee_email,
              phone: old.invitee_phone,
              smsConsentAt: old.sms_consent_at,
              timezone: input.timezone ?? old.invitee_timezone,
              tokenHash: issued.hash,
              tokenEnc: issued.encrypted,
              idempotencyKey: null,
              rescheduledFromId: old.id,
              sfLeadId: old.sf_lead_id,
              sfLeadStatus: old.sf_lead_status,
              sfLeadIdRequested: old.sf_lead_id_requested,
            });
            await insertBookingHosts(sp, bookingId, hosts, range);
            await sp`
              insert into app.booking_answers (booking_id, question_id, question_key, value)
              select ${bookingId}, question_id, question_key, value from app.booking_answers where booking_id = ${old.id}
            `;
          });
        } catch (err) {
          if (pgCode(err) === EXCLUSION_VIOLATION && !pinned && et.scheduling_mode === "round_robin" && attempt === 0) {
            exclude.add(hosts[0].userId);
            continue;
          }
          if (pgCode(err) === EXCLUSION_VIOLATION) throw new SlotTakenError();
          throw err;
        }
        await tx`update app.bookings set status = 'rescheduled' where id = ${old.id}`;
        const oldHostIds = oldHosts.map((h) => h.user_id);
        const newHostIds = hosts.map((h) => h.userId);
        await writeBookingAudit(tx, {
          action: "booking.reschedule",
          bookingId: old.id,
          actorUserId: opts.actorUserId ?? null,
          before: {
            status: old.status,
            start: old.start_at.toISOString(),
            end: old.end_at.toISOString(),
            hosts: await hostNames(tx, oldHostIds),
          },
          after: {
            status: "rescheduled",
            newBookingId: bookingId,
            start: new Date(startMs).toISOString(),
            end: new Date(endMs).toISOString(),
            hosts: await hostNames(tx, newHostIds),
          },
        });
        // Round-robin credit goes to a newly assigned host only; keeping the same host is not a new assignment.
        if (!pinned && et.scheduling_mode === "round_robin" && hosts[0].userId !== original) {
          await recordRoundRobin(tx, hosts[0].teamMemberId);
        }
        await enqueueBookingRescheduled(tx, {
          oldBookingId: old.id,
          newBookingId: bookingId,
          oldHosts: oldHosts.map((h) => ({ userId: h.user_id, graphEventId: h.graph_event_id })),
          newStartMs: startMs,
          hostUserIds: hosts.map((h) => h.userId),
          resolved: loaded.resolved,
          now,
        });
        return { newId: bookingId, newToken: issued.token };
      }
      throw new SlotTakenError();
    }));
  } catch (err) {
    if (pgCode(err) === EXCLUSION_VIOLATION) throw new SlotTakenError();
    throw err;
  }
  const booking = (await bookingById(sql, newId))!;
  return { bookingId: newId, token: newToken, view: await buildPublicView(sql, booking, now), replayed: false };
}
