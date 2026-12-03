import { describe, expect, it } from "vitest";
import { generateSlots, type BusyBlock, type Schedule, type Slot } from "@/server/scheduling";
import { allDayDateIn } from "@/server/scheduling/slots";
import { parseEvent, parseScheduleItems } from "@/server/graph/busy";
import type { GraphEvent } from "@/server/graph/client";
import { LA, NY, host, local, schedule, settings, t } from "./scheduling-fixtures";

/**
 * FB-04: an all-day Outlook event (for example Rippling PTO, which Graph returns at UTC
 * midnight) is cached and checked from local midnight to local midnight in the host's zone
 * (users.timezone), in the delta sync, the window sync and the live check before a booking.
 */

/** Wednesday 2026-12-02, 12:00 in Los Angeles. */
const NOW = Date.parse("2026-12-02T20:00:00Z");
const HOUR = 3_600_000;

/** Out of office on Thursday 2026-12-24, as calendarView returns it with Prefer: outlook.timezone="UTC". */
function pto(start = "2026-12-24T00:00:00", end = "2026-12-25T00:00:00"): GraphEvent {
  return {
    id: "pto-2026-12-24",
    isAllDay: true,
    showAs: "oof",
    start: { dateTime: `${start}.0000000`, timeZone: "UTC" },
    end: { dateTime: `${end}.0000000`, timeZone: "UTC" },
  };
}

/** The busy block the cache holds for an event, for a host in `zone`. */
function cached(zone: string, event: GraphEvent = pto()): BusyBlock {
  const parsed = parseEvent(event, zone);
  if (!parsed) throw new Error("event did not parse");
  return { start: parsed.startAt.getTime(), end: parsed.endAt.getTime(), showAs: parsed.showAs, isAllDay: parsed.isAllDay };
}

/** getSchedule item in UTC, as the live check receives it. */
const item = (start: string, end: string, status = "oof") => ({
  status,
  start: { dateTime: `${start}.0000000`, timeZone: "UTC" },
  end: { dateTime: `${end}.0000000`, timeZone: "UTC" },
});

function onDate(slots: Slot[], date: string, zone: string): string[] {
  return slots
    .map((s) => local(s.start, zone))
    .filter((l) => l.startsWith(date))
    .map((l) => l.slice(11));
}

function times(from: string, to: string): string[] {
  const out: string[] = [];
  const [fh, fm] = from.split(":").map(Number);
  const [th, tm] = to.split(":").map(Number);
  for (let m = fh * 60 + fm; m <= th * 60 + tm; m += 30) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return out;
}

function workdays(zone: string, start: string, end: string): Schedule {
  const day = [{ start, end }];
  return schedule(zone, { mon: day, tue: day, wed: day, thu: day, fri: day });
}

const cases = [
  // Winter in Los Angeles: UTC-midnight boundaries fall at 16:00 local on the day before.
  { name: "Los Angeles", zone: LA, hours: ["09:00", "17:00"], graphLocalMidnight: "08:00:00", lastSlots: ["16:00", "16:30"] },
  // New York rep with late-evening hours: UTC-midnight boundaries fall at 19:00 local.
  { name: "New York", zone: NY, hours: ["09:00", "22:00"], graphLocalMidnight: "05:00:00", lastSlots: ["21:00", "21:30"] },
];

