import "server-only";
import { z } from "zod";
import { TIME_OFF_NOTE_MAX } from "@/lib/time-off";
import type { OverlappingBooking, TimeOffBlock as StoredTimeOffBlock } from "@/server/time-off";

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
