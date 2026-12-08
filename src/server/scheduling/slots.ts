/**
 * Slot generation (PLAN 4.1). Pure: no I/O, no clock reads. All instants are epoch
 * milliseconds in UTC; wall-clock math happens in the schedule's IANA zone with Luxon.
 *
 * Rules implemented here:
 * - Weekly rules and date overrides are expanded per local date in the schedule's zone.
 *   A date override replaces the weekly rules for that date (empty = closed).
 * - Candidate slots step by slotIntervalMin in absolute time from each interval start, so
 *   a 09:30-18:30 rule always covers nine real hours, including on DST transition days.
 * - Local times that do not exist (spring-forward gap) resolve to the transition instant,
 *   so a rule touching the gap never yields slots inside it. Ambiguous local times
 *   (fall-back overlap) resolve to the earlier offset. Results are deduplicated by start.
 * - Blocked range = [start - bufferBefore, end + bufferAfter). A host is free when the
 *   blocked range intersects no busy block whose showAs is in host.unavailableShowAs, no
 *   time-off block (host.timeOff, always blocking) and no existing booked range (which
 *   already includes that booking's buffers).
 * - All-day events follow the same showAs rule and block the host's local calendar days
 *   (host.timezone). The busy cache and the live check store them from local midnight to
 *   local midnight in users.timezone; they are anchored again here (see resolveAllDay), which
 *   only matters for a block stored before a change of the host's zone. All-day events whose
 *   showAs is not in the unavailable set (e.g. "free") never block.
 * - Host schedule: when host.schedule is non-null, the host is available only where BOTH
 *   the event type schedule and the host's own schedule are open (intersection). The slot
 *   itself must fit inside the host's schedule; buffers may extend outside working hours.
 * - No event type schedule (settings.schedule null, team event types without one): the
 *   candidate start times come from each considered host's own schedule, and each host's
 *   booking window is evaluated in that schedule's zone.
 * - Slots starting before now + minNotice, or after the end of the local day (schedule
 *   zone) that is bookingWindowDays after now, are dropped.
 * - Daily caps (host.dailyCap) and the event cap (settings.maxPerDay) are counted per host
 *   per local date in the host's zone, keyed by the slot's start.
 */
import { DateTime, IANAZone } from "luxon";
import type { HardBlock, SoftConflict } from "@/lib/host-swap";
import type {
  BusyBlock,
  GenerateSlotsInput,
  HostAvailabilityInput,
  Interval,
  Range,
  Schedule,
  Slot,
  Weekday,
} from "./types";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const WEEKDAYS: Weekday[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** Slot interval default from PLAN section 12: equal to the duration, minimum 15 minutes. */
export function defaultSlotInterval(durationMin: number, slotIntervalMin: number | null): number {
  return slotIntervalMin ?? Math.max(15, durationMin);
}

function parseWallTime(value: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) throw new Error(`Invalid wall time: ${value}`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (minute > 59 || hour > 24 || (hour === 24 && minute !== 0)) {
    throw new Error(`Invalid wall time: ${value}`);
  }
  return { hour, minute };
}

function offsetAt(ms: number, zone: string): number {
  return DateTime.fromMillis(ms, { zone }).offset;
}

/**
 * Resolves a local wall time on a date to a UTC instant. Times inside a DST gap resolve
 * to the transition instant (the first valid instant after the gap). "24:00" is the start
 * of the next day.
 */
export function localToInstant(date: string, time: string, zone: string): number {
  const [year, month, day] = date.split("-").map(Number);
  const { hour, minute } = parseWallTime(time);
  if (hour === 24) {
    const next = DateTime.fromObject({ year, month, day }, { zone }).plus({ days: 1 });
    return localToInstant(next.toISODate()!, "00:00", zone);
  }
  const dt = DateTime.fromObject({ year, month, day, hour, minute }, { zone });
  if (!dt.isValid) throw new Error(`Invalid local time ${date} ${time} in ${zone}`);
  if (dt.day === day && dt.hour === hour && dt.minute === minute) {
    // Luxon resolves an ambiguous (fall-back) wall time with the offset in effect at the
    // real current time, which would make results depend on the clock. Always prefer the
    // earlier occurrence: if the offset a few hours before differs and also produces this
    // wall time at an earlier instant, use that instant.
    const ms = dt.toMillis();
    const before = offsetAt(ms - 6 * 60 * MINUTE, zone);
    if (before !== dt.offset) {
      const earlier = ms + (dt.offset - before) * MINUTE;
      if (earlier < ms && offsetAt(earlier, zone) === before) return earlier;
    }
    return ms;
  }

  // Nonexistent local time. Luxon shifted it forward; find the transition instant by
  // binary search on the offset (transitions are at most a few hours apart from here).
  const target = dt.offset;
  let lo = dt.toMillis() - 6 * 60 * MINUTE;
  let hi = dt.toMillis();
  if (offsetAt(lo, zone) === target) return dt.toMillis();
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (offsetAt(mid, zone) === target) hi = mid;
    else lo = mid;
  }
  return hi;
}

