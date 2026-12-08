import { describe, expect, it } from "vitest";
import type { AttemptLog } from "@/server/jobs/types";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import {
  changeOwnerResponseSchema,
  leadActionKey,
  leadActionRequestSchema,
  leadStatusResponseSchema,
  soqlDateTime,
  type ChangeOwnerRequest,
  type ClearTaskRequest,
  type CreateTaskRequest,
  type LeadActionRequest,
  type LeadStatusRequest,
} from "@/server/salesforce/lead-actions";

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const REQUEST_ID = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";
const LEAD = "00Q5e00000AbCdEEAV";
const envelope = { source: "btc-scheduler" as const, contract: 1 as const, bookingId: BOOKING, leadId: LEAD };

const changeOwner: ChangeOwnerRequest = {
  ...envelope,
  action: "change_owner",
  idempotencyKey: leadActionKey.changeOwner(BOOKING, REQUEST_ID),
  newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: null },
  acceptableOwners: [
    { email: "old.rep@bigthinkcapital.com", sfUserId: null },
    { email: "new.rep@bigthinkcapital.com", sfUserId: "005Vy00000TpHNtIAN" },
  ],
  moveMeetingTask: true,
  overrideOwnerGuard: false,
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z" },
};
const leadStatus: LeadStatusRequest = {
  ...envelope,
  action: "lead_status",
  idempotencyKey: leadActionKey.leadStatus(BOOKING, 1),
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
};
const createTask: CreateTaskRequest = {
  ...envelope,
  action: "create_task",
  idempotencyKey: leadActionKey.createTask(BOOKING, REQUEST_ID),
  kind: "rep_no_show",
  owner: { email: "rep@bigthinkcapital.com", sfUserId: null },
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z", timezone: "America/New_York" },
};
const clearTask: ClearTaskRequest = {
  ...envelope,
  action: "clear_task",
  idempotencyKey: leadActionKey.clearTask(BOOKING, REQUEST_ID),
  kind: "rep_no_show",
  taskId: "00THp00000xYzAbMAK",
};

describe("Lead Actions requests", () => {
  it("accepts one valid request of each action", () => {
    for (const r of [changeOwner, leadStatus, createTask, clearTask]) {
      expect(leadActionRequestSchema.safeParse(r).success, r.action).toBe(true);
    }
  });

  it("uses the agreed idempotency key formats", () => {
    expect(changeOwner.idempotencyKey).toBe(`${BOOKING}:sf_owner:${REQUEST_ID}`);
    expect(leadStatus.idempotencyKey).toBe(`${BOOKING}:rep_no_show_check:1`);
    expect(createTask.idempotencyKey).toBe(`${BOOKING}:sf_task:rep_no_show:${REQUEST_ID}`);
    expect(clearTask.idempotencyKey).toBe(`${BOOKING}:sf_task:rep_no_show_clear:${REQUEST_ID}`);
    expect(leadActionKey.followupStatus(BOOKING, REQUEST_ID)).toBe(`${BOOKING}:rep_no_show_followup:${REQUEST_ID}`);
  });

  it("refuses unknown fields, unknown actions and bad values", () => {
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, note: "hello" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, action: "delete_lead" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, since: "2026-12-10T15:00:00.000Z" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, leadId: "001Vy00000TpHNtIAN" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...changeOwner, acceptableOwners: [] }).success).toBe(false);
    expect(
      leadActionRequestSchema.safeParse({ ...changeOwner, acceptableOwners: Array.from({ length: 21 }, (_, i) => ({ email: `r${i}@bigthinkcapital.com`, sfUserId: null })) }).success,
    ).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, idempotencyKey: "short" }).success).toBe(false);
  });

  // postLeadAction() is the one path every Lead Actions request takes, so it applies the
  // request schema itself instead of relying on n8n to.
  it.each<[string, unknown, string]>([
    ["an email with a double quote", { ...leadStatus, rep: { email: 'rep"x@bigthinkcapital.com', sfUserId: null } }, "rep.email"],
    ["an over-long timezone", { ...createTask, meeting: { ...createTask.meeting, timezone: "America/".repeat(10) } }, "meeting.timezone"],
    ["an unknown field", { ...clearTask, note: "hello" }, "note"],
    ["a non-Lead Id", { ...changeOwner, leadId: "001Vy00000TpHNtIAN" }, "leadId"],
    [
      "a SOQL fragment in an acceptable owner",
      { ...changeOwner, acceptableOwners: [changeOwner.acceptableOwners[0], { email: "x' OR Id != null@bigthinkcapital.com", sfUserId: null }] },
      "acceptableOwners.1.email",
    ],
  ])("postLeadAction sends nothing for %s", async (_name, body, field) => {
    const calls: unknown[] = [];
    const fetchImpl = (async (...args: unknown[]) => {
      calls.push(args);
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const logs: AttemptLog[] = [];
    const out = await postLeadAction(body as LeadActionRequest, { fetch: fetchImpl, log: (e) => logs.push(e) });

    expect(calls).toHaveLength(0);
    expect(out).toMatchObject({ ok: false, transient: false, httpStatus: null, retryAfterSeconds: null, body: null });
    if (out.ok) return;
    expect(out.message).toMatch(/^invalid (lead_status|change_owner|create_task|clear_task) request: /);
    expect(out.message.split(": ")[1].split(", ")).toContain(field);
    // Field names only, never values.
    expect(out.message).not.toMatch(/bigthinkcapital|hello|America|001Vy|OR Id/);
    expect(JSON.stringify(logs)).not.toMatch(/bigthinkcapital|hello|America/);
  });

  it("formats SOQL datetimes in UTC whole seconds", () => {
    expect(soqlDateTime(new Date("2026-12-10T10:00:00.789-05:00"))).toBe("2026-12-10T15:00:00Z");
  });
});

