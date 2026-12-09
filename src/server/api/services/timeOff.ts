import "server-only";
import { z } from "zod";
import { can } from "@/lib/permissions";
import { TIME_OFF_NOTE_MAX } from "@/lib/time-off";
import { ApiError, asCaller, invalid, notFound, requireCapability, type Caller } from "@/server/api/context";
import { launchApiError } from "@/server/api/errors";
import { apiIdempotencyKey, requestHash } from "@/server/api/idempotency";
import type { Tx } from "@/server/db/client";
import {
  createTimeOff,
  deleteTimeOff,
  getTimeOff,
  listTimeOff,
  overlappingBookings,
  type CreateTimeOffResult,
  type OverlappingBooking,
  type TimeOffBlock as StoredTimeOffBlock,
} from "@/server/time-off";

/**
 * Time off API (spec 5), shared by the REST routes (/api/v1/time-off) and the MCP tools. Same
 * rules, zone handling, limits and audit as Admin > Time off: the work is done by
 * src/server/time-off as the caller, under row-level security.
 */

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export const listTimeOffSchema = z.object({
  /** Only this person's blocks. */
  userId: z.string().uuid().optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).max(10000).default(0),
});

/** Dates and times are read in the person's zone (their default schedule's zone, else their profile zone). */
export const createTimeOffSchema = z.strictObject({
  userId: z.string().uuid().describe("The person who is away"),
  allDay: z.boolean().describe("Whole days (true) or a time window (false)"),
  startDate: z.string().regex(DATE, "Use YYYY-MM-DD.").describe("First day, YYYY-MM-DD in the person's zone"),
  endDate: z.string().regex(DATE, "Use YYYY-MM-DD.").optional().describe("Last day (all day) or end date (time window); defaults to startDate"),
  startTime: z.string().regex(TIME, "Use HH:MM (24-hour).").optional().describe("HH:MM in the person's zone; required when allDay is false"),
  endTime: z.string().regex(TIME, "Use HH:MM (24-hour).").optional().describe("HH:MM in the person's zone; required when allDay is false"),
  note: z.string().max(TIME_OFF_NOTE_MAX).nullable().optional().describe("Shown to the person and admins only; never in the audit log"),
  idempotencyKey: z.string().min(8).max(200).optional().describe("Retry-safe key, 8 to 200 characters, scoped to the caller"),
});

/** A time off block as the API returns it. Times are ISO 8601 in UTC; `timezone` is the zone the input was read in. */
export type TimeOffBlock = {
  id: string;
  userId: string;
  userName: string;
  start: string;
  end: string;
  allDay: boolean;
  timezone: string;
  /** Null for callers who may not manage time off (as on Admin > Time off). */
  note: string | null;
  /** User id of the person who added the block. */
  createdBy: string | null;
  createdAt: string;
};

/** A confirmed upcoming booking inside a new block: listed, not moved. Time and invitee name only. */
export type TimeOffOverlap = { bookingId: string; start: string; end: string; inviteeName: string };

export function toApiBlock(b: StoredTimeOffBlock, opts: { showNote: boolean }): TimeOffBlock {
  return {
    id: b.id,
    userId: b.userId,
    userName: b.userName,
    start: b.startsAt.toISOString(),
    end: b.endsAt.toISOString(),
    allDay: b.allDay,
    timezone: b.timezone,
    note: opts.showNote ? b.note : null,
    createdBy: b.createdBy,
    createdAt: b.createdAt.toISOString(),
  };
}

export function toApiOverlap(o: OverlappingBooking): TimeOffOverlap {
  return { bookingId: o.bookingId, start: o.startAt.toISOString(), end: o.endAt.toISOString(), inviteeName: o.inviteeName };
}

/** Notes are for the person and admins only (Admin > Time off shows managers the times). */
function showsNotes(caller: Caller): boolean {
  return can(caller.user.role, "time_off.manage_all");
}

export type TimeOffPage = { data: TimeOffBlock[]; page: { limit: number; offset: number; hasMore: boolean } };

/** GET /time-off and list_time_off: blocks that have not ended, soonest first. */
export async function listTimeOffApi(caller: Caller, raw: z.input<typeof listTimeOffSchema>): Promise<TimeOffPage> {
  requireCapability(caller, "time_off.read_all");
  const parsed = listTimeOffSchema.safeParse(raw);
  if (!parsed.success) throw invalid(parsed.error);
  const q = parsed.data;
  // One extra row tells whether another page follows.
  const rows = await asCaller(caller, (tx) => listTimeOff(tx, { userId: q.userId ?? null, limit: q.limit + 1, offset: q.offset }));
  const showNote = showsNotes(caller);
  return {
    data: rows.slice(0, q.limit).map((b) => toApiBlock(b, { showNote })),
    page: { limit: q.limit, offset: q.offset, hasMore: rows.length > q.limit },
  };
}

