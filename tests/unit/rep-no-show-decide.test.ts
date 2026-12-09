import { describe, expect, it } from "vitest";
import { decideRepNoShow, MEETING_TIME_TOLERANCE_MS } from "@/server/no-shows/decide";
import { leadStatusResponseSchema, type LeadStatusResponse } from "@/server/salesforce/lead-actions";

/**
 * decideRepNoShow (spec 6.3 rule table): every row in order, the window [start, due], actors,
 * the owner at the start, the Status-only variant and the evidence (never Salesforce Ids).
 */

const REP = "005Vy00000RepAAAAA";
const REP_15 = REP.slice(0, 15);
const OTHER = "005Vy00000OthAAAAA";
const QUEUE = "00GVy00000QueAAAAA";
const LEAD = "00QVy00000LeaAAAAA";

const start = new Date("2026-12-10T15:00:00Z");
const end = new Date("2026-12-10T15:30:00Z");
const due = new Date(end.getTime() + 30 * 60_000);
const iso = (d: Date | number) => new Date(d).toISOString().replace(".000Z", "Z");
const min = (m: number) => new Date(start.getTime() + m * 60_000);

type Raw = Record<string, unknown>;

function rawAnswer(over: Raw = {}, lead: Raw = {}): Raw {
  return {
    status: "ok",
    action: "lead_status",
    leadId: LEAD,
    lead: {
      isDeleted: false,
      merged: false,
      isConverted: false,
      status: "Working - Contacted",
      statusDetail: "Meeting Booked",
      meetingBookedTime: "2026-12-10T15:00:00.000+0000",
      noShowStampedAt: null,
      lastStatusChangeAt: "2026-12-09T18:02:11.000+0000",
      lastStatusDetailChangeAt: "2026-12-09T18:02:11.000+0000",
      ...lead,
    },
    rep: { resolved: true, userIds: [REP] },
    owner: { atStart: REP, now: REP },
    otherRecords: { openLeads: 0, contacts: 0 },
    changes: [],
    truncated: false,
    retryable: false,
    problems: [],
    ...over,
  };
}

const answer = (over: Raw = {}, lead: Raw = {}): LeadStatusResponse => leadStatusResponseSchema.parse(rawAnswer(over, lead));

const change = (field: string, at: Date, actor: "user" | "integration" = "user", oldValue: string | null = "Meeting Booked", newValue: string | null = "Call Back") => ({
  field,
  at: iso(at),
  actor,
  oldValue,
  newValue,
});

const decide = (response: LeadStatusResponse, extra: Partial<Parameters<typeof decideRepNoShow>[0]> = {}) =>
  decideRepNoShow({ start, due, rep: { sfUserId: null }, response, ...extra });

const verdict = (response: LeadStatusResponse, extra: Partial<Parameters<typeof decideRepNoShow>[0]> = {}) => {
  const d = decide(response, extra);
  return `${d.outcome}${d.reason ? `:${d.reason}` : ""}`;
};

