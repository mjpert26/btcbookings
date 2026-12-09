import { describe, expect, it } from "vitest";
import { aggregateNoShowReport, reportBookingsHref, reportRange, type NoShowReportFact } from "@/lib/no-show-report";

const START = new Date("2026-11-20T15:00:00Z");
const CREATED = new Date("2026-11-10T15:00:00Z");

let n = 0;
function fact(over: Partial<NoShowReportFact> = {}): NoShowReportFact {
  return {
    bookingId: `b${++n}`,
    startAt: START,
    createdAt: CREATED,
    status: "confirmed",
    cancelledAt: null,
    repUserId: "u-ana",
    repName: "Ana Lopez",
    primaryAssignment: null,
    primaryAssignedAt: null,
    checkOutcome: null,
    checkReason: null,
    lateAction: false,
    merchantNoShow: false,
    rep: null,
    ...over,
  };
}

describe("aggregateNoShowReport", () => {
  it("counts every column for one rep", () => {
    const report = aggregateNoShowReport([
      fact({ checkOutcome: "held", checkReason: "status_changed" }),
      fact({ checkOutcome: "held", checkReason: "converted", lateAction: false }),
      fact({ checkOutcome: "rep_no_show", rep: { mode: "notify", active: true, disputeOpen: false }, lateAction: true }),
      fact({ checkOutcome: "rep_no_show", rep: { mode: "notify", active: true, disputeOpen: true } }),
      fact({ checkOutcome: "rep_no_show", rep: { mode: "record", active: true, disputeOpen: false } }),
      fact({ checkOutcome: "rep_no_show", rep: { mode: "notify", active: false, disputeOpen: false } }),
      fact({ checkOutcome: "merchant_no_show", merchantNoShow: true }),
      fact({ checkOutcome: "not_evaluated", checkReason: "no_lead" }),
      fact({ checkOutcome: "not_evaluated", checkReason: "no_lead" }),
      fact({ checkOutcome: "not_evaluated", checkReason: "forced_assignment", primaryAssignment: "swap_forced" }),
      fact({ checkOutcome: "error", checkReason: "attempts_exhausted" }),
      fact({ checkOutcome: "error", checkReason: null }),
      fact({ checkOutcome: "pending" }),
      fact({ status: "cancelled", cancelledAt: new Date(START.getTime() + 600_000), checkOutcome: "not_evaluated", checkReason: "cancelled_after_start" }),
      fact(),
    ]);
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toEqual({
      repUserId: "u-ana",
      repName: "Ana Lopez",
      meetingsEnded: 15,
      held: 2,
      evaluated: 6,
      repNoShows: 2,
      shadow: 1,
      openDisputes: 1,
      cleared: 1,
      merchantNoShows: 1,
      notEvaluated: [
        { reason: "attempts_exhausted", count: 2 },
        { reason: "no_lead", count: 2 },
        { reason: "cancelled_after_start", count: 1 },
        { reason: "forced_assignment", count: 1 },
      ],
      notEvaluatedTotal: 6,
      cancelledAfterStart: 1,
      forcedOrLate: 1,
      lateActions: 1,
      rate: 3 / 6,
    });
    expect(report.totals).toEqual({ ...report.rows[0], repUserId: null, repName: "All reps" });
  });

  it("gives no rate when nothing was evaluated", () => {
    const report = aggregateNoShowReport([fact({ checkOutcome: "not_evaluated", checkReason: "mode_off" }), fact()]);
    expect(report.rows[0]).toMatchObject({ meetingsEnded: 2, evaluated: 0, rate: null });
    expect(aggregateNoShowReport([]).totals).toMatchObject({ meetingsEnded: 0, evaluated: 0, rate: null, notEvaluated: [] });
  });

  it("counts late assignments with the rep no-show rule, and forced swaps", () => {
    const report = aggregateNoShowReport([
      // Assigned 30 minutes before the start, long after the booking was made: late.
      fact({ primaryAssignedAt: new Date(START.getTime() - 30 * 60_000), primaryAssignment: "swap" }),
      // Assigned 3 hours before the start: not late.
      fact({ primaryAssignedAt: new Date(START.getTime() - 3 * 3_600_000), primaryAssignment: "swap" }),
      // A booking made 20 minutes before the start, with its host assigned at creation: not late.
      fact({ createdAt: new Date(START.getTime() - 20 * 60_000), primaryAssignedAt: new Date(START.getTime() - 20 * 60_000 + 5_000) }),
      // An automatic reassignment 1 hour before the start (no assignment kind): late.
      fact({ primaryAssignedAt: new Date(START.getTime() - 3_600_000) }),
      // A forced swap made in time is still counted.
      fact({ primaryAssignedAt: new Date(START.getTime() - 5 * 3_600_000), primaryAssignment: "swap_forced" }),
      // Rows from before the swap migration (no assigned_at) are never late.
      fact({ primaryAssignedAt: null }),
    ]);
    expect(report.rows[0].forcedOrLate).toBe(3);
  });

  it("counts a cancellation at the start as after the start, and one before it as not", () => {
    const report = aggregateNoShowReport([
      fact({ status: "cancelled", cancelledAt: START }),
      fact({ status: "cancelled", cancelledAt: new Date(START.getTime() - 1_000) }),
    ]);
    expect(report.rows[0].cancelledAfterStart).toBe(1);
  });

  it("gives each rep a row, sorted by name, with bookings without a rep last, and totals for all", () => {
    const report = aggregateNoShowReport([
      fact({ repUserId: "u-zoe", repName: "Zoe Young", checkOutcome: "held" }),
      fact({ repUserId: null, repName: null }),
      fact({ repUserId: "u-ana", repName: "Ana Lopez", checkOutcome: "rep_no_show", rep: { mode: "notify", active: true, disputeOpen: false } }),
      fact({ repUserId: "u-bob", repName: "bob smith", merchantNoShow: true }),
      fact({ repUserId: "u-ana", repName: "Ana Lopez", checkOutcome: "held" }),
    ]);
    expect(report.rows.map((r) => [r.repUserId, r.repName, r.meetingsEnded])).toEqual([
      ["u-ana", "Ana Lopez", 2],
      ["u-bob", "bob smith", 1],
      ["u-zoe", "Zoe Young", 1],
      [null, "No host", 1],
    ]);
    expect(report.rows[0].rate).toBe(0.5);
    expect(report.totals).toMatchObject({ meetingsEnded: 5, evaluated: 3, repNoShows: 1, merchantNoShows: 1, rate: 1 / 3 });
  });
});

