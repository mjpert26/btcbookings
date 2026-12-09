import { describe, expect, it } from "vitest";
import { clearTaskRequest, createTaskRequest, leadStatusRequest } from "@/server/no-shows/lead-action-payloads";
import { leadActionKey, leadActionRequestSchema } from "@/server/salesforce/lead-actions";

/**
 * Request bodies of the rep no-show jobs (spec 8.4 and 8.5): they pass the strict request schema
 * n8n applies, use the contract's keys and carry Ids, times and the rep's email only.
 */

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const CHECK = "6b7c1d2e-3f40-4a5b-8c6d-7e8f90a1b2c3";
const NO_SHOW = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";
const LEAD_15 = "00QVy00000LeaAA";
const LEAD_18 = "00QVy00000LeaAAMAZ";
const start = new Date("2026-12-10T15:00:00.750Z");
const end = new Date("2026-12-10T15:30:00Z");

describe("leadStatusRequest", () => {
  it("builds the check's request with the start floored to the second", () => {
    const body = leadStatusRequest({ bookingId: BOOKING, leadId: LEAD_15, start, rep: { email: " Rep@BigThinkCapital.com ", sfUserId: null }, attempt: 2 });
    expect(body).toEqual({
      source: "btc-scheduler",
      contract: 1,
      action: "lead_status",
      idempotencyKey: leadActionKey.leadStatus(BOOKING, 2),
      bookingId: BOOKING,
      leadId: LEAD_18,
      since: "2026-12-10T15:00:00Z",
      rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
    });
    expect(leadActionRequestSchema.safeParse(body).success).toBe(true);
  });

  it("builds the follow-up's request with its own key and the override Id", () => {
    const body = leadStatusRequest({ bookingId: BOOKING, leadId: LEAD_18, start, rep: { email: "rep@bigthinkcapital.com", sfUserId: "005Vy00000RepAA" }, checkId: CHECK });
    expect(body.idempotencyKey).toBe(leadActionKey.followupStatus(BOOKING, CHECK));
    expect(body.rep.sfUserId).toMatch(/^005Vy00000RepAA[A-Z0-5]{3}$/);
    expect(leadActionRequestSchema.safeParse(body).success).toBe(true);
  });

  it("drops an override that is not a user Id", () => {
    const body = leadStatusRequest({ bookingId: BOOKING, leadId: LEAD_18, start, rep: { email: "rep@bigthinkcapital.com", sfUserId: "00GVy00000QueAA" }, attempt: 1 });
    expect(body.rep.sfUserId).toBeNull();
  });
});

describe("createTaskRequest and clearTaskRequest", () => {
  it("builds create_task with the meeting in UTC and the rep's zone", () => {
    const body = createTaskRequest({
      bookingId: BOOKING,
      leadId: LEAD_15,
      noShowId: NO_SHOW,
      owner: { email: "rep@bigthinkcapital.com", sfUserId: null },
      start,
      end,
      timezone: "America/Chicago",
    });
    expect(body).toEqual({
      source: "btc-scheduler",
      contract: 1,
      action: "create_task",
      idempotencyKey: leadActionKey.createTask(BOOKING, NO_SHOW),
      bookingId: BOOKING,
      leadId: LEAD_18,
      kind: "rep_no_show",
      owner: { email: "rep@bigthinkcapital.com", sfUserId: null },
      meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z", timezone: "America/Chicago" },
    });
    expect(leadActionRequestSchema.safeParse(body).success).toBe(true);
  });

  it("builds clear_task with the 18-character Task Id", () => {
    const body = clearTaskRequest({ bookingId: BOOKING, leadId: LEAD_18, noShowId: NO_SHOW, taskId: "00TVy00000TasAA" });
    expect(body).toMatchObject({ action: "clear_task", kind: "rep_no_show", idempotencyKey: leadActionKey.clearTask(BOOKING, NO_SHOW) });
    expect(body.taskId).toHaveLength(18);
    expect(leadActionRequestSchema.safeParse(body).success).toBe(true);
  });

  it("refuses Ids of the wrong kind", () => {
    expect(() => clearTaskRequest({ bookingId: BOOKING, leadId: LEAD_18, noShowId: NO_SHOW, taskId: "00QVy00000LeaAA" })).toThrow(/Task Id/);
    expect(() => leadStatusRequest({ bookingId: BOOKING, leadId: "003Vy00000ConAA", start, rep: { email: "r@b.com", sfUserId: null }, attempt: 1 })).toThrow(/Lead Id/);
  });
});
