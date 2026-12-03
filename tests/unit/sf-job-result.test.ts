import { describe, expect, it } from "vitest";
import { leadJobResultLines } from "@/server/salesforce/job-result";

/** leadJobResultLines: the lead job result as Admin > Salesforce jobs shows it. */

const LEAD = "00QHp00000AbCdEIAA";
const LEAD2 = "00QHp00000ZyXwVIAA";
const OPP = "006Hp00000AbCdEIAA";
const JOB = "7b6f2c3e-1d4a-4e5b-9c8d-0a1b2c3d4e5f";

describe("leadJobResultLines", () => {
  it("returns nothing for an empty or plain result", () => {
    expect(leadJobResultLines(null)).toEqual([]);
    expect(leadJobResultLines(undefined)).toEqual([]);
    expect(leadJobResultLines({ status: "created", leadId: LEAD, mode: "match_or_create" })).toEqual([]);
  });

  it("shows the skip reason, the converted Lead and the n8n problems", () => {
    expect(
      leadJobResultLines({
        status: "skipped",
        leadId: null,
        reason: "converted_lead",
        matchedConvertedId: LEAD2,
        problems: ["Lead Log (Skipped Converted) insert failed", "", 42],
      }),
    ).toEqual([`Skipped by n8n: converted_lead (converted Lead ${LEAD2})`, "Problem: Lead Log (Skipped Converted) insert failed"]);
    expect(leadJobResultLines({ skipped: "already_has_lead", leadId: LEAD })).toEqual(["Skipped: already_has_lead"]);
  });

  it("shows what the partner duplicate check found", () => {
    expect(
      leadJobResultLines({ partnerCheck: { kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 21, matchedBy: "email" } }),
    ).toEqual([`Duplicate check: Lead without a note within 3 days (${LEAD}, last note 21 days ago, matched by email)`]);
    expect(leadJobResultLines({ partnerCheck: { kind: "opp_recent", recordType: "opportunity", recordId: OPP, noteDays: 2, matchedBy: null } })).toEqual([
      `Duplicate check: Opportunity with a note within 7 days (${OPP}, last note 2 days ago)`,
    ]);
    expect(leadJobResultLines({ partnerCheck: { kind: "none", recordType: null, recordId: null, noteDays: null, matchedBy: null } })).toEqual([
      "Duplicate check: no Lead or Opportunity",
    ]);
    expect(leadJobResultLines({ partnerCheck: { kind: "lead_stale", noteDays: null } })).toEqual(["Duplicate check: Lead without a note within 3 days"]);
    expect(leadJobResultLines({ partnerCheck: "garbage" })).toEqual([]);
  });

  it("shows each partner email note: queued, already queued or not sent with the reason", () => {
    expect(
      leadJobResultLines({
        partnerEmails: [
          { family: "lead_created", template: "partner_lead_created", jobId: JOB },
          { family: "duplicate", template: "partner_duplicate_opp_stale", jobId: null },
        ],
      }),
    ).toEqual(["Meeting Booked email: queued (Meeting Booked)", "Duplicate notice: already queued (Opportunity Accepted)"]);
    expect(
      leadJobResultLines({
        partnerEmails: [
          { family: "lead_created", skipped: "no_new_lead" },
          { family: "duplicate", skipped: "reattributed" },
          { nothing: true },
        ],
      }),
    ).toEqual(["Meeting Booked email: not sent (no_new_lead)", "Duplicate notice: not sent (reattributed)"]);
  });

  it("shows the Lead a reschedule kept with its owner and ISO", () => {
    expect(leadJobResultLines({ status: "updated", leadId: LEAD, isReschedule: true, partnerProtectLeadId: LEAD })).toEqual([
      `Duplicate check: kept the owner and ISO of ${LEAD} (protected at the first booking)`,
    ]);
    expect(leadJobResultLines({ partnerProtectLeadId: "" })).toEqual([]);
  });

  it("lists the lines in a fixed order", () => {
    expect(
      leadJobResultLines({
        partnerEmails: [{ family: "duplicate", skipped: "not_attributed" }],
        partnerCheck: { kind: "lead_stale", recordId: LEAD, noteDays: 9, matchedBy: "phone" },
        problems: ["Partner duplicate check unavailable: x"],
        reason: "converted_lead",
      }),
    ).toEqual([
      "Skipped by n8n: converted_lead",
      "Problem: Partner duplicate check unavailable: x",
      `Duplicate check: Lead without a note within 3 days (${LEAD}, last note 9 days ago, matched by phone)`,
      "Duplicate notice: not sent (not_attributed)",
    ]);
  });
});
