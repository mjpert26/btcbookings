import { describe, expect, it } from "vitest";
import { chainProtectedLeadId, type ChainEntry } from "@/server/salesforce/jobs";

/**
 * A reschedule job keeps the recent Lead protection (D9, docs/partner-extras.md) that the
 * first booking's partner duplicate check gave its Lead. chainProtectedLeadId reads it from
 * the lead job results of the earlier bookings.
 */

const LEAD = "00QHp00000AbCdEIAA";
const LEAD2 = "00QHp00000ZyXwVIAA";
const recent = (recordId = LEAD) => ({ kind: "lead_recent", recordType: "lead", recordId, noteDays: 1, matchedBy: "email" });

function entry(over: Partial<ChainEntry> = {}): ChainEntry {
  return {
    booking_id: "11111111-1111-4111-8111-111111111111",
    depth: 1,
    sf_lead_id: LEAD,
    sf_lead_status: "updated",
    job_id: "22222222-2222-4222-8222-222222222222",
    job_status: "succeeded",
    job_payload: {},
    job_result: { status: "updated", leadId: LEAD, partnerCheck: recent() },
    ...over,
  };
}

describe("chainProtectedLeadId", () => {
  it("returns the Lead the first booking updated and the check found recent", () => {
    expect(chainProtectedLeadId([entry()])).toBe(LEAD);
  });

  it("looks past earlier reschedule jobs and bookings without a lead job", () => {
    const re = entry({ depth: 1, job_payload: { isReschedule: true }, job_result: { status: "updated", leadId: LEAD, isReschedule: true } });
    const noJob = entry({ depth: 2, job_id: null, job_status: null, job_payload: null, job_result: null });
    expect(chainProtectedLeadId([re, noJob, entry({ depth: 3 })])).toBe(LEAD);
  });

  it("uses the job that took over the original booking's intent", () => {
    const tookOver = entry({ depth: 1, job_payload: {}, job_result: { status: "updated", leadId: LEAD2, tookOverOriginal: true, partnerCheck: recent(LEAD2) } });
    const superseded = entry({ depth: 2, sf_lead_id: null, job_result: { skipped: "superseded_by_reschedule" } });
    expect(chainProtectedLeadId([tookOver, superseded])).toBe(LEAD2);
  });

  it("returns null when the first booking moved, created or did not match the Lead", () => {
    expect(chainProtectedLeadId([])).toBeNull();
    // Another Lead was recent: the matched Lead was re-attributed.
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD, partnerCheck: recent(LEAD2) } })])).toBeNull();
    // A stale Lead was moved to the partner.
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD, partnerCheck: { ...recent(), kind: "lead_stale" } } })])).toBeNull();
    // The booking created its Lead.
    expect(chainProtectedLeadId([entry({ job_result: { status: "created", leadId: LEAD, partnerCheck: recent() } })])).toBeNull();
    expect(chainProtectedLeadId([entry({ job_result: { status: "existing", leadId: LEAD, partnerCheck: recent() } })])).toBeNull();
    // No check ran, or an Opportunity matched.
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD } })])).toBeNull();
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD, partnerCheck: { ...recent(), recordType: "opportunity" } } })])).toBeNull();
    // The first booking's job has no outcome yet, or was superseded without a later job taking over.
    expect(chainProtectedLeadId([entry({ job_status: "dead", job_result: null })])).toBeNull();
    expect(chainProtectedLeadId([entry({ job_result: { skipped: "superseded_by_reschedule" } })])).toBeNull();
    // Only the nearest first-booking job counts.
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD, partnerCheck: { ...recent(), kind: "lead_stale" } } }), entry({ depth: 2 })])).toBeNull();
  });

  it("ignores a malformed result", () => {
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: 42, partnerCheck: recent() } })])).toBeNull();
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: "x", partnerCheck: { ...recent(), recordId: "x" } } })])).toBeNull();
    expect(chainProtectedLeadId([entry({ job_result: { status: "updated", leadId: LEAD, partnerCheck: "lead_recent" } })])).toBeNull();
  });
});