function weekdayOf(date: string, zone: string): Weekday {
  const dt = DateTime.fromISO(date, { zone });
  return WEEKDAYS[dt.weekday - 1];
}

function intervalsForDate(schedule: Schedule, date: string, overrides: Map<string, Interval[]>) {
  return overrides.get(date) ?? schedule.weekly[weekdayOf(date, schedule.timezone)] ?? [];
}

function overrideMap(schedule: Schedule): Map<string, Interval[]> {
  const map = new Map<string, Interval[]>();
  for (const o of schedule.overrides) {
    // Several overrides for one date are combined.
    map.set(o.date, [...(map.get(o.date) ?? []), ...o.intervals]);
  }
  return map;
}

/**
 * Expands a schedule into UTC ranges, in local-date order, for every local date that can
 * overlap [from, to). Ranges are not merged, so callers can step from each interval start.
 */
export function expandSchedule(schedule: Schedule, from: number, to: number): Range[] {
  const zone = schedule.timezone;
  const overrides = overrideMap(schedule);
  const out: Range[] = [];
  let cursor = DateTime.fromMillis(from - DAY, { zone }).startOf("day");
  const last = DateTime.fromMillis(to + DAY, { zone }).toISODate()!;
  for (let guard = 0; guard < 1000; guard++) {
    const date = cursor.toISODate()!;
    if (date > last) break;
    for (const interval of intervalsForDate(schedule, date, overrides)) {
      const start = localToInstant(date, interval.start, zone);
      const end = localToInstant(date, interval.end, zone);
      if (end > start && end > from && start < to) out.push({ start, end });
    }
    cursor = cursor.plus({ days: 1 }).startOf("day");
  }
  return out;
}

/** Sorts and merges overlapping or adjacent ranges. */
export function mergeRanges(ranges: Range[]): Range[] {
  const sorted = ranges.filter((r) => r.end > r.start).sort((a, b) => a.start - b.start);
  const out: Range[] = [];
  for (const r of sorted) {
    const prev = out[out.length - 1];
    if (prev && r.start <= prev.end) prev.end = Math.max(prev.end, r.end);
    else out.push({ start: r.start, end: r.end });
  }
  return out;
}

/**
 * The calendar date ("YYYY-MM-DD") of the UTC midnight nearest to an all-day event
 * boundary. Graph returns all-day events either at UTC midnight or as midnight in the
 * event's own zone converted to UTC (offsets up to 12 hours), such as 08:00Z for midnight
 * in Los Angeles.
 */
export function allDayDate(ms: number): string {
  return DateTime.fromMillis(ms + DAY / 2, { zone: "UTC" }).toISODate()!;
}

