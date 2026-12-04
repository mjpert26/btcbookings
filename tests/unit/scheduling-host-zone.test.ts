import { describe, expect, it } from "vitest";
import { generateSlots } from "@/server/scheduling";
import { allDayDate, resolveAllDay } from "@/server/scheduling/slots";
import type { BusyBlock, GenerateSlotsInput, Slot } from "@/server/scheduling";
import { parseEvent } from "@/server/graph/busy";
import { LA, NY, host, local, schedule, settings, t, weekdays } from "./scheduling-fixtures";

const HOUR = 3_600_000;

function onDate(slots: Slot[], date: string, zone: string): string[] {
  return slots
    .map((s) => local(s.start, zone))
    .filter((l) => l.startsWith(date))
    .map((l) => l.slice(11));
}

function times(from: string, to: string, stepMin: number): string[] {
  const out: string[] = [];
  for (let m = toMin(from); m <= toMin(to); m += stepMin) {
    out.push(`${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
  }
  return out;
}

function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/** An Outlook all-day event as Graph returns it with Prefer: outlook.timezone="UTC", cached for a host in `zone`. */
function graphAllDay(zone: string, startDate: string, endDate: string, showAs = "oof"): BusyBlock {
  const parsed = parseEvent({
    id: `pto-${startDate}`,
    isAllDay: true,
    showAs,
    start: { dateTime: `${startDate}T00:00:00.0000000`, timeZone: "UTC" },
    end: { dateTime: `${endDate}T00:00:00.0000000`, timeZone: "UTC" },
  }, zone);
  if (!parsed) throw new Error("all-day event did not parse");
  return { start: parsed.startAt.getTime(), end: parsed.endAt.getTime(), showAs: parsed.showAs, isAllDay: parsed.isAllDay };
}

const workday = (zone: string, start: string, end: string) => {
  const day = [{ start, end }];
  return schedule(zone, { mon: day, tue: day, wed: day, thu: day, fri: day });
};

/** Wednesday 2026-12-02, 12:00 in Los Angeles. */
const NOW = Date.parse("2026-12-02T20:00:00Z");

function individual(zone: string, sched = workday(zone, "09:00", "17:00"), patch: Partial<GenerateSlotsInput> = {}) {
  return (busy: BusyBlock[]) =>
    generateSlots({
      mode: "individual",
      settings: settings({ schedule: sched }),
      hosts: [host("u1", { timezone: zone, busy })],
      now: NOW,
      ...patch,
    });
}

describe("all-day Outlook events block the host's local calendar day", () => {
  it("Los Angeles host in winter: the whole out-of-office day is blocked and the day before is not", () => {
    const run = individual(LA);
    const before = run([]);
    expect(onDate(before, "2026-12-08", LA)).toEqual(times("09:00", "16:30", 30));

    const slots = run([graphAllDay(LA, "2026-12-08", "2026-12-09")]);
    // 16:00-17:00 PST is 00:00-01:00 UTC on the next date; it used to stay bookable.
    expect(onDate(slots, "2026-12-08", LA)).toEqual([]);
    // The previous afternoon used to be blocked from 16:00.
    expect(onDate(slots, "2026-12-07", LA)).toEqual(times("09:00", "16:30", 30));
    expect(onDate(slots, "2026-12-09", LA)).toEqual(times("09:00", "16:30", 30));
  });

  it("New York host with evening hours: 19:00-22:00 on the day off is blocked, the evening before is free", () => {
    const run = individual(NY, workday(NY, "09:00", "22:00"));
    const slots = run([graphAllDay(NY, "2026-12-08", "2026-12-09")]);
    expect(onDate(slots, "2026-12-08", NY)).toEqual([]);
    expect(onDate(slots, "2026-12-07", NY)).toEqual(times("09:00", "21:30", 30));
    expect(onDate(slots, "2026-12-09", NY)).toEqual(times("09:00", "21:30", 30));
  });

  it("New York host on the default template is unaffected on neighboring days", () => {
    const run = individual(NY, weekdays(NY));
    const slots = run([graphAllDay(NY, "2026-12-08", "2026-12-09")]);
    expect(onDate(slots, "2026-12-08", NY)).toEqual([]);
    expect(onDate(slots, "2026-12-07", NY)).toEqual(times("09:30", "18:00", 30));
    expect(onDate(slots, "2026-12-09", NY)).toEqual(times("09:30", "18:00", 30));
  });

  it("multi-day events block every local day and end at local midnight", () => {
    const slots = individual(LA)([graphAllDay(LA, "2026-12-08", "2026-12-11")]);
    for (const d of ["2026-12-08", "2026-12-09", "2026-12-10"]) expect(onDate(slots, d, LA)).toEqual([]);
    expect(onDate(slots, "2026-12-07", LA)).toHaveLength(16);
    expect(onDate(slots, "2026-12-11", LA)).toHaveLength(16);
  });

  it("uses the host's zone, not the event type schedule's zone", () => {
    // Event type schedule in New York, open around the clock; the host lives in Los Angeles.
    const slots = generateSlots({
      mode: "individual",
      settings: settings({ schedule: workday(NY, "00:00", "24:00") }),
      hosts: [host("u1", { timezone: LA, busy: [graphAllDay(LA, "2026-12-08", "2026-12-09")] })],
      now: NOW,
    });
    // The Los Angeles day off runs from 03:00 ET on Dec 8 to 03:00 ET on Dec 9.
    expect(onDate(slots, "2026-12-08", NY)).toEqual(times("00:00", "02:30", 30));
    expect(onDate(slots, "2026-12-09", NY)).toEqual(times("03:00", "23:30", 30));
  });

  it("all-day events whose status is not unavailable still never block", () => {
    const slots = individual(LA)([graphAllDay(LA, "2026-12-08", "2026-12-09", "free")]);
    expect(onDate(slots, "2026-12-08", LA)).toHaveLength(16);
  });

  it("resolves boundaries stored as UTC midnight or as converted local midnight", () => {
    const utc = { start: Date.parse("2026-12-08T00:00:00Z"), end: Date.parse("2026-12-09T00:00:00Z") };
    const converted = { start: Date.parse("2026-12-08T08:00:00Z"), end: Date.parse("2026-12-09T08:00:00Z") };
    const expected = { start: t("2026-12-08T00:00", LA), end: t("2026-12-09T00:00", LA) };
    expect(resolveAllDay(utc, LA)).toEqual(expected);
    expect(resolveAllDay(converted, LA)).toEqual(expected);
    expect(allDayDate(Date.parse("2026-12-07T22:00:00Z"))).toBe("2026-12-08");
    // A day that contains a DST change keeps its real length.
    const fallBack = resolveAllDay({ start: Date.parse("2026-11-01T00:00:00Z"), end: Date.parse("2026-11-02T00:00:00Z") }, NY);
    expect(fallBack.end - fallBack.start).toBe(25 * HOUR);
    // An invalid zone keeps the stored range instead of failing the whole page.
    expect(resolveAllDay(utc, "Not/AZone")).toEqual(utc);
  });
});

describe("team event types without a schedule use the hosts' own schedules", () => {
  function team(
    mode: "round_robin" | "collective",
    hosts: ReturnType<typeof host>[],
    patch: Partial<ReturnType<typeof settings>> = {},
    now = NOW,
  ) {
    return generateSlots({ mode, settings: settings({ schedule: null, ...patch }), hosts, now });
  }

  it("steps the grid from the host's working hours, not from UTC midnight", () => {
    const ny = host("ny", { timezone: NY, schedule: weekdays(NY) });
    const slots = team("round_robin", [ny], { durationMin: 45, slotIntervalMin: 45 });
    // 09:30-18:30 in 45-minute steps; the UTC grid used to start at 10:00.
    expect(onDate(slots, "2026-12-08", NY)).toEqual(times("09:30", "17:45", 45));
  });

  it("keeps slots that cross UTC midnight", () => {
    const la = host("la", { timezone: LA, schedule: workday(LA, "09:00", "17:00") });
    const slots = team("round_robin", [la], { durationMin: 60, slotIntervalMin: 30 });
    // 15:30-16:30 PST crosses 00:00 UTC and used to be dropped.
    expect(onDate(slots, "2026-12-08", LA)).toEqual(times("09:00", "16:00", 30));
  });

  it("ends the booking window at the end of the host's local day", () => {
    const la = host("la", { timezone: LA, schedule: workday(LA, "09:00", "17:00") });
    const slots = team("round_robin", [la], { bookingWindowDays: 1 }, t("2026-12-02T10:00", LA));
    // The last day used to end at 16:00 PST (midnight UTC).
    expect(onDate(slots, "2026-12-03", LA)).toEqual(times("09:00", "16:30", 30));
    expect(onDate(slots, "2026-12-04", LA)).toEqual([]);
  });

  it("evaluates each host's booking window in that host's zone", () => {
    const allDay = [{ start: "00:00", end: "24:00" }];
    const ny = host("ny", {
      timezone: NY,
      schedule: schedule(NY, { mon: allDay, tue: allDay, wed: allDay, thu: allDay, fri: allDay }),
    });
    const la = host("la", { timezone: LA, schedule: workday(LA, "09:00", "17:00") });
    const slots = team("round_robin", [ny, la], { bookingWindowDays: 1 }, t("2026-12-02T10:00", NY));
    const at = (iso: string) => slots.find((s) => s.start === t(iso, NY));
    expect(at("2026-12-03T19:00")?.freeHostIds).toEqual(["ny", "la"]);
    expect(at("2026-12-03T23:30")?.freeHostIds).toEqual(["ny"]);
    // After the New York host's last day, and outside the Los Angeles host's hours.
    expect(at("2026-12-04T00:00")).toBeUndefined();
  });

  it("lists each start once with every free host when hosts share working hours", () => {
    const busyAt = (iso: string): BusyBlock => ({ start: t(iso, NY), end: t(iso, NY) + HOUR, showAs: "busy", isAllDay: false });
    const a = host("a", { schedule: weekdays(NY), busy: [busyAt("2026-12-08T10:00")] });
    const b = host("b", { schedule: weekdays(NY), busy: [busyAt("2026-12-08T10:00"), busyAt("2026-12-08T12:00")] });
    const c = host("c", { schedule: weekdays(NY), busy: [busyAt("2026-12-08T10:00"), busyAt("2026-12-08T12:00")] });
    const slots = team("round_robin", [a, b, c]);
    expect(new Set(slots.map((s) => s.start)).size).toBe(slots.length);
    // Every host is busy at 10:00 and 10:30.
    expect(onDate(slots, "2026-12-08", NY)).toEqual(times("09:30", "18:00", 30).filter((x) => x !== "10:00" && x !== "10:30"));
    const at = (iso: string) => slots.find((s) => s.start === t(iso, NY))?.freeHostIds;
    expect(at("2026-12-08T12:00")).toEqual(["a"]);
    expect(at("2026-12-08T14:00")).toEqual(["a", "b", "c"]);
  });

  it("collective events offer only the overlap of the required hosts' schedules", () => {
    const ny = host("ny", { timezone: NY, schedule: weekdays(NY) });
    const la = host("la", { timezone: LA, schedule: workday(LA, "09:00", "17:00") });
    const slots = team("collective", [ny, la]);
    // 12:00 ET (09:00 PT) to 18:30 ET.
    expect(onDate(slots, "2026-12-08", NY)).toEqual(times("12:00", "18:00", 30));
  });
});
