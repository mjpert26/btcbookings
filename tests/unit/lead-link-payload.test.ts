import { describe, expect, it } from "vitest";
import { buildLeadPayload, SfSettingsError, type LeadBuildInput } from "@/server/salesforce/settings";
import { redactedSummary } from "@/server/salesforce/jobs";
import { SF_LEAD_MODES } from "@/lib/salesforce";

/**
 * The Lead Create request of a booking with a requested Lead Id (spec 4.3): a top-level leadId
 * and contract 2 when the job sends the Id, and otherwise exactly today's request.
 */

const LEAD18 = "00Q5e00000AbCdEEAV";
const URL = "https://n8n.example.com/webhook/btc-scheduler/lead";

function input(over: Partial<LeadBuildInput> = {}, settings: Partial<LeadBuildInput["settings"]> = {}): LeadBuildInput {
  return {
    booking: {
      id: "11111111-1111-4111-8111-111111111111",
      startAt: new Date("2026-10-05T14:00:00Z"),
      endAt: new Date("2026-10-05T14:30:00Z"),
      inviteeName: "Ana Ruiz",
      inviteeEmail: "ana@example.com",
      inviteePhone: "+1 305 555 0100",
      inviteeTimezone: "America/New_York",
      language: "en",
    },
    eventTypeName: "Consult",
    host: { email: "rep@bigthinkcapital.com", name: "Rep One" },
    answers: { company: "Ruiz Bakery" },
    ...over,
    settings: {
      field_mapping: {},
      static_values: {},
      campaign_id: null,
      owner_mode: "assigned_host",
      owner_fixed_id: null,
      create_task: false,
      create_note: false,
      set_meeting_booked_fields: true,
      lead_mode: "match_or_create",
      log_skipped_converted: false,
      partner_duplicate_check: false,
      ...settings,
    },
  };
}

describe("buildLeadPayload with a Lead Id", () => {
  it("without one, sends today's request: no leadId and no contract", () => {
    for (const leadId of [undefined, null]) {
      const p = buildLeadPayload(input({ leadId }));
      expect(p).not.toHaveProperty("leadId");
      expect(p).not.toHaveProperty("contract");
      expect(JSON.stringify(p)).toBe(JSON.stringify(buildLeadPayload(input())));
    }
  });

  it("adds a top-level leadId and contract 2, and changes nothing else", () => {
    const plain = buildLeadPayload(input());
    const p = buildLeadPayload(input({ leadId: LEAD18 }));
    expect(p).toMatchObject({ leadId: LEAD18, contract: 2 });
    const { leadId, contract, ...rest } = p;
    void leadId;
    void contract;
    expect(rest).toEqual(plain);
  });

  it("is sent on reschedules and in every lead mode", () => {
    expect(buildLeadPayload(input({ leadId: LEAD18, isReschedule: true }))).toMatchObject({ leadId: LEAD18, contract: 2, isReschedule: true });
    for (const lead_mode of SF_LEAD_MODES) {
      expect(buildLeadPayload(input({ leadId: LEAD18 }, { lead_mode }))).toMatchObject({ mode: lead_mode, leadId: LEAD18, contract: 2 });
    }
  });

  it("needs an 18-character 00Q Id and the assigned host", () => {
    for (const bad of ["00Q5e00000AbCdE", "0015e00000AbCdEEAV", "00Q5e00000AbCdEAAA"]) {
      expect(() => buildLeadPayload(input({ leadId: bad })), bad).toThrow(SfSettingsError);
    }
    // In create mode a booking without a host is sent today; matching by Id needs the host (n8n's writer).
    expect(() => buildLeadPayload(input({ host: null }, { lead_mode: "create", owner_mode: "assignment_rules" }))).not.toThrow();
    expect(() => buildLeadPayload(input({ host: null, leadId: LEAD18 }, { lead_mode: "create", owner_mode: "assignment_rules" }))).toThrow(/assigned host/);
  });
});

describe("redactedSummary with a Lead Id", () => {
  it("records flags only: never the Id or the invitee's email", () => {
    const plain = redactedSummary(URL, buildLeadPayload(input()));
    expect(plain).not.toHaveProperty("contract");
    expect(plain).not.toHaveProperty("leadIdSent");

    const sent = redactedSummary(URL, buildLeadPayload(input({ leadId: LEAD18 })));
    expect(sent).toMatchObject({ contract: 2, leadIdSent: true });
    const { contract, leadIdSent, ...rest } = sent;
    void contract;
    void leadIdSent;
    expect(rest).toEqual(plain);
    expect(JSON.stringify(sent)).not.toContain(LEAD18);
    expect(JSON.stringify(sent)).not.toContain("ana@example.com");
  });
});
