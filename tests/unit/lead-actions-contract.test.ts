import { describe, expect, it } from "vitest";
import {
  changeOwnerResponseSchema,
  leadActionKey,
  leadActionRequestSchema,
  soqlDateTime,
  type ChangeOwnerRequest,
  type ClearTaskRequest,
  type CreateTaskRequest,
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
