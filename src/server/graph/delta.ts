import "server-only";
import { DateTime } from "luxon";
import { service, serviceTx, type Tx } from "@/server/db/client";
import { decryptSecret, encryptSecret } from "@/server/crypto/aes";
import { writeBookingAudit } from "@/server/booking/audit";
import { enqueue } from "@/server/jobs/queue";
import { cancelPendingReminders } from "@/server/booking/side-effects";
import { enqueueBookingSlackNotices } from "@/server/slack/booking-notices";
import { GraphError, graphQuery, type GraphEvent } from "@/server/graph/client";
import { CalendarConnectionBroken } from "@/server/graph/tokens";
import { calendarAccessFor, outlookOrgConnectionOn } from "@/server/graph/org-access";
import {
  collectPages,
  graphUtc,
  parseEvent,
  resolveOwnBookings,
  upsertBusyBlocks,
  UTC_PREFER,
  type ParsedEvent,
} from "@/server/graph/busy";

/**
 * Delta reconciliation of the busy_blocks cache over a rolling window, plus detection of
 * Outlook-side changes to the app's own events.
 *
 * A calendarView delta link is bound to the window it was issued for. When the rolling
 * window moves (once a day) or Graph rejects the stored link (410 Gone, syncStateNotFound),
 * the sync starts over with a full round for the current window.
 */
export const WINDOW_PAST_DAYS = 1;
/** Days the window extends past the longest booking window (PLAN 5.1). */
export const WINDOW_MARGIN_DAYS = 7;
/** Tolerance when comparing an Outlook event's times with the booking's. */
const MOVE_TOLERANCE_MS = 60_000;

const RESYNC_CODES = new Set(["syncStateNotFound", "syncStateInvalid", "resyncRequired", "SyncStateNotFound"]);

/** Longest booking window over active event types, in days (0 when there are none). */
export async function longestBookingWindowDays(): Promise<number> {
  const [row] = await service()<{ days: number }[]>`
    select coalesce(max(booking_window_days), 0)::int as days from app.event_types where is_active
  `;
  return row?.days ?? 0;
}

/**
 * The cached window: UTC midnight yesterday to UTC midnight today plus the longest booking
 * window plus WINDOW_MARGIN_DAYS. A booking window ends at the end of a local day, which the
 * margin covers in every zone. A longer booking window moves the end, which starts a full round.
 */
export function deltaWindow(now: Date, bookingWindowDays: number): { start: Date; end: Date } {
  const today = DateTime.fromJSDate(now, { zone: "UTC" }).startOf("day");
  return {
    start: today.minus({ days: WINDOW_PAST_DAYS }).toJSDate(),
    end: today.plus({ days: Math.max(0, bookingWindowDays) + WINDOW_MARGIN_DAYS }).toJSDate(),
  };
}

export function isResyncError(err: unknown): boolean {
  if (!(err instanceof GraphError)) return false;
  if (err.status === 410) return true;
  return err.status >= 400 && err.status < 500 && err.code !== null && RESYNC_CODES.has(err.code);
}

export type ConflictKind = "deleted" | "moved";
export type ConflictAction = { bookingId: string; kind: ConflictKind; policy: "auto_cancel" | "flag" };
export type DeltaReport = {
  mode: "full" | "incremental";
  upserted: number;
  deleted: number;
  conflicts: ConflictAction[];
  skipped?: "superseded";
};

function initialDeltaUrl(start: Date, end: Date): string {
  const qs = graphQuery({ startDateTime: graphUtc(start) + "Z", endDateTime: graphUtc(end) + "Z" });
  return `/me/calendarView/delta?${qs}`;
}

type DeltaState = {
  delta_link_enc: string | null;
  delta_window_start: Date | null;
  delta_window_end: Date | null;
  timezone: string;
};

/**
 * Where the delta state lives: app.calendar_connections for a healthy delegated connection
 * (it always wins), app.org_calendar_access on the Outlook organization connection.
 */
type DeltaStore = "delegated" | "org";

