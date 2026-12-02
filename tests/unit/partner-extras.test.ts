import { describe, expect, it } from "vitest";
import { decidePartnerEmails, type PartnerCheck, type PartnerLeadStatus } from "@/server/salesforce/partner-extras";

/** decidePartnerEmails: the decision table of docs/partner-extras.md (spec section 6.2). */

const LEAD = "00QHp00000AbCdEIAA";
const OTHER = "00QHp00000ZyXwVIAA";
const OPP = "006Hp00000AbCdEIAA";

const both = { partner_notify_lead_created: true, partner_duplicate_check: true };
const dupOnly = { partner_notify_lead_created: false, partner_duplicate_check: true };
const bookedOnly = { partner_notify_lead_created: true, partner_duplicate_check: false };

function decide(over: Partial<Parameters<typeof decidePartnerEmails>[0]> = {}) {
  return decidePartnerEmails({
    settings: dupOnly,
    status: "created",
    isReschedule: false,
    leadId: LEAD,
    partnerCheck: null,
    bookingStatus: "confirmed",
    ...over,
  });
}

const check = (kind: PartnerCheck["kind"], over: Partial<PartnerCheck> = {}): PartnerCheck => ({
  kind,
  recordType: kind.startsWith("lead") ? "lead" : kind.startsWith("opp") ? "opportunity" : null,
  recordId: kind.startsWith("lead") ? LEAD : kind.startsWith("opp") ? OPP : null,
  noteDays: 1,
  matchedBy: kind.startsWith("lead") ? "email" : null,
  ...over,
});

describe("decidePartnerEmails: duplicate notice table", () => {
  const SEND = {
    lead_recent: "partner_duplicate_lead_recent",
    lead_stale: "partner_duplicate_lead_stale",
    opp_recent: "partner_duplicate_opp_recent",
    opp_stale: "partner_duplicate_opp_stale",
  } as const;
  type Cell = string | { skip: string };
  // Rows: partnerCheck.kind. Columns: created / existing, updated, skipped, duplicate.
  const TABLE: Record<"missing" | PartnerCheck["kind"], [Cell, Cell, Cell, Cell]> = {
    missing: [{ skip: "no_partner_check" }, { skip: "no_partner_check" }, { skip: "no_partner_check" }, { skip: "no_partner_check" }],
    none: [{ skip: "no_match" }, { skip: "no_match" }, { skip: "no_match" }, { skip: "no_match" }],
    unavailable: [{ skip: "check_unavailable" }, { skip: "check_unavailable" }, { skip: "check_unavailable" }, { skip: "check_unavailable" }],
    // updated: the protected Lead (recordId = leadId) is covered below.
    lead_recent: [SEND.lead_recent, SEND.lead_recent, SEND.lead_recent, SEND.lead_recent],
    lead_stale: [SEND.lead_stale, SEND.lead_stale, { skip: "not_attributed" }, { skip: "not_attributed" }],
    opp_recent: [SEND.opp_recent, SEND.opp_recent, SEND.opp_recent, SEND.opp_recent],
    opp_stale: [SEND.opp_stale, { skip: "not_attributed" }, { skip: "not_attributed" }, { skip: "not_attributed" }],
  };
  const COLUMNS: PartnerLeadStatus[][] = [["created", "existing"], ["updated"], ["skipped"], ["duplicate"]];

  for (const [kind, cells] of Object.entries(TABLE)) {
    cells.forEach((cell, col) => {
      for (const status of COLUMNS[col]) {
        it(`${kind} / ${status}`, () => {
          const leadId = status === "skipped" ? null : status === "duplicate" ? null : LEAD;
          const plans = decide({ status, leadId, partnerCheck: kind === "missing" ? null : check(kind as PartnerCheck["kind"]) });
          expect(plans).toEqual([typeof cell === "string" ? { family: "duplicate", template: cell } : { family: "duplicate", skipped: cell.skip }]);
        });
      }
    });
  }

  it("sends Lead Not Accepted for an updated Lead only when it is the protected Lead the check matched", () => {
    expect(decide({ status: "updated", leadId: LEAD, partnerCheck: check("lead_recent", { recordId: LEAD }) })).toEqual([
      { family: "duplicate", template: "partner_duplicate_lead_recent" },
    ]);
    expect(decide({ status: "updated", leadId: LEAD, partnerCheck: check("lead_recent", { recordId: OTHER }) })).toEqual([
      { family: "duplicate", skipped: "reattributed" },
    ]);
    expect(decide({ status: "updated", leadId: LEAD, partnerCheck: check("lead_recent", { recordType: "opportunity", recordId: LEAD }) })).toEqual([
      { family: "duplicate", skipped: "reattributed" },
    ]);
  });
});

describe("decidePartnerEmails: Meeting Booked and general rules", () => {
  it("sends Meeting Booked for created and existing only", () => {
    for (const status of ["created", "existing"] as const) {
      expect(decide({ settings: bookedOnly, status })).toEqual([{ family: "lead_created", template: "partner_lead_created" }]);
    }
    for (const status of ["updated", "skipped", "duplicate"] as const) {
      expect(decide({ settings: bookedOnly, status })).toEqual([{ family: "lead_created", skipped: "no_new_lead" }]);
    }
  });

  it("treats existing (a replayed created) as created for both emails", () => {
    expect(decide({ settings: both, status: "existing", partnerCheck: check("opp_stale") })).toEqual(
      decide({ settings: both, status: "created", partnerCheck: check("opp_stale") }),
    );
  });

  it("returns one plan per enabled option, with distinct families", () => {
    const plans = decide({ settings: both, status: "created", partnerCheck: check("lead_stale") });
    expect(plans).toEqual([
      { family: "lead_created", template: "partner_lead_created" },
      { family: "duplicate", template: "partner_duplicate_lead_stale" },
    ]);
    expect(new Set(plans.map((p) => p.family)).size).toBe(2);
    expect(decide({ settings: { partner_notify_lead_created: false, partner_duplicate_check: false } })).toEqual([]);
  });

  it("skips every option for a cancelled booking", () => {
    expect(decide({ settings: both, bookingStatus: "cancelled", partnerCheck: check("lead_recent") })).toEqual([
      { family: "lead_created", skipped: "booking_cancelled" },
      { family: "duplicate", skipped: "booking_cancelled" },
    ]);
  });

  it("skips every option for a reschedule", () => {
    expect(decide({ settings: both, isReschedule: true, partnerCheck: check("opp_recent") })).toEqual([
      { family: "lead_created", skipped: "reschedule" },
      { family: "duplicate", skipped: "reschedule" },
    ]);
  });

  it("skips the duplicate notice without a partnerCheck", () => {
    expect(decide({ settings: both, partnerCheck: null })).toEqual([
      { family: "lead_created", template: "partner_lead_created" },
      { family: "duplicate", skipped: "no_partner_check" },
    ]);
  });
});