describe.each(cases)("all-day out of office on Dec 24 for a $name host", ({ zone, hours, graphLocalMidnight, lastSlots }) => {
  const dec23 = { start: t("2026-12-23T00:00", zone), end: t("2026-12-24T00:00", zone) };
  const dec24 = { start: t("2026-12-24T00:00", zone), end: t("2026-12-25T00:00", zone) };
  const overlaps = (b: { start: number; end: number }, r: { start: number; end: number }) => b.start < r.end && b.end > r.start;

  it("is cached from local midnight on Dec 24 to local midnight on Dec 25", () => {
    expect(cached(zone)).toEqual({ ...dec24, showAs: "oof", isAllDay: true });
    // Graph can also return midnight in the event's own zone converted to UTC.
    expect(cached(zone, pto(`2026-12-24T${graphLocalMidnight}`, `2026-12-25T${graphLocalMidnight}`))).toEqual({
      ...dec24,
      showAs: "oof",
      isAllDay: true,
    });
    expect(overlaps(cached(zone), dec23)).toBe(false);
  });

  it("is anchored to the same local day by the live check, and nothing of Dec 23 is busy", () => {
    // The slot at 16:00-17:00 local on Dec 24 (Los Angeles) or 21:00-22:00 (New York).
    const late24 = { from: t(`2026-12-24T${lastSlots[0]}`, zone), to: t(`2026-12-24T${lastSlots[0]}`, zone) + HOUR };
    const late23 = { from: t(`2026-12-23T${lastSlots[0]}`, zone), to: t(`2026-12-23T${lastSlots[0]}`, zone) + HOUR };
    const items = [item("2026-12-24T00:00:00", "2026-12-25T00:00:00")];
    expect(parseScheduleItems(items, zone, late24.from, late24.to)).toEqual([{ ...dec24, showAs: "oof", isAllDay: true }]);
    expect(parseScheduleItems(items, zone, late23.from, late23.to)).toEqual([]);
  });

  it("blocks every slot on Dec 24 and none on Dec 23", () => {
    const [start, end] = hours;
    const run = (busy: BusyBlock[]) =>
      generateSlots({
        mode: "individual",
        settings: settings({ schedule: workdays(zone, start, end) }),
        hosts: [host("u1", { timezone: zone, busy })],
        now: NOW,
      });
    const free = run([]);
    const fullDay = times(start, lastSlots[1]);
    expect(onDate(free, "2026-12-24", zone)).toEqual(fullDay);

    const slots = run([cached(zone)]);
    expect(onDate(slots, "2026-12-24", zone)).toEqual([]);
    expect(onDate(slots, "2026-12-23", zone)).toEqual(fullDay);
    expect(onDate(slots, "2026-12-23", zone).slice(-2)).toEqual(lastSlots);
    expect(onDate(slots, "2026-12-25", zone)).toEqual(fullDay);
  });
});

describe("live check items", () => {
  const from = t("2026-12-24T09:00", LA);
  const to = t("2026-12-24T17:00", LA);

  it("keeps timed items as they are and drops free items and items outside the window", () => {
    const items = [
      item("2026-12-24T18:00:00", "2026-12-24T19:00:00", "busy"),
      item("2026-12-24T19:00:00", "2026-12-24T20:00:00", "free"),
      item("2026-12-23T18:00:00", "2026-12-23T19:00:00", "busy"),
    ];
    expect(parseScheduleItems(items, LA, from, to)).toEqual([
      { start: Date.parse("2026-12-24T18:00:00Z"), end: Date.parse("2026-12-24T19:00:00Z"), showAs: "busy", isAllDay: false },
    ]);
  });

  it("keeps a whole-day item that already starts at local midnight", () => {
    const items = [item("2026-12-24T08:00:00", "2026-12-25T08:00:00")];
    expect(parseScheduleItems(items, LA, from, to)).toEqual([
      { start: t("2026-12-24T00:00", LA), end: t("2026-12-25T00:00", LA), showAs: "oof", isAllDay: false },
    ]);
  });

  it("anchors multi-day items at UTC midnight to the host's local days", () => {
    const items = [item("2026-12-23T00:00:00", "2026-12-26T00:00:00")];
    expect(parseScheduleItems(items, LA, from, to)).toEqual([
      { start: t("2026-12-23T00:00", LA), end: t("2026-12-26T00:00", LA), showAs: "oof", isAllDay: true },
    ]);
  });
});

describe("allDayDateIn", () => {
  it("reads local midnight in the host's zone as that date, also east of UTC+12", () => {
    // Midnight on Dec 24 in Auckland (UTC+13 in summer) is 11:00 UTC on Dec 23.
    expect(allDayDateIn(Date.parse("2026-12-23T11:00:00Z"), "Pacific/Auckland")).toBe("2026-12-24");
    expect(allDayDateIn(t("2026-12-24T00:00", LA), LA)).toBe("2026-12-24");
    // Other boundaries round to the nearest UTC midnight.
    expect(allDayDateIn(Date.parse("2026-12-24T00:00:00Z"), LA)).toBe("2026-12-24");
    expect(allDayDateIn(Date.parse("2026-12-24T05:00:00Z"), LA)).toBe("2026-12-24");
    expect(allDayDateIn(Date.parse("2026-12-24T00:00:00Z"), "Not/AZone")).toBe("2026-12-24");
  });
});