async function loadDeltaState(userId: string): Promise<{ store: DeltaStore; state: DeltaState }> {
  const [conn] = await service()<(DeltaState & { status: string })[]>`
    select c.status, c.delta_link_enc, c.delta_window_start, c.delta_window_end, u.timezone
    from app.calendar_connections c join app.users u on u.id = c.user_id
    where c.user_id = ${userId}
  `;
  if (conn?.status === "healthy") return { store: "delegated", state: conn };
  if ((await calendarAccessFor(userId)) === "org") {
    const [org] = await service()<DeltaState[]>`
      select o.delta_link_enc, o.delta_window_start, o.delta_window_end, u.timezone
      from app.org_calendar_access o join app.users u on u.id = o.user_id
      where o.user_id = ${userId}
    `;
    if (org) return { store: "org", state: org };
  }
  if (!conn) throw new CalendarConnectionBroken(userId, "No Outlook connection");
  throw new CalendarConnectionBroken(userId, `Outlook connection is ${conn.status}`);
}

export async function syncDelta(userId: string, now = new Date()): Promise<DeltaReport> {
  const { store, state: conn } = await loadDeltaState(userId);

  const window = deltaWindow(now, await longestBookingWindowDays());
  const sameWindow =
    conn.delta_window_start?.getTime() === window.start.getTime() && conn.delta_window_end?.getTime() === window.end.getTime();

  let storedLink: string | null = null;
  if (conn.delta_link_enc && sameWindow) {
    try {
      storedLink = decryptSecret(conn.delta_link_enc, userId);
    } catch {
      // Undecryptable (e.g. its key was retired): start over with a full round.
      storedLink = null;
    }
  }
  let mode: "full" | "incremental" = storedLink ? "incremental" : "full";
  let result: { items: GraphEvent[]; deltaLink: string | null };
  if (storedLink) {
    try {
      result = await collectPages<GraphEvent>(userId, storedLink, UTC_PREFER);
    } catch (err) {
      if (!isResyncError(err)) throw err;
      mode = "full";
      result = await collectPages<GraphEvent>(userId, initialDeltaUrl(window.start, window.end), UTC_PREFER);
    }
  } else {
    result = await collectPages<GraphEvent>(userId, initialDeltaUrl(window.start, window.end), UTC_PREFER);
  }
  if (!result.deltaLink) throw new Error("Delta round ended without a deltaLink");

  // The same event can appear more than once in a round; the last occurrence wins. All-day
  // events are anchored to the user's local days (users.timezone, see parseEvent).
  const latest = new Map<string, { removed: true } | { removed: false; event: ParsedEvent }>();
  for (const item of result.items) {
    if (!item?.id) continue;
    const parsed = parseEvent(item, conn.timezone);
    latest.set(item.id, parsed ? { removed: false, event: parsed } : { removed: true });
  }
  const present: ParsedEvent[] = [];
  const removedIds: string[] = [];
  for (const [id, state] of latest) {
    if (state.removed) removedIds.push(id);
    // Incremental rounds can include events outside the window; they are not cached.
    else if (state.event.startAt < window.end && state.event.endAt > window.start) present.push(state.event);
    else removedIds.push(id);
  }

  const startedFrom = conn.delta_link_enc;
  return serviceTx(async (tx) => {
    const [locked] =
      store === "delegated"
        ? await tx<{ delta_link_enc: string | null }[]>`
            select delta_link_enc from app.calendar_connections where user_id = ${userId} for update
          `
        : await tx<{ delta_link_enc: string | null }[]>`
            select delta_link_enc from app.org_calendar_access where user_id = ${userId} for update
          `;
    if ((locked?.delta_link_enc ?? null) !== (startedFrom ?? null)) {
      // Another sync for this user committed first; its state is at least as new.
      return { mode, upserted: 0, deleted: 0, conflicts: [], skipped: "superseded" as const };
    }

    const own = await resolveOwnBookings(tx, userId, present);
    const upserted = await upsertBusyBlocks(tx, userId, present, own);
    let deleted = 0;
    if (removedIds.length) {
      deleted += (await tx`delete from app.busy_blocks where user_id = ${userId} and graph_event_id = any(${removedIds}::text[])`).count;
    }
    if (mode === "full") {
      const keep = present.map((e) => e.graphEventId);
      deleted += (
        await tx`
          delete from app.busy_blocks
          where user_id = ${userId} and start_at < ${window.end} and end_at > ${window.start}
            and not (graph_event_id = any(${keep}::text[]))
        `
      ).count;
    }

    const conflicts = await detectConflicts(tx, userId, mode, window, latest, now);

    if (store === "delegated") {
      await tx`
        update app.calendar_connections set
          delta_link_enc = ${encryptSecret(result.deltaLink!, userId)},
          delta_window_start = ${window.start},
          delta_window_end = ${window.end},
          last_synced_at = now(),
          last_error = null
        where user_id = ${userId}
      `;
    } else {
      await tx`
        update app.org_calendar_access set
          delta_link_enc = ${encryptSecret(result.deltaLink!, userId)},
          delta_window_start = ${window.start},
          delta_window_end = ${window.end},
          last_synced_at = now()
        where user_id = ${userId}
      `;
    }
    return { mode, upserted, deleted, conflicts };
  });
}

