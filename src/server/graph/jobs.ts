import "server-only";
import { z } from "zod";
import { service, serviceTx, type Db } from "@/server/db/client";
import { PermanentJobError, RetryAfterError, type JobContext, type JobHandler, type JobRow } from "@/server/jobs/types";
import { backoffSeconds, enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import {
  bookingFilter,
  graphClient,
  graphQuery,
  GraphError,
  GraphThrottledError,
  isGraphStatus,
  runWithGraphLimits,
  type GraphEvent,
  type GraphLimits,
  type GraphPage,
} from "@/server/graph/client";
import { CalendarConnectionBroken } from "@/server/graph/tokens";
import { partnerDisplayName } from "@/server/email/partner";
import { buildCreatePayload, buildUpdatePayload, type EventPayloadInput, type LocationType } from "@/server/graph/event-payload";
import { ensureSubscription } from "@/server/graph/subscriptions";
import { syncDelta } from "@/server/graph/delta";
import { logError } from "@/server/errors/log";
import { outlookOrgConnectionOn, runOrgCalendarCheck } from "@/server/graph/org-access";

/** 4xx statuses that can succeed on a later attempt. */
const TRANSIENT_4XX = new Set([408, 409, 412, 423, 429]);

/**
 * Shortest wait before a throttled Graph job runs again. Graph often answers 503 with a
 * Retry-After of a few seconds; without a floor a job would use up its attempts in minutes.
 */
export const MIN_THROTTLED_RETRY_SECONDS = 60;

/**
 * Maps an error from a Graph job to the worker's error types. `attempt` is the job's
 * current attempt number: a throttled job waits for the longest of Retry-After,
 * MIN_THROTTLED_RETRY_SECONDS and the normal backoff for that attempt.
 */
export function toJobError(err: unknown, attempt = 1): unknown {
  if (err instanceof PermanentJobError || err instanceof RetryAfterError) return err;
  if (err instanceof CalendarConnectionBroken) {
    return new PermanentJobError(`Outlook connection unavailable (${err.message}). The user must reconnect Outlook.`, {
      reason: "calendar_connection_broken",
    });
  }
  if (err instanceof GraphThrottledError) {
    return new RetryAfterError(err.message, Math.max(err.retryAfterSeconds, MIN_THROTTLED_RETRY_SECONDS, backoffSeconds(attempt)));
  }
  if (err instanceof GraphError && err.status >= 400 && err.status < 500 && !TRANSIENT_4XX.has(err.status)) {
    return new PermanentJobError(err.message, { status: err.status, code: err.code });
  }
  return err;
}

function wrap(handler: JobHandler): JobHandler {
  return async (job, ctx) => {
    try {
      return await handler(job, ctx);
    } catch (err) {
      throw toJobError(err, job.attempts);
    }
  };
}

function parsePayload<T>(schema: z.ZodType<T>, job: JobRow): T {
  const parsed = schema.safeParse(job.payload);
  if (!parsed.success) throw new PermanentJobError(`Invalid ${job.kind} payload`);
  return parsed.data;
}

const bookingPayload = z.object({ bookingId: z.uuid() });
const userPayload = z.object({ userId: z.uuid() });
const deletePayload = z.object({
  bookingId: z.uuid(),
  userId: z.uuid(),
  graphEventId: z.string().min(1).nullable().optional(),
  /** Set by a host swap that removed the primary (spec 2.5). */
  role: z.enum(["primary", "collective"]).optional(),
});

// ---------------------------------------------------------------------------
// graph_event_upsert
// ---------------------------------------------------------------------------

type BookingRow = {
  id: string;
  status: string;
  language: string;
  start_at: Date;
  end_at: Date;
  invitee_name: string;
  invitee_email: string;
  invitee_phone: string | null;
  invitee_timezone: string;
  location_type: LocationType;
  location_detail: string | null;
  event_type_name: string;
  team_name: string | null;
  team_display_name: string | null;
  online_meeting_url: string | null;
};
type HostRow = { user_id: string; role: "primary" | "collective"; active: boolean; graph_event_id: string | null; email: string; name: string };

async function loadBooking(bookingId: string) {
  const sql = service();
  const [booking] = await sql<BookingRow[]>`
    select b.id, b.status, b.language, b.start_at, b.end_at, b.invitee_name, b.invitee_email, b.invitee_phone,
           b.invitee_timezone, b.location_type, b.location_detail, et.name as event_type_name, t.name as team_name,
           t.page_settings->>'displayName' as team_display_name, b.online_meeting_url
    from app.bookings b join app.event_types et on et.id = b.event_type_id
    left join app.teams t on t.id = et.team_id
    where b.id = ${bookingId}
  `;
  if (!booking) return null;
  const hosts = await sql<HostRow[]>`
    select bh.user_id, bh.role, bh.active, bh.graph_event_id, u.email, u.name
    from app.booking_hosts bh join app.users u on u.id = bh.user_id
    where bh.booking_id = ${bookingId}
  `;
  const answers = await sql<{ question_key: string; value: string; label: Record<string, string> | null }[]>`
    select ba.question_key, ba.value, q.label
    from app.booking_answers ba left join app.event_type_questions q on q.id = ba.question_id
    where ba.booking_id = ${bookingId}
    order by q.position nulls last, ba.question_key
  `;
  return { booking, hosts, answers };
}

export function payloadInput(data: NonNullable<Awaited<ReturnType<typeof loadBooking>>>, primaryUserId: string): EventPayloadInput {
  const { booking, hosts, answers } = data;
  return {
    bookingId: booking.id,
    locale: booking.language,
    eventTypeName: booking.event_type_name,
    partnerName: partnerDisplayName(booking.team_name ? { name: booking.team_name } : null, booking.team_display_name),
    startAt: booking.start_at,
    endAt: booking.end_at,
    invitee: { name: booking.invitee_name, email: booking.invitee_email, phone: booking.invitee_phone, timezone: booking.invitee_timezone },
    locationType: booking.location_type,
    locationDetail: booking.location_detail,
    coHosts: hosts.filter((h) => h.active && h.user_id !== primaryUserId).map((h) => ({ name: h.name, email: h.email })),
    answers: answers.map((a) => ({
      label: a.label?.[booking.language] ?? a.label?.en ?? a.question_key,
      value: a.value,
    })),
  };
}

const EVENT_SELECT = "id,iCalUId,onlineMeeting";

async function findTaggedEvent(userId: string, bookingId: string): Promise<GraphEvent | null> {
  const qs = graphQuery({ $filter: bookingFilter(bookingId), $select: EVENT_SELECT, $top: "1" });
  const res = await graphClient(userId).get<GraphPage<GraphEvent>>(`/me/events?${qs}`);
  return res.data?.value?.[0] ?? null;
}

async function upsertEvent(job: JobRow, ctx: JobContext) {
  const { bookingId } = parsePayload(bookingPayload, job);
  const data = await loadBooking(bookingId);
  if (!data) throw new PermanentJobError("Booking not found");
  if (data.booking.status !== "confirmed") {
    return { result: { skipped: `booking is ${data.booking.status}` } };
  }
  const primary = data.hosts.find((h) => h.role === "primary" && h.active);
  if (!primary) throw new PermanentJobError("Booking has no active primary host");

  const client = graphClient(primary.user_id);
  const input = payloadInput(data, primary.user_id);
  const route = await client.resolveRoute();
  if (route.kind === "org" && input.locationType === "teams") input.teamsJoinUrl = data.booking.online_meeting_url;
  let event: GraphEvent | null = null;
  let op: "update" | "create" = "update";

  let targetId = primary.graph_event_id;
  if (!targetId) {
    // A previous attempt may have created the event and failed before storing its id.
    targetId = (await findTaggedEvent(primary.user_id, bookingId))?.id ?? null;
  }
  if (targetId) {
    try {
      event = (await client.patch<GraphEvent>(`/me/events/${encodeURIComponent(targetId)}`, buildUpdatePayload(input))).data;
    } catch (err) {
      if (!isGraphStatus(err, 404)) throw err;
      event = null;
    }
  }
  let teams: "event" | "online_meeting" | "missing" | null = null;
  if (!event) {
    op = "create";
    try {
      event = (await client.post<GraphEvent>("/me/events", buildCreatePayload(input))).data;
    } catch (err) {
      // On the org path, Exchange may refuse the Teams meeting for an app-only request. The
      // event is created without it and the Teams link is made separately below.
      if (!(route.kind === "org" && input.locationType === "teams" && isGraphStatus(err, 400))) throw err;
      event = (await client.post<GraphEvent>("/me/events", { ...buildCreatePayload(input), isOnlineMeeting: undefined, onlineMeetingProvider: undefined })).data;
    }
  }
  if (!event?.id) throw new Error("Microsoft Graph returned no event id");

  let joinUrl = event.onlineMeeting?.joinUrl ?? null;
  if (input.locationType === "teams" && !joinUrl) {
    const fresh = await client.get<GraphEvent>(`/me/events/${encodeURIComponent(event.id)}?$select=${EVENT_SELECT}`);
    joinUrl = fresh.data?.onlineMeeting?.joinUrl ?? null;
  }
  if (input.locationType === "teams") teams = joinUrl ? "event" : null;
  if (route.kind === "org" && input.locationType === "teams" && !joinUrl) {
    joinUrl = input.teamsJoinUrl ?? (await orgTeamsMeeting(client, input));
    teams = joinUrl ? "online_meeting" : "missing";
    if (joinUrl && !input.teamsJoinUrl) {
      // Put the link in the invitation the invitee receives.
      await client.patch<GraphEvent>(`/me/events/${encodeURIComponent(event.id)}`, buildUpdatePayload({ ...input, teamsJoinUrl: joinUrl }));
    }
    if (!joinUrl) {
      await logError(new OrgTeamsMeetingMissing(), { source: "job", context: { bookingId, hostUserId: primary.user_id } });
    }
  }
  ctx.log({ request: { op, locationType: input.locationType, attendees: 1 + input.coHosts.length, route: route.kind }, responseCode: 200 });

  await serviceTx(async (tx) => {
    await tx`
      update app.booking_hosts set graph_event_id = ${event.id}, ical_uid = ${event.iCalUId ?? null}
      where booking_id = ${bookingId} and user_id = ${primary.user_id}
    `;
    if (event.iCalUId) {
      await tx`update app.booking_hosts set ical_uid = ${event.iCalUId} where booking_id = ${bookingId} and user_id <> ${primary.user_id}`;
    }
    if (joinUrl) {
      await tx`update app.bookings set online_meeting_url = ${joinUrl} where id = ${bookingId}`;
    }
  });
  return {
    result: {
      op,
      graphEventId: event.id,
      hasJoinUrl: Boolean(joinUrl),
      ...(route.kind === "org" ? { route: "org", ...(teams ? { teams } : {}) } : {}),
    },
  };
}

class OrgTeamsMeetingMissing extends Error {
  constructor() {
    super(
      "A Teams booking was written through the Outlook organization connection, but Microsoft 365 attached no Teams meeting and the app could not create one. The host should call the invitee or send a Teams link. See docs/outlook-org-connection-admin-steps.md (Teams).",
    );
    this.name = "OrgTeamsMeetingMissing";
  }
}

/**
 * Fallback on the org path: creates a Teams meeting with POST /users/{mailbox}/onlineMeetings.
 * This needs the OnlineMeetings.ReadWrite.All application permission and a Teams application
 * access policy granted to the host; without them Graph answers 403 and null is returned.
 */
async function orgTeamsMeeting(client: ReturnType<typeof graphClient>, input: EventPayloadInput): Promise<string | null> {
  try {
    const res = await client.post<{ joinWebUrl?: string | null }>(
      "/me/onlineMeetings",
      { startDateTime: input.startAt.toISOString(), endDateTime: input.endAt.toISOString(), subject: input.eventTypeName },
      { orgDeniedMarks: false, maxRetries: 1 },
    );
    return res.data?.joinWebUrl ?? null;
  } catch (err) {
    if (err instanceof GraphError && err.status >= 400 && err.status < 500) return null;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// graph_event_delete
// ---------------------------------------------------------------------------

async function deleteEvent(job: JobRow, ctx: JobContext) {
  const { bookingId, userId, graphEventId, role } = parsePayload(deletePayload, job);
  // The booking came back to this host (for example a second round-robin reassignment) and
  // its upsert may have adopted the old event: deleting now would cancel the live meeting.
  // A host swap names the role the user lost: the delete is skipped only when they hold that
  // role again, so a former primary who is now a collective co-host still loses the old
  // organizer event (spec 2.5). Payloads without a role keep the 2-argument check.
  const [superseded] = role
    ? await service()<{ yes: boolean }[]>`select app.outlook_delete_superseded(${bookingId}, ${userId}, ${role}::text) as yes`
    : await service()<{ yes: boolean }[]>`select app.outlook_delete_superseded(${bookingId}, ${userId}) as yes`;
  if (superseded?.yes) return { result: { skipped: "host_active_again" } };
  let id = graphEventId ?? null;
  if (!id) {
    const [row] = await service()<{ graph_event_id: string | null }[]>`
      select graph_event_id from app.booking_hosts where booking_id = ${bookingId} and user_id = ${userId}
    `;
    id = row?.graph_event_id ?? null;
  }
  if (!id) id = (await findTaggedEvent(userId, bookingId))?.id ?? null;
  if (!id) return { result: { deleted: false, reason: "no event" } };

  let status = 204;
  try {
    // Deleting the organizer's copy sends cancellations to the attendees.
    await graphClient(userId).delete(`/me/events/${encodeURIComponent(id)}`);
  } catch (err) {
    if (!isGraphStatus(err, 404, 410)) throw err;
    status = 404;
  }
  ctx.log({ request: { op: "delete" }, responseCode: status });
  await service()`delete from app.busy_blocks where user_id = ${userId} and graph_event_id = ${id}`;
  return { result: { deleted: status === 204 } };
}

// ---------------------------------------------------------------------------
// graph_subscription_ensure and graph_delta_sync
// ---------------------------------------------------------------------------

async function ensureSub(job: JobRow) {
  const { userId } = parsePayload(userPayload, job);
  return { result: { outcome: await ensureSubscription(userId) } };
}

/**
 * Limits for the Graph requests of a delta sync. A mailbox whose requests hang fails each
 * attempt after one 10-second timeout instead of holding the delta worker for minutes.
 */
export const DELTA_GRAPH_LIMITS: GraphLimits = { timeoutMs: 10_000, maxRetries: 1, maxInlineWaitSeconds: 5 };

/**
 * Limits for the Graph requests of Outlook event writes (graph_event_upsert and
 * graph_event_delete), which run on the main worker. A throttled request whose Retry-After
 * exceeds five seconds fails the attempt at once (GraphThrottledError, retried after at least
 * MIN_THROTTLED_RETRY_SECONDS) instead of sleeping up to three times 20 seconds in the worker
 * while booking emails and other outbox jobs wait. The default timeout is kept: creating an
 * event with a Teams meeting can take several seconds, and a POST that times out after Graph
 * created the event is only found again by its tag on the next attempt.
 */
export const OUTLOOK_WRITE_GRAPH_LIMITS: GraphLimits = { maxInlineWaitSeconds: 5 };

async function deltaSync(job: JobRow) {
  const { userId } = parsePayload(userPayload, job);
  const report = await runWithGraphLimits(DELTA_GRAPH_LIMITS, () => syncDelta(userId));
  return {
    result: {
      mode: report.mode,
      upserted: report.upserted,
      deleted: report.deleted,
      conflicts: report.conflicts.length,
      ...(report.skipped ? { skipped: report.skipped } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Reconciliation of bookings without an Outlook event
// ---------------------------------------------------------------------------

/** Bookings re-queued per run at most. */
const RECONCILE_BATCH = 100;
/** A booking is re-queued at most once per window: the window number is part of the idempotency key. */
const RECONCILE_WINDOW_MS = 6 * 3600_000;

/**
 * Re-queues graph_event_upsert for confirmed future bookings whose primary host has a
 * healthy Outlook connection (or the Outlook organization connection) but no Outlook event, when no upsert job for the booking is
 * open (pending, running or waiting to retry). This repairs bookings whose upsert job died,
 * for example during a long Graph outage. Imported bookings are left alone. Bookings already
 * re-queued in the current window are left out of the selection, so when the nearest
 * RECONCILE_BATCH keep failing, later runs in the window move on to the next bookings.
 * Returns the number of jobs enqueued.
 */
export async function reconcileMissingEvents(db: Db = service(), now = Date.now()): Promise<number> {
  const window = Math.floor(now / RECONCILE_WINDOW_MS);
  const orgOn = await outlookOrgConnectionOn();
  const rows = await db<{ id: string }[]>`
    select b.id
    from app.bookings b
    join app.booking_hosts bh on bh.booking_id = b.id and bh.role = 'primary' and bh.active
    where app.calendar_connected(bh.user_id, ${orgOn}) and b.status = 'confirmed' and b.start_at > ${new Date(now)} and b.import_source is null
      and bh.graph_event_id is null
      and not exists (
        select 1 from app.jobs j
        where j.kind = 'graph_event_upsert' and j.booking_id = b.id and j.status in ('pending', 'running', 'failed')
      )
      and not exists (
        select 1 from app.jobs j
        where j.kind = 'graph_event_upsert' and j.idempotency_key = b.id::text || ${`:upsert:reconcile:${window}`}
      )
    order by b.start_at
    limit ${RECONCILE_BATCH}
  `;
  let n = 0;
  for (const r of rows) {
    const payload: JobPayloads["graph_event_upsert"] = { bookingId: r.id };
    // Same key format as enqueueGraphUpsert in booking/side-effects.ts, with a reconcile suffix.
    const id = await enqueue(db, {
      kind: "graph_event_upsert",
      payload,
      idempotencyKey: `${r.id}:upsert:reconcile:${window}`,
      bookingId: r.id,
    });
    if (id) n++;
  }
  return n;
}

/**
 * The host whose Outlook calendar a graph_event_upsert or graph_event_delete job writes:
 * the booking's active primary host for an upsert (the event is created on that calendar),
 * the payload's user for a delete. Null for other kinds or when there is no such host.
 */
export async function outlookJobHostId(
  db: Db,
  job: { kind: string; booking_id: string | null; payload: Record<string, unknown> },
): Promise<string | null> {
  if (job.kind === "graph_event_delete") {
    const parsed = deletePayload.safeParse(job.payload);
    return parsed.success ? parsed.data.userId : null;
  }
  if (job.kind !== "graph_event_upsert" || !job.booking_id) return null;
  const [host] = await db<{ user_id: string }[]>`
    select user_id from app.booking_hosts where booking_id = ${job.booking_id} and role = 'primary' and active limit 1
  `;
  return host?.user_id ?? null;
}

// ---------------------------------------------------------------------------
// org_calendar_check
// ---------------------------------------------------------------------------

const orgCheckPayload = z.object({ scope: z.enum(["all", "stale"]) });

async function orgCalendarCheck(job: JobRow) {
  const { scope } = parsePayload(orgCheckPayload, job);
  const report = await runOrgCalendarCheck(scope);
  return { result: { scope, ...report } };
}

/** Job handlers owned by the graph module. Keys are job kinds. */
export const graphHandlers: Record<string, JobHandler> = {
  graph_event_upsert: wrap((job, ctx) => runWithGraphLimits(OUTLOOK_WRITE_GRAPH_LIMITS, () => upsertEvent(job, ctx))),
  graph_event_delete: wrap((job, ctx) => runWithGraphLimits(OUTLOOK_WRITE_GRAPH_LIMITS, () => deleteEvent(job, ctx))),
  graph_subscription_ensure: wrap(ensureSub),
  graph_delta_sync: wrap(deltaSync),
  org_calendar_check: orgCalendarCheck,
};
