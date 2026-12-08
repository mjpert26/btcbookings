import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FIELDS,
  BTC_MEETING_STATUS_DETAIL,
  isLateAssignment,
  LATE_ASSIGNMENT_THRESHOLD_MS,
  REP_NO_SHOW_DUE_AFTER_END_MS,
  swapExemptFromRepNoShowCheck,
} from "@/lib/no-show-rules";

const MIN = 60_000;
const start = new Date("2026-12-10T15:00:00Z");
const created = new Date("2026-12-08T12:00:00Z");

describe("isLateAssignment", () => {
  it("treats null assigned_at (rows from before the migration) as assigned at creation", () => {
    expect(isLateAssignment({ assignedAt: null, bookingCreatedAt: created, startAt: start })).toBe(false);
  });

  it("allows up to one minute after creation", () => {
    const lateBooking = new Date(start.getTime() - 30 * MIN);
    expect(isLateAssignment({ assignedAt: new Date(lateBooking.getTime() + MIN), bookingCreatedAt: lateBooking, startAt: start })).toBe(false);
    expect(isLateAssignment({ assignedAt: new Date(lateBooking.getTime() + MIN + 1), bookingCreatedAt: lateBooking, startAt: start })).toBe(true);
  });

  it("uses the 2-hour boundary before the start", () => {
    const boundary = new Date(start.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS);
    expect(isLateAssignment({ assignedAt: boundary, bookingCreatedAt: created, startAt: start })).toBe(false);
    expect(isLateAssignment({ assignedAt: new Date(boundary.getTime() + 1), bookingCreatedAt: created, startAt: start })).toBe(true);
  });
});

describe("swapExemptFromRepNoShowCheck", () => {
  it("exempts forced swaps and swaps less than 2 hours before the start", () => {
    const early = new Date(start.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS - MIN);
    expect(swapExemptFromRepNoShowCheck({ forced: false, now: early, startAt: start })).toBe(false);
    expect(swapExemptFromRepNoShowCheck({ forced: true, now: early, startAt: start })).toBe(true);
    expect(swapExemptFromRepNoShowCheck({ forced: false, now: new Date(start.getTime() - 90 * MIN), startAt: start })).toBe(true);
  });
});

describe("rule constants", () => {
  it("match the spec", () => {
    expect(REP_NO_SHOW_DUE_AFTER_END_MS).toBe(30 * MIN);
    expect(BTC_MEETING_STATUS_DETAIL).toBe("Meeting Booked");
    expect([...ACTIVITY_FIELDS]).toEqual(["Status", "csbs__Status_Detail__c"]);
  });
});