describe("reportRange", () => {
  const NOW = new Date("2026-12-08T15:00:00Z");

  it("defaults to the last 30 days in the viewer's zone, today included", () => {
    expect(reportRange({}, "America/New_York", NOW)).toEqual({
      from: "2026-11-08",
      to: "2026-12-08",
      fromAt: new Date("2026-11-08T05:00:00Z"),
      toAt: new Date("2026-12-09T05:00:00Z"),
    });
    expect(reportRange({}, "Asia/Tokyo", new Date("2026-12-08T16:00:00Z"))).toMatchObject({ from: "2026-11-09", to: "2026-12-09" });
  });

  it("converts the days with the zone's offset on each side of a DST change", () => {
    // 2026-11-01: New York falls back; the day is 25 hours long.
    const fall = reportRange({ from: "2026-11-01", to: "2026-11-01" }, "America/New_York", NOW);
    expect(fall.fromAt.toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(fall.toAt.toISOString()).toBe("2026-11-02T05:00:00.000Z");
    // 2027-03-14: New York springs forward; the day is 23 hours long.
    const spring = reportRange({ from: "2027-03-14", to: "2027-03-14" }, "America/New_York", NOW);
    expect(spring.fromAt.toISOString()).toBe("2027-03-14T05:00:00.000Z");
    expect(spring.toAt.toISOString()).toBe("2027-03-15T04:00:00.000Z");
    // A UTC viewer's same day is a different instant range.
    expect(reportRange({ from: "2026-11-01", to: "2026-11-01" }, "UTC", NOW).fromAt.toISOString()).toBe("2026-11-01T00:00:00.000Z");
  });

  it("swaps a reversed range, ignores invalid dates and caps the range at 366 days", () => {
    expect(reportRange({ from: "2026-12-01", to: "2026-11-01" }, "UTC", NOW)).toMatchObject({ from: "2026-11-01", to: "2026-12-01" });
    expect(reportRange({ from: "2026-02-30", to: "nope" }, "UTC", NOW)).toMatchObject({ from: "2026-11-08", to: "2026-12-08" });
    expect(reportRange({ to: "2026-10-31" }, "UTC", NOW)).toMatchObject({ from: "2026-10-01", to: "2026-10-31" });
    expect(reportRange({ from: "2020-01-01", to: "2026-12-08" }, "UTC", NOW)).toMatchObject({ from: "2025-12-07", to: "2026-12-08" });
  });
});

describe("reportBookingsHref", () => {
  it("links to the past bookings of the range, with the rep, team and no-show filter when given", () => {
    expect(reportBookingsHref({ from: "2026-11-01", to: "2026-11-30" })).toBe("/bookings?tab=past&from=2026-11-01&to=2026-11-30");
    expect(reportBookingsHref({ from: "2026-11-01", to: "2026-11-30", host: "u1", team: "t1", noShow: "rep_disputed" })).toBe(
      "/bookings?tab=past&from=2026-11-01&to=2026-11-30&host=u1&team=t1&noShow=rep_disputed",
    );
    expect(reportBookingsHref({ from: "2026-11-01", to: "2026-11-30", host: "u1", noShow: "rep", repMode: "record" })).toBe(
      "/bookings?tab=past&from=2026-11-01&to=2026-11-30&host=u1&noShow=rep&repMode=record",
    );
  });
});