/**
 * The calendar date an all-day event boundary stands for, for a host in `zone`. A boundary
 * at local midnight in the zone is that local date (the busy cache stores all-day events
 * this way, which also holds for zones more than 12 hours east of UTC). Any other boundary
 * is the date of the nearest UTC midnight (see allDayDate).
 */
export function allDayDateIn(ms: number, zone: string): string {
  if (IANAZone.isValidZone(zone)) {
    const local = DateTime.fromMillis(ms, { zone });
    if (local.hour === 0 && local.minute === 0 && local.second === 0 && local.millisecond === 0) return local.toISODate()!;
  }
  return allDayDate(ms);
}

/**
 * Local midnight in `zone` on the date an all-day event boundary stands for. When midnight
 * does not exist that day the boundary is the transition instant, and when it occurs twice
 * it is the earlier instant (see localToInstant). The zone must be valid.
 */
export function allDayBoundary(ms: number, zone: string): number {
  return localToInstant(allDayDateIn(ms, zone), "00:00", zone);
}

/**
 * Anchors an all-day block to the host's local calendar days: from local midnight on its
 * first date to local midnight after its last date. The Graph sync already stores all-day
 * events this way in users.timezone, so this changes nothing for them; it keeps a block
 * cached before a change of the host's zone on the right local days until the next sync.
 * An invalid zone keeps the block.
 */
export function resolveAllDay(block: Range, zone: string): Range {
  if (!IANAZone.isValidZone(zone)) return { start: block.start, end: block.end };
  const start = allDayBoundary(block.start, zone);
  const end = allDayBoundary(block.end, zone);
  return end > start ? { start, end } : { start: block.start, end: block.end };
}

function blockingRange(b: BusyBlock, zone: string): Range {
  return b.isAllDay ? resolveAllDay(b, zone) : { start: b.start, end: b.end };
}

