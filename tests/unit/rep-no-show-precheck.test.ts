import { describe, expect, it } from "vitest";
import { firstLateAction, flagCategory, leadReadiness, precheckBooking, type CheckBookingState } from "@/server/no-shows/decide";
import { REP_NO_SHOW_LEAD_WAIT_MS } from "@/lib/no-show-rules";
import type { LeadChange } from "@/server/salesforce/lead-actions";

/**
 * Handler steps 2 to 9 of spec 6.3 (preconditions before n8n is asked), the flag categories and
 * the follow-up read's late action (spec 6.7).
 */

const HOUR = 3_600_000;
const start = new Date("2026-12-10T15:00:00Z");
const end = new Date("2026-12-10T15:30:00Z");
const created = new Date("2026-12-01T12:00:00Z");
const REP = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";

function state(over: Partial<CheckBookingState> = {}, booking: Partial<CheckBookingState["booking"]> = {}, primary: Partial<NonNullable<CheckBookingState["primary"]>> | null = {}): CheckBookingState {
  return {
    mode: "record",
    merchantNoShow: false,
    ...over,
    booking: { status: "confirmed", startAt: start, endAt: end, createdAt: created, cancelledAt: null, cancelledBy: null, flaggedReason: null, ...booking },
    primary: primary === null ? null : { userId: REP, active: true, assignedAt: null, assignment: null, hasOutlookEvent: true, ...primary },
  };
}

const outcome = (s: CheckBookingState) => {
  const r = precheckBooking(s);
  return r.kind === "rep" ? "evaluate" : `${r.outcome}${r.reason ? `:${r.reason}` : ""}`;
};

describe("precheckBooking", () => {
  it("lets a confirmed booking with a normally assigned primary through", () => {
    const r = precheckBooking(state());
    expect(r).toEqual({ kind: "rep", repUserId: REP, evidence: { assignment: null } });
  });

  it("step 2: mode off", () => {
    expect(outcome(state({ mode: "off" }))).toBe("not_evaluated:mode_off");
  });

  it("step 3: rescheduled, cancelled before and after the start", () => {
    expect(outcome(state({}, { status: "rescheduled" }))).toBe("not_evaluated:booking_not_live");
    expect(outcome(state({}, { status: "cancelled", cancelledAt: new Date(start.getTime() - 1000), cancelledBy: "invitee" }))).toBe("not_evaluated:booking_not_live");
    expect(outcome(state({}, { status: "cancelled", cancelledAt: null }))).toBe("not_evaluated:booking_not_live");
    const after = precheckBooking(state({}, { status: "cancelled", cancelledAt: start, cancelledBy: "host" }, { active: false }));
    expect(after).toMatchObject({
      kind: "final",
      outcome: "not_evaluated",
      reason: "cancelled_after_start",
      repUserId: REP,
      evidence: { cancelledByKind: "host", cancelledAt: start.toISOString() },
    });
  });

  it("step 4: flagged bookings with the flag category", () => {
    const r = precheckBooking(state({}, { status: "flagged", flaggedReason: "The event was moved in the host's Outlook calendar." }));
    expect(r).toMatchObject({ kind: "final", outcome: "not_evaluated", reason: "flagged", evidence: { flagCategory: "outlook_moved" }, repUserId: REP });
  });

  it("step 5: an active merchant no-show", () => {
    expect(precheckBooking(state({ merchantNoShow: true }))).toMatchObject({ kind: "final", outcome: "merchant_no_show", reason: null, repUserId: REP });
    // Live-state checks come first.
    expect(outcome(state({ merchantNoShow: true }, { status: "flagged", flaggedReason: "x" }))).toBe("not_evaluated:flagged");
  });

  it("step 6: no active primary host", () => {
    expect(outcome(state({}, {}, null))).toBe("not_evaluated:no_host");
    expect(outcome(state({}, {}, { active: false }))).toBe("not_evaluated:no_host");
  });

  it("step 7: forced swaps", () => {
    const r = precheckBooking(state({}, {}, { assignment: "swap_forced", assignedAt: new Date(start.getTime() - 5 * HOUR) }));
    expect(r).toMatchObject({ kind: "final", reason: "forced_assignment", repUserId: REP, evidence: { assignment: "swap_forced" } });
  });

  it("step 7: late assignments (created-at tolerance, 2-hour boundary, null assigned_at)", () => {
    const at = (ms: number) => outcome(state({}, {}, { assignedAt: new Date(ms), assignment: "swap" }));
    expect(at(start.getTime() - 2 * HOUR)).toBe("evaluate");
    expect(at(start.getTime() - 2 * HOUR + 1000)).toBe("not_evaluated:late_assignment");
    expect(outcome(state({}, {}, { assignedAt: null }))).toBe("evaluate");
    // A booking made less than 2 hours before the start: hosts assigned at creation are not late.
    const lateBooking = new Date(start.getTime() - HOUR);
    expect(outcome(state({}, { createdAt: lateBooking }, { assignedAt: new Date(lateBooking.getTime() + 30_000) }))).toBe("evaluate");
    expect(outcome(state({}, { createdAt: lateBooking }, { assignedAt: new Date(lateBooking.getTime() + 90_000) }))).toBe("not_evaluated:late_assignment");
    // Any reassignment counts, manual or automatic.
    expect(outcome(state({}, {}, { assignedAt: new Date(start.getTime() - 30 * 60_000), assignment: null }))).toBe("not_evaluated:late_assignment");
  });

  it("step 8: Outlook event never created", () => {
    expect(outcome(state({}, {}, { hasOutlookEvent: false }))).toBe("not_evaluated:outlook_event_missing");
    // Forced assignment is checked first.
    expect(outcome(state({}, {}, { hasOutlookEvent: false, assignment: "swap_forced" }))).toBe("not_evaluated:forced_assignment");
  });
});