describe("change_owner response", () => {
  it("parses the documented answer and fills defaults", () => {
    const r = changeOwnerResponseSchema.parse({
      status: "updated",
      action: "change_owner",
      leadId: LEAD,
      reason: null,
      previousOwnerId: "005Vy00000a8wLRIAY",
      ownerId: "005Vy00000TpHNtIAN",
      ownerApplied: true,
      taskMoved: 1,
      retryable: false,
      problems: [],
    });
    expect(r).toMatchObject({ status: "updated", ownerApplied: true, taskMoved: 1, replayed: false, error: null });
  });

  it("keeps a skip reason and survives malformed optional parts", () => {
    const r = changeOwnerResponseSchema.parse({ status: "skipped", action: "change_owner", reason: "owner_changed_elsewhere", taskMoved: "one", ownerId: 5 });
    expect(r).toMatchObject({ status: "skipped", reason: "owner_changed_elsewhere", taskMoved: 0, ownerId: null });
  });
});

describe("lead_status response", () => {
  /** The documented answer (spec 8.4). */
  const documented = {
    status: "ok",
    action: "lead_status",
    leadId: LEAD,
    lead: {
      isDeleted: false,
      merged: false,
      isConverted: false,
      status: "Working - Contacted",
      statusDetail: "Meeting Booked",
      meetingBookedTime: "2026-12-10T15:00:00Z",
      noShowStampedAt: null,
      lastStatusChangeAt: "2026-12-09T18:02:11Z",
      lastStatusDetailChangeAt: "2026-12-09T18:02:11Z",
    },
    rep: { resolved: true, userIds: ["005Vy00000TpHNtIAN"] },
    owner: { atStart: "005Vy00000TpHNtIAN", now: "005Vy00000TpHNtIAN" },
    otherRecords: { openLeads: 0, contacts: 0 },
    changes: [{ field: "csbs__Status_Detail__c", at: "2026-12-10T15:41:07Z", actor: "user", oldValue: "Meeting Booked", newValue: "Call Back" }],
    truncated: false,
    retryable: false,
    problems: [],
  };
  type Doc = typeof documented;
  const withLead = (lead: Record<string, unknown>) => ({ ...documented, lead: { ...documented.lead, ...lead } });
  const without = (d: Doc, key: keyof Doc) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== key));

  it("parses the documented answer as complete history", () => {
    const r = leadStatusResponseSchema.parse(documented);
    expect(r.truncated).toBe(false);
    expect(r.problems).toEqual([]);
    expect(r.lead).toEqual(documented.lead);
    expect(r.changes).toEqual(documented.changes);
  });

  it("accepts Salesforce datetimes with an offset and returns them in UTC", () => {
    const r = leadStatusResponseSchema.parse({
      ...withLead({ meetingBookedTime: "2026-12-10T15:00:00.000+0000", lastStatusChangeAt: "2026-12-09T13:02:11-05:00" }),
      changes: [{ ...documented.changes[0], at: "2026-12-10T15:41:07.000+0000" }],
    });
    expect(r.truncated).toBe(false);
    expect(r.lead).toMatchObject({ meetingBookedTime: "2026-12-10T15:00:00Z", lastStatusChangeAt: "2026-12-09T18:02:11Z" });
    expect(r.changes?.[0].at).toBe("2026-12-10T15:41:07Z");
  });

  // A safety field that is missing or malformed is unknown, never the value that allows a rep
  // no-show: the history reads as truncated (rule 2, history_unavailable) and problems names it.
  it.each<[string, (d: Doc) => unknown, string]>([
    ["truncated missing", (d) => without(d, "truncated"), "truncated"],
    ["truncated not a boolean", (d) => ({ ...d, truncated: "false" }), "truncated"],
    ["isConverted not a boolean", () => withLead({ isConverted: "true" }), "lead.isConverted"],
    ["isDeleted missing", () => withLead({ isDeleted: undefined }), "lead.isDeleted"],
    ["merged null", () => withLead({ merged: null }), "lead.merged"],
    ["meetingBookedTime not a date", () => withLead({ meetingBookedTime: "not a date" }), "lead.meetingBookedTime"],
    ["noShowStampedAt missing", () => withLead({ noShowStampedAt: undefined }), "lead.noShowStampedAt"],
    ["lastStatusChangeAt without a time", () => withLead({ lastStatusChangeAt: "2026-12-09" }), "lead.lastStatusChangeAt"],
    ["lastStatusDetailChangeAt without an offset", () => withLead({ lastStatusDetailChangeAt: "2026-12-09T18:02:11" }), "lead.lastStatusDetailChangeAt"],
    ["lead missing", (d) => ({ ...d, lead: null }), "lead"],
    ["lead malformed", (d) => ({ ...d, lead: 7 }), "lead"],
    ["otherRecords malformed", (d) => ({ ...d, otherRecords: "lots" }), "otherRecords"],
    ["a change without a valid time", (d) => ({ ...d, changes: [d.changes[0], { ...d.changes[0], at: "soon" }] }), "changes"],
    ["a change time without an offset", (d) => ({ ...d, changes: [{ ...d.changes[0], at: "2026-12-10T15:41:07" }] }), "changes"],
    ["changes missing", (d) => without(d, "changes"), "changes"],
  ])("reads %s as truncated history", (_name, make, field) => {
    const r = leadStatusResponseSchema.parse(make(documented));
    expect(r.truncated).toBe(true);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/^lead_status fields missing or malformed: /);
    expect(r.problems[0].split(": ")[1].split(", ")).toContain(field);
    // Values are never copied into problems.
    expect(r.problems[0]).not.toMatch(/not a date|soon|lots/);
    if (r.lead) {
      expect(typeof r.lead.isConverted).toBe("boolean");
      expect(r.lead.meetingBookedTime === null || r.lead.meetingBookedTime.endsWith("Z")).toBe(true);
    }
  });

  it("keeps unset times as null without marking the history truncated", () => {
    const r = leadStatusResponseSchema.parse(withLead({ meetingBookedTime: null, lastStatusChangeAt: null, lastStatusDetailChangeAt: null }));
    expect(r.truncated).toBe(false);
    expect(r.problems).toEqual([]);
    expect(r.lead).toMatchObject({ meetingBookedTime: null, noShowStampedAt: null, lastStatusChangeAt: null });
  });

  it("parses a not_found answer without a lead", () => {
    const r = leadStatusResponseSchema.parse({ status: "not_found", action: "lead_status", leadId: LEAD, lead: null, retryable: false, problems: [] });
    expect(r).toMatchObject({ status: "not_found", lead: null, problems: [] });
  });
});