/** Index of the first merged range whose end is after `point`. */
function firstEndingAfter(merged: Range[], point: number): number {
  let lo = 0;
  let hi = merged.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (merged[mid].end > point) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** True when the half-open range [start, end) overlaps any merged range. */
function intersectsAny(merged: Range[], start: number, end: number): boolean {
  const i = firstEndingAfter(merged, start);
  return i < merged.length && merged[i].start < end;
}

/** True when [start, end) lies entirely inside one merged range. */
function containedIn(merged: Range[], start: number, end: number): boolean {
  const i = firstEndingAfter(merged, start);
  return i < merged.length && merged[i].start <= start && merged[i].end >= end;
}

type PreparedHost = {
  host: HostAvailabilityInput;
  blocking: Range[];
  /** The host's schedule expanded per interval (not merged), for the slot grid. */
  intervals: Range[] | null;
  ownSchedule: Range[] | null;
  /** Latest slot start inside this host's booking window. */
  latestStart: number;
  dayKeys: Map<number, string>;
};

/** The host's busy blocks that block time (showAs in the unavailable set), on their local days. */
function blockingBusy(host: HostAvailabilityInput): (Range & { showAs: string })[] {
  const unavailable = new Set(host.unavailableShowAs);
  return host.busy
    .filter((b) => unavailable.has(b.showAs))
    .map((b) => ({ ...blockingRange(b, host.timezone), showAs: b.showAs }));
}

function prepareHost(host: HostAvailabilityInput, from: number, to: number, latestStart: number): PreparedHost {
  const busy = blockingBusy(host).map((b) => ({ start: b.start, end: b.end }));
  const intervals = host.schedule ? expandSchedule(host.schedule, from, to) : null;
  return {
    host,
    blocking: mergeRanges([...busy, ...(host.timeOff ?? []), ...host.booked]),
    intervals,
    ownSchedule: intervals ? mergeRanges(intervals) : null,
    latestStart,
    dayKeys: new Map(),
  };
}

function hostLocalDate(p: PreparedHost, start: number): string {
  let key = p.dayKeys.get(start);
  if (key === undefined) {
    key = DateTime.fromMillis(start, { zone: p.host.timezone }).toISODate()!;
    p.dayKeys.set(start, key);
  }
  return key;
}

function isHostFree(
  p: PreparedHost,
  slot: Range,
  blocked: Range,
  maxPerDay: number | null,
  eventBookingsPerDay: Record<string, Record<string, number>> | undefined,
): boolean {
  const { host } = p;
  if (!host.eligible) return false;
  if (slot.start > p.latestStart) return false;
  if (p.ownSchedule && !containedIn(p.ownSchedule, slot.start, slot.end)) return false;
  if (intersectsAny(p.blocking, blocked.start, blocked.end)) return false;
  if (host.dailyCap !== null || maxPerDay !== null) {
    const day = hostLocalDate(p, slot.start);
    if (host.dailyCap !== null && (host.bookingsPerDay[day] ?? 0) >= host.dailyCap) return false;
    if (maxPerDay !== null && (eventBookingsPerDay?.[host.userId]?.[day] ?? 0) >= maxPerDay) {
      return false;
    }
  }
  return true;
}

export function generateSlots(input: GenerateSlotsInput): Slot[] {
  const { settings, now, mode } = input;
  const durationMs = settings.durationMin * MINUTE;
  const stepMs = settings.slotIntervalMin * MINUTE;
  if (durationMs <= 0 || stepMs <= 0) throw new Error("duration and slot interval must be positive");

  // Hosts whose availability determines the slot, per mode.
  let considered: HostAvailabilityInput[];
  if (mode === "individual") considered = input.hosts.slice(0, 1);
  else if (mode === "collective") considered = input.hosts.filter((h) => h.isRequired);
  else considered = input.hosts.filter((h) => h.eligible);
  if (considered.length === 0) return [];
  if (mode === "collective" && considered.some((h) => !h.eligible)) return [];

  // The booking window ends at the end of a local day: in the event type schedule's zone,
  // or, without one, in each host's own schedule zone.
  const earliest = Math.max(now + settings.minNoticeMin * MINUTE, input.from ?? -Infinity);
  const rangeEnd = (input.to ?? Infinity) - 1;
  const latestIn = (zone: string) =>
    Math.min(
      DateTime.fromMillis(now, { zone }).plus({ days: settings.bookingWindowDays }).endOf("day").toMillis(),
      rangeEnd,
    );
  const eventSchedule = settings.schedule;
  const hostLatest = considered.map((h) =>
    latestIn(eventSchedule?.timezone ?? h.schedule?.timezone ?? h.timezone),
  );
  const latestStart = Math.max(...hostLatest);
  if (latestStart < earliest) return [];

  const rangeFrom = earliest;
  const rangeTo = latestStart + durationMs;
  const prepared = considered.map((h, i) => prepareHost(h, rangeFrom, rangeTo, hostLatest[i]));
  const bufferBefore = settings.bufferBeforeMin * MINUTE;
  const bufferAfter = settings.bufferAfterMin * MINUTE;

  // Candidate starts step from each interval of the event type schedule or, without one,
  // of each considered host's own schedule.
  const grid = eventSchedule
    ? expandSchedule(eventSchedule, rangeFrom, rangeTo)
    : prepared.flatMap((p) => p.intervals ?? []);

  const byStart = new Map<number, Slot>();
  // Hosts that share working hours repeat the same starts; each start is evaluated once.
  const evaluated = new Set<number>();
  for (const interval of grid) {
    for (let start = interval.start; start + durationMs <= interval.end; start += stepMs) {
      if (start < earliest) continue;
      if (start > latestStart) break;
      if (evaluated.has(start)) continue;
      evaluated.add(start);
      const slot = { start, end: start + durationMs };
      const blocked = { start: start - bufferBefore, end: slot.end + bufferAfter };
      const free = prepared
        .filter((p) =>
          isHostFree(p, slot, blocked, settings.maxPerDay, input.eventBookingsPerDay),
        )
        .map((p) => p.host.userId);
      const ok = mode === "round_robin" ? free.length > 0 : free.length === prepared.length;
      if (ok) byStart.set(start, { ...slot, freeHostIds: free });
    }
  }
  return [...byStart.values()].sort((a, b) => a.start - b.start);
}

// ---------------------------------------------------------------------------
// Reasons for one host (host swap, spec 2.2)
// ---------------------------------------------------------------------------

/** Hard blocks explainHostAvailability can find; the swap service adds the booking's own. */
export type HostHardBlock = Extract<HardBlock, "host_double_booked" | "target_no_calendar">;

/** Soft conflicts explainHostAvailability reports. "unavailable" is a caller view (swap-rules.ts). */
export type HostConflict = Exclude<SoftConflict, { code: "unavailable" }>;

export type HostExplanation = { hardBlocks: HostHardBlock[]; conflicts: HostConflict[] };

const OUTLOOK_SHOW_AS: Record<string, "busy" | "tentative" | "workingElsewhere"> = {
  busy: "busy",
  tentative: "tentative",
  workingElsewhere: "workingElsewhere",
};

const overlaps = (r: Range, blocked: Range) => r.start < blocked.end && r.end > blocked.start;
const isoOf = (ms: number) => new Date(ms).toISOString();

/**
 * Why `host` cannot take a booking at `slot` whose blocked range (buffers included) is
 * `blocked`, by the same rules as isHostFree(): busy blocks whose showAs is in the host's
 * unavailable set (all-day blocks on the host's local days), time off, BTC holds, and the
 * host's own schedule, which must contain the slot itself. Daily caps are not checked (A3).
 *
 * - Hard blocks: host_double_booked (a BTC hold overlaps the blocked range) and
 *   target_no_calendar (the host is not eligible: no healthy Outlook connection).
 * - Soft conflicts, timed ones first in start order: outlook_busy (with showAs),
 *   out_of_office (showAs "oof"), time_off; then outside_working_hours; then
 *   outlook_not_verified when the busy blocks were not read live.
 *
 * Only blocks overlapping the blocked range are returned, each once, with their own start and
 * end as ISO strings. Busy blocks carry no subjects.
 */
export function explainHostAvailability(
  host: HostAvailabilityInput,
  slot: Range,
  blocked: Range,
  opts: { checkedLive: boolean },
): HostExplanation {
  const hardBlocks: HostHardBlock[] = [];
  if (host.booked.some((r) => overlaps(r, blocked))) hardBlocks.push("host_double_booked");
  if (!host.eligible) hardBlocks.push("target_no_calendar");

  const timed: (HostConflict & { at: number })[] = [];
  for (const b of blockingBusy(host)) {
    if (!overlaps(b, blocked)) continue;
    if (b.showAs === "oof") timed.push({ code: "out_of_office", start: isoOf(b.start), end: isoOf(b.end), at: b.start });
    else timed.push({ code: "outlook_busy", start: isoOf(b.start), end: isoOf(b.end), showAs: OUTLOOK_SHOW_AS[b.showAs] ?? "busy", at: b.start });
  }
  for (const r of host.timeOff ?? []) {
    if (overlaps(r, blocked)) timed.push({ code: "time_off", start: isoOf(r.start), end: isoOf(r.end), at: r.start });
  }
  timed.sort((a, b) => a.at - b.at);

  const seen = new Set<string>();
  const conflicts: HostConflict[] = [];
  for (const { at, ...c } of timed) {
    void at;
    const key = JSON.stringify(c);
    if (seen.has(key)) continue;
    seen.add(key);
    conflicts.push(c);
  }
  const prepared = prepareHost(host, slot.start, slot.end, slot.start);
  if (prepared.ownSchedule && !containedIn(prepared.ownSchedule, slot.start, slot.end)) {
    conflicts.push({ code: "outside_working_hours" });
  }
  if (!opts.checkedLive) conflicts.push({ code: "outlook_not_verified" });
  return { hardBlocks, conflicts };
}