describe("decideRepNoShow rule table", () => {
  it("row 14: a Lead that still says Meeting Booked with no activity is a rep no-show", () => {
    expect(verdict(answer())).toBe("rep_no_show");
  });

  it("row 1: deleted or merged Leads are not evaluated", () => {
    expect(verdict(leadStatusResponseSchema.parse({ status: "not_found", action: "lead_status", truncated: false }))).toBe("not_evaluated:lead_not_found");
    expect(verdict(answer({}, { isDeleted: true }))).toBe("not_evaluated:lead_not_found");
    expect(verdict(answer({}, { isDeleted: true, merged: true }))).toBe("not_evaluated:lead_merged");
    expect(verdict(answer({}, { merged: true }))).toBe("not_evaluated:lead_merged");
  });

  it("row 2: truncated or malformed history is never a rep no-show", () => {
    expect(verdict(answer({ truncated: true }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ changes: null }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ changes: [{ field: "Status" }] }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ otherRecords: "many" }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ lead: null }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({}, { meetingBookedTime: "yesterday" }))).toBe("not_evaluated:history_unavailable");
    const { truncated: _t, ...noFlag } = rawAnswer();
    void _t;
    expect(verdict(leadStatusResponseSchema.parse(noFlag))).toBe("not_evaluated:history_unavailable");
  });

  it("row 3: a rep without a Salesforce user is not evaluated", () => {
    expect(verdict(answer({ rep: { resolved: false, userIds: [] } }))).toBe("not_evaluated:rep_not_in_salesforce");
    expect(verdict(answer({ rep: { resolved: true, userIds: [] } }))).toBe("not_evaluated:rep_not_in_salesforce");
    expect(verdict(answer({ rep: null }))).toBe("not_evaluated:rep_not_in_salesforce");
  });

  it("row 4: the rep must have owned the Lead at the start", () => {
    expect(verdict(answer({ owner: { atStart: OTHER, now: REP } }))).toBe("not_evaluated:lead_owned_by_other");
    expect(verdict(answer({ owner: { atStart: QUEUE, now: REP } }))).toBe("not_evaluated:lead_owned_by_other");
    expect(verdict(answer({ owner: { atStart: null, now: REP } }))).toBe("not_evaluated:lead_owned_by_other");
    // 15- and 18-character forms of the same user match.
    expect(verdict(answer({ owner: { atStart: REP_15, now: REP_15 } }))).toBe("rep_no_show");
    expect(verdict(answer({ rep: { resolved: true, userIds: [REP_15] } }))).toBe("rep_no_show");
  });

  it("row 4: the owner at the start is rewound through Owner rows", () => {
    // The Lead moved from the rep to someone else after the start: the rep owned it at the start.
    const moved = [change("Owner", min(40), "user", REP_15, OTHER)];
    expect(verdict(answer({ changes: moved, owner: { atStart: REP, now: OTHER } }))).toBe("rep_no_show");
    expect(verdict(answer({ changes: moved, owner: { atStart: null, now: OTHER } }))).toBe("rep_no_show");
    // The Lead reached the rep only after the start: someone else owned it then.
    const toRep = [change("Owner", min(5), "integration", OTHER, REP)];
    expect(verdict(answer({ changes: toRep, owner: { atStart: OTHER, now: REP } }))).toBe("not_evaluated:lead_owned_by_other");
    // Owner rows that disagree with n8n's owner at the start are inconsistent history.
    expect(verdict(answer({ changes: toRep, owner: { atStart: REP, now: REP } }))).toBe("not_evaluated:history_unavailable");
    // The owner change itself is not activity.
    const swapBefore = [change("Owner", min(-180), "integration", OTHER, REP)];
    expect(verdict(answer({ changes: swapBefore, owner: { atStart: REP, now: REP } }))).toBe("rep_no_show");
  });

  it("row 5: a Lead booked for another meeting time is not evaluated (2-minute tolerance)", () => {
    const at = (ms: number) => iso(start.getTime() + ms);
    expect(verdict(answer({}, { meetingBookedTime: at(MEETING_TIME_TOLERANCE_MS) }))).toBe("rep_no_show");
    expect(verdict(answer({}, { meetingBookedTime: at(-MEETING_TIME_TOLERANCE_MS) }))).toBe("rep_no_show");
    expect(verdict(answer({}, { meetingBookedTime: at(MEETING_TIME_TOLERANCE_MS + 1000) }))).toBe("not_evaluated:lead_meeting_time_differs");
    expect(verdict(answer({}, { meetingBookedTime: "2026-12-11T15:00:00.000+0000" }))).toBe("not_evaluated:lead_meeting_time_differs");
    expect(verdict(answer({}, { meetingBookedTime: null }))).toBe("rep_no_show");
  });

  it("rows 6 and 7: conversion is never a rep no-show", () => {
    const converted = [change("leadConverted", min(45), "integration", "false", "true")];
    expect(verdict(answer({ changes: converted }, { isConverted: true }))).toBe("held:converted");
    expect(verdict(answer({ changes: [change("leadConverted", min(10), "user", "false", "true")] }, { isConverted: true }))).toBe("held:converted");
    // Converted after the window, or before the start (no history row in the window).
    expect(verdict(answer({ changes: [change("leadConverted", min(61), "user", "false", "true")] }, { isConverted: true }))).toBe(
      "not_evaluated:converted_outside_window",
    );
    expect(verdict(answer({}, { isConverted: true }))).toBe("not_evaluated:converted_outside_window");
  });

  it("row 8: a Status change by a user in the window holds", () => {
    expect(verdict(answer({ changes: [change("Status", min(20), "user", "Working - Contacted", "Working - Qualified")] }))).toBe("held:status_changed");
    // Integration actors are ignored.
    expect(verdict(answer({ changes: [change("Status", min(20), "integration", "New", "Working - Contacted")] }, { lastStatusChangeAt: iso(min(20)) }))).toBe(
      "rep_no_show",
    );
  });

  it("row 9: a Status Detail change by a user in the window holds", () => {
    expect(verdict(answer({ changes: [change("csbs__Status_Detail__c", min(41), "user", "Meeting Booked", "Call Back")] }, { statusDetail: "Call Back" }))).toBe(
      "held:status_detail_changed",
    );
    expect(
      verdict(answer({ changes: [change("csbs__Status_Detail__c", min(41), "integration", "Meeting Booked", "Meeting Booked")] }, { lastStatusDetailChangeAt: iso(min(41)) })),
    ).toBe("rep_no_show");
  });

  it("row 10: a Meeting No Show stamp in the window holds", () => {
    expect(verdict(answer({}, { noShowStampedAt: iso(min(25)) }))).toBe("held:no_show_stamped");
    expect(verdict(answer({}, { noShowStampedAt: iso(min(-60)) }))).toBe("rep_no_show");
    expect(verdict(answer({}, { noShowStampedAt: iso(min(61)) }))).toBe("rep_no_show");
  });

  it("row 11: a last-change time in the window without a history row is history_unavailable", () => {
    expect(verdict(answer({}, { lastStatusChangeAt: iso(min(20)) }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({}, { lastStatusDetailChangeAt: iso(min(20)) }))).toBe("not_evaluated:history_unavailable");
    // A row of any actor for that field explains the time.
    const integration = [change("csbs__Status_Detail__c", min(20), "integration", "Meeting Booked", "Meeting Booked")];
    expect(verdict(answer({ changes: integration }, { lastStatusDetailChangeAt: iso(min(20)) }))).toBe("rep_no_show");
    // A row for the other field does not.
    const statusOnly = [change("Status", min(20), "integration", "New", "Working - Contacted")];
    expect(verdict(answer({ changes: statusOnly }, { lastStatusDetailChangeAt: iso(min(20)) }))).toBe("not_evaluated:history_unavailable");
    // Times outside the window do not count.
    expect(verdict(answer({}, { lastStatusChangeAt: iso(min(61)), lastStatusDetailChangeAt: iso(min(-1)) }))).toBe("rep_no_show");
  });

  it("row 12: a Lead that no longer says Meeting Booked is not evaluated (unknown picklist values pass through)", () => {
    expect(verdict(answer({}, { statusDetail: "Call Back" }))).toBe("not_evaluated:changed_before_start");
    expect(verdict(answer({}, { statusDetail: "Some New Value" }))).toBe("not_evaluated:changed_before_start");
    expect(verdict(answer({}, { statusDetail: null }))).toBe("not_evaluated:changed_before_start");
    expect(verdict(answer({}, { status: "Brand New Status" }))).toBe("rep_no_show");
  });

  it("row 13: other open Leads or Contacts with the same email stop the check", () => {
    expect(verdict(answer({ otherRecords: { openLeads: 1, contacts: 0 } }))).toBe("not_evaluated:multiple_records");
    expect(verdict(answer({ otherRecords: { openLeads: 0, contacts: 2 } }))).toBe("not_evaluated:multiple_records");
  });

  it("takes the first matching row", () => {
    const everything = answer(
      {
        truncated: true,
        rep: { resolved: false, userIds: [] },
        owner: { atStart: OTHER, now: OTHER },
        otherRecords: { openLeads: 3, contacts: 3 },
        changes: [change("Status", min(10))],
      },
      { isDeleted: true, isConverted: true, statusDetail: "Call Back" },
    );
    expect(verdict(everything)).toBe("not_evaluated:lead_not_found");
    expect(verdict(answer({ truncated: true, rep: { resolved: false, userIds: [] } }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ rep: { resolved: false, userIds: [] }, owner: { atStart: OTHER, now: OTHER } }))).toBe("not_evaluated:rep_not_in_salesforce");
    expect(verdict(answer({ owner: { atStart: OTHER, now: OTHER } }, { meetingBookedTime: "2026-12-11T15:00:00Z" }))).toBe("not_evaluated:lead_owned_by_other");
    expect(verdict(answer({ changes: [change("leadConverted", min(10), "user", "false", "true")] }, { isConverted: true, meetingBookedTime: "2026-12-11T15:00:00Z" }))).toBe(
      "not_evaluated:lead_meeting_time_differs",
    );
    expect(verdict(answer({ changes: [change("leadConverted", min(10), "user", "false", "true"), change("Status", min(5))] }, { isConverted: true }))).toBe("held:converted");
    expect(verdict(answer({ changes: [change("Status", min(5))] }, { isConverted: true }))).toBe("not_evaluated:converted_outside_window");
    expect(verdict(answer({ changes: [change("Status", min(30)), change("csbs__Status_Detail__c", min(5))] }))).toBe("held:status_changed");
    expect(verdict(answer({ changes: [change("csbs__Status_Detail__c", min(5))] }, { noShowStampedAt: iso(min(5)) }))).toBe("held:status_detail_changed");
    expect(verdict(answer({}, { noShowStampedAt: iso(min(5)), lastStatusChangeAt: iso(min(5)) }))).toBe("held:no_show_stamped");
    expect(verdict(answer({}, { lastStatusChangeAt: iso(min(5)), statusDetail: "Call Back" }))).toBe("not_evaluated:history_unavailable");
    expect(verdict(answer({ otherRecords: { openLeads: 1, contacts: 0 } }, { statusDetail: "Call Back" }))).toBe("not_evaluated:changed_before_start");
  });
});