/**
 * Enqueues a graph_delta_sync job for the user unless one is already waiting to run
 * (pending, or failed and waiting for its retry). Each user therefore has at most one
 * waiting delta job, however many change notifications and cron runs arrive. A running job
 * does not count: it may have read Outlook before the change that led to this call, so one
 * follow-up job may wait behind it.
 *
 * A waiting pending job due later than `runAt` (default now) is moved forward to it, so a
 * change notification never waits for a staggered periodic sync. A job waiting for its
 * retry keeps its backoff.
 *
 * Call it inside a transaction: a per-user advisory lock, held until commit, keeps
 * concurrent callers from both inserting. `key` (for example the 30-second notification
 * bucket) becomes part of the idempotency key. When a job with that key already exists (it
 * is running or has finished, since none is waiting), the new job's key also names the
 * user's latest delta job, so a change made after that job read Outlook still gets a sync.
 * Returns the new job id, or null when a waiting job already covers the request.
 */
export async function enqueueDeltaSync(tx: Tx, userId: string, opts: { key: string; runAt?: Date }): Promise<string | null> {
  await tx`select pg_advisory_xact_lock(hashtextextended(${`graph_delta_sync:${userId}`}, 0))`;
  const [waiting] = await tx<{ id: string; status: "pending" | "failed"; run_at: Date }[]>`
    select id, status, run_at from app.jobs
    where kind = 'graph_delta_sync' and payload ->> 'userId' = ${userId} and status in ('pending', 'failed')
    order by run_at
    limit 1
  `;
  if (waiting) {
    const runAt = opts.runAt ?? new Date();
    if (waiting.status === "pending" && runAt < waiting.run_at) {
      await tx`update app.jobs set run_at = ${runAt} where id = ${waiting.id} and status = 'pending'`;
    }
    return null;
  }
  let idempotencyKey = `delta:${userId}:${opts.key}`;
  const [taken] = await tx`select 1 from app.jobs where kind = 'graph_delta_sync' and idempotency_key = ${idempotencyKey}`;
  if (taken) {
    const [latest] = await tx<{ id: string }[]>`
      select id from app.jobs where kind = 'graph_delta_sync' and payload ->> 'userId' = ${userId}
      order by created_at desc, id desc
      limit 1
    `;
    idempotencyKey = `${idempotencyKey}:after:${latest.id}`;
  }
  return enqueue(tx, {
    kind: "graph_delta_sync",
    payload: { userId },
    idempotencyKey,
    runAt: opts.runAt,
  });
}