/** The answer of POST /time-off and add_time_off. */
export type CreateTimeOffAnswer = { block: TimeOffBlock; overlappingBookings: TimeOffOverlap[]; replayed: boolean };

/** A refused create as an API error: 404 not_found, 400 invalid_request with the fields, or 409 time_off_limit. */
function createFailure(res: Extract<CreateTimeOffResult, { ok: false }>): ApiError {
  if (res.code === "not_found") return launchApiError("not_found", undefined, "That person was not found or is no longer active.");
  if (res.code === "limit") return launchApiError("time_off_limit");
  const fields = Object.fromEntries(Object.entries(res.errors ?? {}).map(([k, v]) => [k === "_form" ? "_" : k, v]));
  return invalid("The request is invalid.", { fields });
}

/** app.api_idempotency_keys.kind of a time off create. */
export const TIME_OFF_IDEMPOTENCY_KIND = "time_off.create";

/**
 * The answer to a replayed key: the block it created while it exists, 409 idempotency_key_used
 * once it was deleted (a replay never recreates it), 409 idempotency_conflict for another body.
 * Null when the key is new.
 */
async function replayTimeOff(tx: Tx, key: string, hash: string): Promise<CreateTimeOffAnswer | null> {
  const [prior] = await tx<{ kind: string; request_hash: string; resource_id: string | null }[]>`
    select kind, request_hash, resource_id from app.api_idempotency_keys where key = ${key}
  `;
  if (!prior) return null;
  if (prior.kind !== TIME_OFF_IDEMPOTENCY_KIND || prior.request_hash !== hash) throw launchApiError("idempotency_conflict");
  const block = prior.resource_id ? await getTimeOff(tx, prior.resource_id) : null;
  if (!block) throw launchApiError("idempotency_key_used");
  const overlapping = await overlappingBookings(tx, block.userId, block);
  return { block: toApiBlock(block, { showNote: true }), overlappingBookings: overlapping.map(toApiOverlap), replayed: true };
}

/**
 * POST /time-off and add_time_off: adds a block for an active person, read in their zone.
 * Bookings inside it are listed, not moved. Audited as time_off.create (via api or mcp, never
 * the note) in the same transaction. With an idempotencyKey, the key (scoped to the caller) is
 * stored with the block in the same transaction; a refused request stores nothing.
 */
export async function createTimeOffApi(caller: Caller, raw: unknown): Promise<CreateTimeOffAnswer> {
  requireCapability(caller, "time_off.manage_all");
  const parsed = createTimeOffSchema.safeParse(raw);
  if (!parsed.success) throw invalid(parsed.error);
  const { idempotencyKey, ...body } = parsed.data;
  const { userId, ...input } = body;
  const key = apiIdempotencyKey(caller.user.id, idempotencyKey);
  const hash = requestHash(body);
  return asCaller(caller, async (tx) => {
    if (key) {
      // Serializes requests with one key, so concurrent retries create one block.
      await tx`select pg_advisory_xact_lock(hashtext(${key}))`;
      const replay = await replayTimeOff(tx, key, hash);
      if (replay) return replay;
    }
    const res = await createTimeOff(tx, { actorUserId: caller.user.id, userId, input });
    if (!res.ok) throw createFailure(res);
    if (key) {
      await tx`
        insert into app.api_idempotency_keys (key, kind, request_hash, resource_id)
        values (${key}, ${TIME_OFF_IDEMPOTENCY_KIND}, ${hash}, ${res.block.id})
      `;
    }
    return { block: toApiBlock(res.block, { showNote: true }), overlappingBookings: res.overlapping.map(toApiOverlap), replayed: false };
  });
}

const uuid = z.string().uuid();

/** DELETE /time-off/{id} and remove_time_off. Audited as time_off.delete (via api or mcp). */
export async function deleteTimeOffApi(caller: Caller, id: string): Promise<void> {
  requireCapability(caller, "time_off.manage_all");
  if (!uuid.safeParse(id).success) throw notFound("Time off");
  const removed = await asCaller(caller, (tx) => deleteTimeOff(tx, { actorUserId: caller.user.id, id }));
  if (!removed) throw notFound("Time off");
}
