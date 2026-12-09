import { describe, expect, it } from "vitest";
import { explainHostAvailability } from "@/server/scheduling";
import type { BusyBlock, Range } from "@/server/scheduling";
import { LA, NY, host, schedule, t, weekdays } from "./scheduling-fixtures";

/**
 * explainHostAvailability (spec 2.2): the reasons one host cannot take a booking, for the host
 * swap. It shares the slot engine's rules: busy blocks filtered by the host's unavailable set,
 * all-day blocks on the host's local days, time off, BTC holds, and the host's own schedule.
 */

const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A booking from `start` (local NY wall time) for `minutes`, with optional buffers. */
function booking(start: string, minutes = 30, buffers = { before: 0, after: 0 }, zone = NY): { slot: Range; blocked: Range } {
  const s = t(start, zone);
  const slot = { start: s, end: s + minutes * MIN };
  return { slot, blocked: { start: slot.start - buffers.before * MIN, end: slot.end + buffers.after * MIN } };
}

function busy(start: string, end: string, showAs = "busy", zone = NY): BusyBlock {
  return { start: t(start, zone), end: t(end, zone), showAs, isAllDay: false };
}

describe("explainHostAvailability", () => {
  it("answers free with no reasons when nothing overlaps", () => {
    const { slot, blocked } = booking("2026-10-06T10:00");
    const h = host("u1", { schedule: weekdays(), busy: [busy("2026-10-06T11:00", "2026-10-06T12:00")] });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true })).toEqual({ hardBlocks: [], conflicts: [] });
  });

  it("reports Outlook busy, tentative and working elsewhere with times and showAs", () => {
    const { slot, blocked } = booking("2026-10-06T10:00", 60);
    const h = host("u1", {
      unavailableShowAs: ["busy", "tentative", "oof", "workingElsewhere"],
      busy: [
        busy("2026-10-06T10:30", "2026-10-06T11:30", "tentative"),
        busy("2026-10-06T09:30", "2026-10-06T10:15", "busy"),
        busy("2026-10-06T10:45", "2026-10-06T10:50", "workingElsewhere"),
      ],
    });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true }).conflicts).toEqual([
      { code: "outlook_busy", start: iso(t("2026-10-06T09:30")), end: iso(t("2026-10-06T10:15")), showAs: "busy" },
      { code: "outlook_busy", start: iso(t("2026-10-06T10:30")), end: iso(t("2026-10-06T11:30")), showAs: "tentative" },
      { code: "outlook_busy", start: iso(t("2026-10-06T10:45")), end: iso(t("2026-10-06T10:50")), showAs: "workingElsewhere" },
    ]);
  });

  it("ignores Outlook statuses outside the host's unavailable set, as the slot engine does", () => {
    const { slot, blocked } = booking("2026-10-06T10:00");
    const h = host("u1", {
      unavailableShowAs: ["busy"],
      busy: [busy("2026-10-06T10:00", "2026-10-06T10:30", "tentative"), busy("2026-10-06T10:00", "2026-10-06T10:30", "free")],
    });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true }).conflicts).toEqual([]);
  });

  it("reports out of office separately from busy", () => {
    const { slot, blocked } = booking("2026-10-06T10:00");
    const h = host("u1", { busy: [busy("2026-10-06T08:00", "2026-10-06T17:00", "oof")] });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true }).conflicts).toEqual([
      { code: "out_of_office", start: iso(t("2026-10-06T08:00")), end: iso(t("2026-10-06T17:00")) },
    ]);
  });

  it("reports time off, whatever the unavailable set says", () => {
    const { slot, blocked } = booking("2026-10-06T10:00");
    const h = host("u1", { unavailableShowAs: [], timeOff: [{ start: t("2026-10-06T00:00"), end: t("2026-10-07T00:00") }] });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true }).conflicts).toEqual([
      { code: "time_off", start: iso(t("2026-10-06T00:00")), end: iso(t("2026-10-07T00:00")) },
    ]);
  });

  it("reports outside working hours against the host's own schedule only", () => {
    const h = host("u1", { schedule: weekdays() });
    const early = booking("2026-10-06T09:00");
    expect(explainHostAvailability(h, early.slot, early.blocked, { checkedLive: true }).conflicts).toEqual([{ code: "outside_working_hours" }]);
    const inside = booking("2026-10-06T09:30");
    expect(explainHostAvailability(h, inside.slot, inside.blocked, { checkedLive: true }).conflicts).toEqual([]);
    // Without a schedule of their own nothing is outside working hours.
    expect(explainHostAvailability(host("u2"), early.slot, early.blocked, { checkedLive: true }).conflicts).toEqual([]);
  });

  it("checks busy time over the buffers but working hours over the meeting itself", () => {
    const h = host("u1", { schedule: weekdays(), busy: [busy("2026-10-06T10:35", "2026-10-06T11:00")] });
    const withBuffer = booking("2026-10-06T09:30", 60, { before: 15, after: 10 });
    // 09:15 to 10:40 blocked: the busy block in the after-buffer counts, the before-buffer
    // outside working hours does not.
    expect(explainHostAvailability(h, withBuffer.slot, withBuffer.blocked, { checkedLive: true }).conflicts).toEqual([
      { code: "outlook_busy", start: iso(t("2026-10-06T10:35")), end: iso(t("2026-10-06T11:00")), showAs: "busy" },
    ]);
    const noBuffer = booking("2026-10-06T09:30", 60);
    expect(explainHostAvailability(h, noBuffer.slot, noBuffer.blocked, { checkedLive: true }).conflicts).toEqual([]);
  });

  it("follows the host's local wall clock on a DST day", () => {
    const sunday = schedule(NY, { sun: [{ start: "09:00", end: "17:00" }] });
    const h = host("u1", { schedule: sunday });
    for (const day of ["2026-03-08", "2026-11-01"]) {
      const at9 = booking(`${day}T09:00`);
      expect(explainHostAvailability(h, at9.slot, at9.blocked, { checkedLive: true }).conflicts, day).toEqual([]);
      const at830 = booking(`${day}T08:30`);
      expect(explainHostAvailability(h, at830.slot, at830.blocked, { checkedLive: true }).conflicts, day).toEqual([
        { code: "outside_working_hours" },
      ]);
      const at1630 = booking(`${day}T16:30`);
      expect(explainHostAvailability(h, at1630.slot, at1630.blocked, { checkedLive: true }).conflicts, day).toEqual([]);
    }
  });

  it("anchors an all-day out of office block to the host's local days", () => {
    // Rippling style: UTC midnight to UTC midnight, for a host in Los Angeles.
    const allDay: BusyBlock = { start: Date.parse("2026-12-10T00:00:00Z"), end: Date.parse("2026-12-11T00:00:00Z"), showAs: "oof", isAllDay: true };
    const h = host("u1", { timezone: LA, busy: [allDay] });
    const late = booking("2026-12-10T23:30", 30, { before: 0, after: 0 }, LA);
    expect(explainHostAvailability(h, late.slot, late.blocked, { checkedLive: true }).conflicts).toEqual([
      { code: "out_of_office", start: iso(t("2026-12-10T00:00", LA)), end: iso(t("2026-12-11T00:00", LA)) },
    ]);
    // The evening before in Los Angeles is already December 10 in UTC, but not a day off.
    const evening = booking("2026-12-09T17:00", 30, { before: 0, after: 0 }, LA);
    expect(explainHostAvailability(h, evening.slot, evening.blocked, { checkedLive: true }).conflicts).toEqual([]);
  });

  it("reports BTC double booking and a missing calendar as hard blocks", () => {
    const { slot, blocked } = booking("2026-10-06T10:00", 30, { before: 0, after: 15 });
    const held = host("u1", { booked: [{ start: t("2026-10-06T10:40"), end: t("2026-10-06T11:10") }] });
    expect(explainHostAvailability(held, slot, blocked, { checkedLive: true })).toEqual({ hardBlocks: ["host_double_booked"], conflicts: [] });
    const adjacent = host("u1", { booked: [{ start: t("2026-10-06T10:45"), end: t("2026-10-06T11:15") }] });
    expect(explainHostAvailability(adjacent, slot, blocked, { checkedLive: true }).hardBlocks).toEqual([]);
    expect(explainHostAvailability(host("u1", { eligible: false }), slot, blocked, { checkedLive: true }).hardBlocks).toEqual(["target_no_calendar"]);
  });

  it("adds outlook_not_verified when Outlook was not checked live, after the timed conflicts", () => {
    const { slot, blocked } = booking("2026-10-06T09:00");
    const h = host("u1", { schedule: weekdays(), busy: [busy("2026-10-06T09:00", "2026-10-06T09:30")] });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: false }).conflicts.map((c) => c.code)).toEqual([
      "outlook_busy",
      "outside_working_hours",
      "outlook_not_verified",
    ]);
  });

  it("lists a block once when the cache and the live check both report it", () => {
    const { slot, blocked } = booking("2026-10-06T10:00");
    const h = host("u1", { busy: [busy("2026-10-06T10:00", "2026-10-06T10:30"), busy("2026-10-06T10:00", "2026-10-06T10:30")] });
    expect(explainHostAvailability(h, slot, blocked, { checkedLive: true }).conflicts).toHaveLength(1);
  });
});
