import { describe, expect, it } from "vitest";
import { answerMatchedBy, leadLinkLines, leadLinkOutcome } from "@/server/salesforce/lead-link";

/**
 * Which Lead Create answers a request with a Lead Id accepts (spec 4.3): only an update of that
 * Lead matched by its Id, or one of the three skips. Anything else means the workflow did not
 * honour the Id (an older copy answering by email), so nothing is linked.
 */

const SENT = "00Q5e00000AbCdEEAV";
const OTHER = "00QHp00000AbCdEIAA";

describe("leadLinkOutcome", () => {
  it("links the Lead only for an update matched by the same Id", () => {
    expect(leadLinkOutcome(SENT, { status: "updated", leadId: SENT, matchedBy: "lead_id" })).toEqual({ kind: "linked", leadId: SENT });
    // The 15-character form, or another letter case of the checksum, is the same Lead.
    expect(leadLinkOutcome(SENT, { status: "updated", leadId: "00Q5e00000AbCdE", matchedBy: "lead_id" })).toEqual({ kind: "linked", leadId: SENT });
    expect(leadLinkOutcome(SENT, { status: "updated", leadId: "00Q5e00000AbCdEeav", matchedBy: "lead_id" })).toEqual({ kind: "linked", leadId: SENT });
  });

  it("accepts the three skips that mean nothing was written", () => {
    for (const reason of ["lead_id_not_found", "converted_lead", "lead_contact_mismatch"] as const) {
      expect(leadLinkOutcome(SENT, { status: "skipped", leadId: null, reason, matchedBy: null })).toEqual({ kind: "skipped", reason });
    }
  });

  it("leaves error answers to the usual error handling", () => {
    expect(leadLinkOutcome(SENT, { status: "error", leadId: null, matchedBy: null })).toEqual({ kind: "error" });
  });

  it("refuses every other answer as not honoured", () => {
    const answers = [
      { status: "updated", leadId: SENT, matchedBy: "email" },
      { status: "updated", leadId: SENT, matchedBy: null },
      { status: "updated", leadId: SENT },
      { status: "updated", leadId: OTHER, matchedBy: "lead_id" },
      { status: "updated", leadId: null, matchedBy: "lead_id" },
      { status: "updated", leadId: "not-an-id", matchedBy: "lead_id" },
      { status: "created", leadId: SENT, matchedBy: "created" },
      { status: "existing", leadId: SENT, matchedBy: "created" },
      { status: "duplicate", leadId: SENT, matchedBy: null },
      { status: "skipped", leadId: null, reason: "no_open_lead", matchedBy: null },
      { status: "skipped", leadId: null, reason: "reschedule_no_open_lead" },
      { status: "skipped", leadId: null, reason: null },
    ];
    for (const a of answers) {
      const out = leadLinkOutcome(SENT, a);
      expect(out.kind, JSON.stringify(a)).toBe("not_honoured");
      // The explanation names the answer, never an Id.
      if (out.kind === "not_honoured") expect(out.detail).not.toMatch(/00Q/);
    }
  });
});

describe("answerMatchedBy (requests without a Lead Id)", () => {
  it("keeps a matchedBy that fits the status", () => {
    expect(answerMatchedBy({ status: "updated", matchedBy: "email" })).toBe("email");
    expect(answerMatchedBy({ status: "created", matchedBy: "created" })).toBe("created");
    expect(answerMatchedBy({ status: "existing", matchedBy: "created" })).toBe("created");
  });

  it("ignores a missing or inconsistent one", () => {
    expect(answerMatchedBy({ status: "updated" })).toBeNull();
    expect(answerMatchedBy({ status: "updated", matchedBy: "lead_id" })).toBeNull();
    expect(answerMatchedBy({ status: "updated", matchedBy: "created" })).toBeNull();
    expect(answerMatchedBy({ status: "created", matchedBy: "email" })).toBeNull();
    expect(answerMatchedBy({ status: "duplicate", matchedBy: "created" })).toBeNull();
    expect(answerMatchedBy({ status: "skipped", matchedBy: "email" })).toBeNull();
  });
});

describe("leadLinkLines (Salesforce card)", () => {
  const text = (info: Parameters<typeof leadLinkLines>[0]) => leadLinkLines(info).map((l) => l.text);

  it("names the requested Lead, how the Lead was matched and the reason in plain words", () => {
    expect(text({ requestedLeadId: SENT, matchedBy: "lead_id", leadLink: null })).toEqual([`Requested Lead ${SENT}`, "Matched by the requested Lead Id"]);
    expect(text({ requestedLeadId: null, matchedBy: "email", leadLink: null })).toEqual(["Matched by the invitee's email"]);
    expect(text({ requestedLeadId: null, matchedBy: "created", leadLink: null })).toEqual(["A new Lead was created"]);
    expect(text({ requestedLeadId: SENT, matchedBy: null, leadLink: "lead_id_not_found" })).toEqual([`Requested Lead ${SENT}`, "No Lead has this Id"]);
    expect(text({ requestedLeadId: SENT, matchedBy: null, leadLink: "converted_lead" })).toEqual([`Requested Lead ${SENT}`, "The Lead with this Id is converted"]);
    expect(text({ requestedLeadId: SENT, matchedBy: null, leadLink: "lead_contact_mismatch" })).toEqual([
      `Requested Lead ${SENT}`,
      "The Lead Id does not match the invitee",
    ]);
    expect(text({ requestedLeadId: SENT, matchedBy: null, leadLink: "lead_id_not_honoured" })).toEqual([
      `Requested Lead ${SENT}`,
      "Lead Create did not use the Lead Id; nothing was linked",
    ]);
  });

  it("marks the reasons as warnings and shows nothing for an empty or unknown state", () => {
    expect(leadLinkLines({ requestedLeadId: SENT, matchedBy: null, leadLink: "lead_contact_mismatch" }).map((l) => l.tone)).toEqual(["muted", "warning"]);
    expect(leadLinkLines({ requestedLeadId: null, matchedBy: null, leadLink: null })).toEqual([]);
    expect(leadLinkLines({ requestedLeadId: null, matchedBy: "something", leadLink: "no_open_lead" })).toEqual([]);
  });
});