/** Interval of the periodic delta sync (the /api/cron/graph-delta schedule). */
export const PERIODIC_DELTA_MS = 15 * 60_000;
/** The periodic syncs of one run are spread over this time, so they do not reach the delta worker as one burst. */
export const PERIODIC_SPREAD_MS = 10 * 60_000;

/**
 * Enqueues graph_delta_sync for every healthy connection (the 15-minute cron), skipping
 * users who already have a waiting delta job. While the Outlook organization connection is
 * on, active users whose mailbox is accessible on the org path are included. Due times are
 * spread evenly over PERIODIC_SPREAD_MS. Returns the number of jobs enqueued.
 */
export async function enqueueDeltaForHealthy(now = Date.now()): Promise<number> {
  const orgOn = await outlookOrgConnectionOn();
  const rows = await service()<{ user_id: string }[]>`
    select user_id from app.calendar_connections where status = 'healthy'
    union
    select o.user_id from app.org_calendar_access o join app.users u on u.id = o.user_id and u.is_active
    where ${orgOn}::boolean and o.status = 'ok'
    order by user_id
  `;
  const key = `periodic:${Math.floor(now / PERIODIC_DELTA_MS)}`;
  let n = 0;
  for (const [i, r] of rows.entries()) {
    const runAt = new Date(now + Math.floor((i * PERIODIC_SPREAD_MS) / rows.length));
    if (await serviceTx((tx) => enqueueDeltaSync(tx, r.user_id, { key, runAt }))) n++;
  }
  return n;
}

type Candidate = {
  booking_id: string;
  graph_event_id: string;
  start_at: Date;
  end_at: Date;
  in_flight: boolean;
};

/**
 * Finds the app's own events (on this user's calendar, where the user is the primary host)
 * that were deleted or moved in Outlook while the booking is confirmed.
 *
 * Changes the app made itself are ignored: a cancelled or rescheduled booking is no longer
 * confirmed, and a booking whose Outlook update is still queued (graph_event_upsert pending,
 * running or awaiting retry) is skipped until the job has written the new times.
 *
 * Meetings that have started (start_at <= now, the sync's clock) are left alone: deleting or
 * moving their event neither cancels nor flags the booking (spec 6.8), so it stays in the rep
 * no-show check. Only admins cancel a booking after its start.
 */
async function detectConflicts(
  tx: Tx,
  userId: string,
  mode: "full" | "incremental",
  window: { start: Date; end: Date },
  latest: Map<string, { removed: true } | { removed: false; event: ParsedEvent }>,
  now: Date,
): Promise<ConflictAction[]> {
  const touched = [...latest.keys()];
  if (mode === "incremental" && touched.length === 0) return [];
  const candidates = await tx<Candidate[]>`
    select bh.booking_id, bh.graph_event_id, b.start_at, b.end_at,
           exists (
             select 1 from app.jobs j
             where j.kind = 'graph_event_upsert' and j.booking_id = b.id
               and j.status in ('pending', 'running', 'failed')
           ) as in_flight
    from app.booking_hosts bh
    join app.bookings b on b.id = bh.booking_id
    where bh.user_id = ${userId} and bh.role = 'primary' and bh.active
      and b.status = 'confirmed' and bh.graph_event_id is not null
      and b.start_at > ${now}
      and (
        bh.graph_event_id = any(${touched}::text[])
        or (${mode === "full"}::boolean and b.start_at < ${window.end} and b.end_at > ${window.start})
      )
    for update of b
  `;

  const actions: ConflictAction[] = [];
  for (const c of candidates) {
    const state = latest.get(c.graph_event_id);
    let kind: ConflictKind | null = null;
    if (!state) {
      // Only reachable in a full round: the event is not in Outlook any more.
      kind = mode === "full" ? "deleted" : null;
    } else if (state.removed) {
      kind = "deleted";
    } else if (
      !c.in_flight &&
      (Math.abs(state.event.startAt.getTime() - c.start_at.getTime()) > MOVE_TOLERANCE_MS ||
        Math.abs(state.event.endAt.getTime() - c.end_at.getTime()) > MOVE_TOLERANCE_MS)
    ) {
      kind = "moved";
    }
    if (kind) actions.push(await applyConflictPolicy(tx, c.booking_id, userId, c.graph_event_id, kind));
  }
  return actions;
}