describe("decideRepNoShow window", () => {
  it("counts changes from the start to the due time, both inclusive", () => {
    const at = (d: Date) => answer({ changes: [change("csbs__Status_Detail__c", d)] });
    expect(verdict(at(start))).toBe("held:status_detail_changed");
    expect(verdict(at(due))).toBe("held:status_detail_changed");
    expect(verdict(at(new Date(due.getTime() + 1000)))).toBe("rep_no_show");
    expect(verdict(at(new Date(start.getTime() - 1000)))).toBe("rep_no_show");
  });

  it("uses the start floored to the second, as n8n's since does", () => {
    const late = new Date(start.getTime() + 400);
    const d = decideRepNoShow({ start: late, due, rep: { sfUserId: null }, response: answer({ changes: [change("Status", start)] }) });
    expect(d.outcome).toBe("held");
  });

  it("gives the same answer to a late check (changes after the due time are ignored)", () => {
    const onTime = answer();
    const late = answer({ changes: [change("Status", new Date(due.getTime() + 3 * 3600_000)), change("csbs__Status_Detail__c", new Date(due.getTime() + 60_000))] });
    expect(decide(late).outcome).toBe(decide(onTime).outcome);
  });

  it("uses absolute times across the 2026-11-01 and 2027-03-14 transitions", () => {
    // 01:30 EDT on 2026-11-01 to 01:00 EST (the hour repeats).
    const fallStart = new Date("2026-11-01T05:30:00Z");
    const fallDue = new Date("2026-11-01T06:30:00Z");
    const fall = (at: string) =>
      decideRepNoShow({
        start: fallStart,
        due: fallDue,
        rep: { sfUserId: null },
        response: answer({ changes: [{ field: "Status", at, actor: "user", oldValue: "a", newValue: "b" }] }, { meetingBookedTime: "2026-11-01T01:30:00.000-0400" }),
      }).outcome;
    expect(fall("2026-11-01T01:20:00.000-0500")).toBe("held"); // 06:20Z
    expect(fall("2026-11-01T01:40:00.000-0500")).toBe("rep_no_show"); // 06:40Z
    // 01:30 EST on 2027-03-14 to 03:00 EDT (the hour is skipped).
    const springStart = new Date("2027-03-14T06:30:00Z");
    const springDue = new Date("2027-03-14T07:30:00Z");
    const spring = decideRepNoShow({
      start: springStart,
      due: springDue,
      rep: { sfUserId: null },
      response: answer(
        { changes: [{ field: "csbs__Status_Detail__c", at: "2027-03-14T03:25:00.000-0400", actor: "user", oldValue: "Meeting Booked", newValue: "Call Back" }] },
        { meetingBookedTime: "2027-03-14T01:30:00.000-0500" },
      ),
    });
    expect(spring.outcome).toBe("held");
  });
});