describe("leadReadiness", () => {
  const LEAD_15 = "00QVy00000LeaAA";
  const due = new Date(end.getTime() + 30 * 60_000);
  const base = { sfLeadId: LEAD_15, sfLeadStatus: "created", leadJobOpen: false, now: due, dueAt: due };

  it("evaluates a Lead confirmed by Lead Create (18-character Id)", () => {
    expect(leadReadiness(base)).toEqual({ kind: "evaluate", leadId: "00QVy00000LeaAAMAZ" });
    expect(leadReadiness({ ...base, sfLeadStatus: "updated" })).toMatchObject({ kind: "evaluate" });
  });

  it("defers 15 minutes while a lead job is open, until 24 hours after the due time", () => {
    const open = { ...base, sfLeadId: null, sfLeadStatus: "pending", leadJobOpen: true };
    expect(leadReadiness(open)).toEqual({ kind: "defer", seconds: 900 });
    expect(leadReadiness({ ...open, now: new Date(due.getTime() + REP_NO_SHOW_LEAD_WAIT_MS - 1000) })).toEqual({ kind: "defer", seconds: 900 });
    expect(leadReadiness({ ...open, now: new Date(due.getTime() + REP_NO_SHOW_LEAD_WAIT_MS) })).toEqual({ kind: "final", reason: "lead_pending" });
  });

  it("answers no_lead or lead_pending otherwise", () => {
    expect(leadReadiness({ ...base, sfLeadId: null, sfLeadStatus: null })).toEqual({ kind: "final", reason: "no_lead" });
    expect(leadReadiness({ ...base, sfLeadStatus: "skipped" })).toEqual({ kind: "final", reason: "no_lead" });
    expect(leadReadiness({ ...base, sfLeadStatus: "duplicate" })).toEqual({ kind: "final", reason: "no_lead" });
    expect(leadReadiness({ ...base, sfLeadId: "003Vy00000ConAA", sfLeadStatus: "created" })).toEqual({ kind: "final", reason: "no_lead" });
    expect(leadReadiness({ ...base, sfLeadId: null, sfLeadStatus: "pending" })).toEqual({ kind: "final", reason: "lead_pending" });
    expect(leadReadiness({ ...base, sfLeadId: null, sfLeadStatus: "failed" })).toEqual({ kind: "final", reason: "no_lead" });
  });
});

describe("flagCategory", () => {
  it("maps the flag reasons the app writes", () => {
    expect(flagCategory("Reassignment needed: no eligible host (removed from queue)")).toBe("reassignment_needed");
    expect(flagCategory("The event was deleted from the host's Outlook calendar.")).toBe("outlook_deleted");
    expect(flagCategory("The event was moved in the host's Outlook calendar.")).toBe("outlook_moved");
    expect(flagCategory("Overlaps another Calendly booking")).toBe("other");
    expect(flagCategory(null)).toBe("other");
  });
});

describe("firstLateAction", () => {
  const due = new Date("2026-12-10T16:00:00Z");
  const c = (field: string, at: string, actor: "user" | "integration" = "user"): LeadChange => ({ field, at, actor, oldValue: null, newValue: null });

  it("is the first user change of Status, Status Detail or conversion after the due time", () => {
    const changes = [
      c("Status", "2026-12-10T15:59:00Z"),
      c("Owner", "2026-12-10T16:05:00Z"),
      c("csbs__Status_Detail__c", "2026-12-10T16:10:00Z", "integration"),
      c("csbs__Status_Detail__c", "2026-12-11T09:00:00Z"),
      c("Status", "2026-12-10T18:00:00Z"),
    ];
    expect(firstLateAction(changes, due)).toEqual({ at: "2026-12-10T18:00:00Z", field: "Status", actor: "user" });
    expect(firstLateAction([c("leadConverted", "2026-12-10T17:00:00Z")], due)).toEqual({ at: "2026-12-10T17:00:00Z", field: "leadConverted", actor: "user" });
  });

  it("is null without one", () => {
    expect(firstLateAction([c("Status", "2026-12-10T16:00:00Z"), c("Owner", "2026-12-10T17:00:00Z")], due)).toBeNull();
    expect(firstLateAction(null, due)).toBeNull();
  });
});