/**
 * Team event types use the team's policy; individual ones use the owner's user_settings, and
 * meeting types (no owner, no team) the booking's primary host's.
 */
async function conflictPolicyFor(tx: Tx, bookingId: string): Promise<"auto_cancel" | "flag"> {
  const [row] = await tx<{ policy: "auto_cancel" | "flag" | null }[]>`
    select coalesce(t.outlook_conflict_policy, us.outlook_conflict_policy) as policy
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    left join app.teams t on t.id = et.team_id
    left join app.user_settings us on us.user_id = coalesce(
      et.owner_user_id,
      case when et.team_id is null then (
        select bh.user_id from app.booking_hosts bh
        where bh.booking_id = b.id and bh.role = 'primary'
        order by bh.active desc, bh.assigned_at desc nulls last limit 1
      ) end
    )
    where b.id = ${bookingId}
  `;
  return row?.policy ?? "flag";
}

export async function applyConflictPolicy(
  tx: Tx,
  bookingId: string,
  primaryUserId: string,
  graphEventId: string,
  kind: ConflictKind,
): Promise<ConflictAction> {
  const policy = await conflictPolicyFor(tx, bookingId);
  const reason =
    kind === "deleted" ? "The event was deleted from the host's Outlook calendar." : "The event was moved in the host's Outlook calendar.";

  let changed: { id: string }[];
  if (policy === "auto_cancel") {
    changed = await tx<{ id: string }[]>`
      update app.bookings
      set status = 'cancelled', cancelled_by = 'host', cancelled_at = now(), cancel_reason = ${reason}
      where id = ${bookingId} and status = 'confirmed'
      returning id
    `;
    await tx`update app.booking_hosts set active = false where booking_id = ${bookingId}`;
    // Like every other cancel path, drop the reminders still queued for the booking.
    if (changed.length) await cancelPendingReminders(tx, bookingId);
    if (changed.length) await enqueueBookingSlackNotices(tx, { bookingId, event: "cancelled" });
    await enqueue(tx, {
      kind: "email_send",
      payload: { template: "booking_cancelled", bookingId, recipient: "invitee" },
      idempotencyKey: `booking_cancelled:${bookingId}`,
      bookingId,
    });
    if (kind === "moved") {
      // The event still exists at the new time; cancel it so attendees' calendars match.
      await enqueue(tx, {
        kind: "graph_event_delete",
        payload: { bookingId, userId: primaryUserId, graphEventId },
        idempotencyKey: `delete:${bookingId}:${primaryUserId}:outlook_conflict`,
        bookingId,
      });
    }
  } else {
    changed = await tx<{ id: string }[]>`
      update app.bookings set status = 'flagged', flagged_reason = ${reason}
      where id = ${bookingId} and status = 'confirmed'
      returning id
    `;
    await enqueue(tx, {
      kind: "email_send",
      payload: { template: "host_conflict_flagged", bookingId, recipient: { userId: primaryUserId } },
      idempotencyKey: `host_conflict_flagged:${bookingId}:${kind}`,
      bookingId,
    });
  }
  // One entry per status change; the candidate query locks confirmed bookings, so this is
  // skipped only if the booking changed in between.
  if (changed.length) await writeBookingAudit(tx, {
    action: policy === "auto_cancel" ? "booking.cancel" : "booking.flag",
    bookingId,
    actorUserId: null,
    via: "system",
    before: { status: "confirmed" },
    after:
      policy === "auto_cancel"
        ? { status: "cancelled", cancelledBy: "host", reason, source: "outlook_conflict", conflict: kind, policy }
        : { status: "flagged", flaggedReason: reason, source: "outlook_conflict", conflict: kind, policy },
  });
  return { bookingId, kind, policy };
}