describe("decideRepNoShow Status-only variant", () => {
  const statusOnly = { activityFields: ["Status"] as const };

  it("ignores Status Detail changes and the no-show stamp (rows 9 and 10 removed)", () => {
    const detail = answer({ changes: [change("csbs__Status_Detail__c", min(41), "user", "Meeting Booked", "Meeting No Show")] }, { statusDetail: "Meeting No Show" });
    expect(verdict(detail)).toBe("held:status_detail_changed");
    // Without the Status Detail rule, the Lead no longer says Meeting Booked: never charged.
    expect(verdict(detail, statusOnly)).toBe("not_evaluated:changed_before_start");
    expect(verdict(answer({}, { noShowStampedAt: iso(min(25)) }), statusOnly)).toBe("rep_no_show");
    expect(verdict(answer({ changes: [change("Status", min(20))] }), statusOnly)).toBe("held:status_changed");
  });
});

describe("decideRepNoShow evidence", () => {
  it("keeps picklist values, times, actors and counts", () => {
    const d = decide(
      answer({ changes: [change("Status", min(-1)), change("csbs__Status_Detail__c", min(50), "integration", "Meeting Booked", "Meeting Booked")] }),
      { rep: { sfUserId: REP } },
    );
    expect(d.evidence).toMatchObject({
      status: "Working - Contacted",
      statusDetail: "Meeting Booked",
      isConverted: false,
      ownerAtStartMatches: true,
      repResolved: true,
      repOverride: true,
      meetingBookedTime: "2026-12-10T15:00:00Z",
      otherRecords: { openLeads: 0, contacts: 0 },
      truncated: false,
      changes: [{ field: "csbs__Status_Detail__c", at: "2026-12-10T15:50:00Z", actor: "integration", oldValue: "Meeting Booked", newValue: "Meeting Booked" }],
    });
  });

  it("names the deciding change", () => {
    const d = decide(answer({ changes: [change("csbs__Status_Detail__c", min(41), "user", "Meeting Booked", "Call Back")] }, { statusDetail: "Call Back" }));
    expect(d.evidence.decidingChange).toEqual({ field: "csbs__Status_Detail__c", at: "2026-12-10T15:41:00Z", actor: "user" });
  });

  it("never holds Salesforce Ids", () => {
    const d = decide(
      answer({ changes: [change("Owner", min(40), "user", REP, OTHER), change("Status", min(50), "integration", OTHER, LEAD)], owner: { atStart: REP, now: OTHER } }),
      { rep: { sfUserId: REP } },
    );
    expect(d.outcome).toBe("rep_no_show");
    const json = JSON.stringify(d.evidence);
    expect(json).not.toMatch(/00[5QGT][A-Za-z0-9]{12}/);
    expect(d.evidence.changes).toContainEqual({ field: "Owner", at: "2026-12-10T15:40:00Z", actor: "user", oldValue: null, newValue: null });
  });
});
