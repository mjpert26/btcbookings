import { describe, expect, it } from "vitest";
import { checkEvidenceSummary, repNoShowPanelView, taskStatusLine } from "@/server/no-shows/rep-view";
import type { RepNoShowSummary } from "@/server/no-shows/summary";

/**
 * What the booking page shows of a rep no-show (spec 6.5 and 6.6): who sees the dispute line,
 * who gets Clear and Keep, the admin-only evidence summary and the Task status. Never Salesforce
 * Ids or merchant details.
 */

const REP = { id: "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b", name: "Rob Rep" };
const ZONE = "America/New_York";

function rep(over: Partial<RepNoShowSummary> = {}): RepNoShowSummary {
  return {
    id: "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10",
    recordedAt: "2026-12-10T16:00:05.000Z",
    user: REP,
    mode: "notify",
    disputedAt: null,
    disputeClosedAt: null,
    cleared: null,
    ...over,
  };
}

const admin = { id: "a", role: "admin" as const };
const manager = { id: "m", role: "manager" as const };
const teamAdmin = { id: "t", role: "user" as const };
const theRep = { id: REP.id, role: "user" as const };

describe("repNoShowPanelView", () => {
  it("labels record-mode rows as shadow records and gives admins Clear", () => {
    const v = repNoShowPanelView(rep({ mode: "record" }), admin);
    expect(v).toMatchObject({ title: "Rep no-show recorded for Rob Rep", shadow: true, canClear: true, canKeep: false, dispute: null, cleared: null });
    expect(repNoShowPanelView(rep({ mode: "record" }), manager)).toMatchObject({ shadow: true, canClear: false, canKeep: false });
  });

  it("shows an open dispute to admins, managers and the rep, with Keep for admins", () => {
    const disputed = rep({ disputedAt: "2026-12-10T17:00:00.000Z" });
    expect(repNoShowPanelView(disputed, admin)).toMatchObject({ dispute: { at: "2026-12-10T17:00:00.000Z", open: true }, canClear: true, canKeep: true });
    expect(repNoShowPanelView(disputed, manager)).toMatchObject({ dispute: { open: true }, canKeep: false });
    expect(repNoShowPanelView(disputed, theRep)).toMatchObject({ dispute: { open: true }, canClear: false, canKeep: false });
    expect(repNoShowPanelView(disputed, teamAdmin).dispute).toBeNull();
    const closed = rep({ disputedAt: "2026-12-10T17:00:00.000Z", disputeClosedAt: "2026-12-11T09:00:00.000Z" });
    expect(repNoShowPanelView(closed, admin)).toMatchObject({ dispute: { open: false, closedAt: "2026-12-11T09:00:00.000Z" }, canKeep: false });
  });

  it("keeps a cleared record visible with its reason and no actions", () => {
    const cleared = rep({ cleared: { at: "2026-12-11T10:00:00.000Z", by: { id: "a", name: "Ada Admin" }, reason: "Meeting took place" } });
    expect(repNoShowPanelView(cleared, admin)).toMatchObject({
      cleared: { at: "2026-12-11T10:00:00.000Z", byName: "Ada Admin", reason: "Meeting took place" },
      canClear: false,
      canKeep: false,
    });
  });
});

describe("checkEvidenceSummary", () => {
  it("summarizes the Lead's state, owner, history, records and assignment", () => {
    const lines = checkEvidenceSummary(
      {
        status: "Working - Contacted",
        statusDetail: "Meeting Booked",
        ownerAtStartMatches: true,
        otherRecords: { openLeads: 1, contacts: 2 },
        changes: [
          { field: "Status", at: "2026-12-10T15:10:00Z", actor: "integration", oldValue: "a", newValue: "b" },
          { field: "csbs__Status_Detail__c", at: "2026-12-10T15:20:00Z", actor: "user", oldValue: "Meeting Booked", newValue: "Call Back" },
        ],
        repTimeOff: true,
        assignment: "swap",
        decidingChange: { field: "csbs__Status_Detail__c", at: "2026-12-10T15:20:00Z", actor: "user" },
        lateAction: { field: "Status", at: "2026-12-11T14:00:00Z", actor: "user" },
      },
      ZONE,
    );
    expect(lines).toEqual([
      "Lead: Working - Contacted / Meeting Booked",
      "The rep owned the Lead at the start",
      "Changes in the window: 2 (1 by a user)",
      "Deciding change: Status Detail by a user on Thu, Dec 10, 2026, 10:20 AM EST",
      "Other records with the merchant's email: 1 open Lead, 2 Contacts",
      "The rep had time off over the meeting",
      "Assigned by a host change",
      "Late action: Status by a user on Fri, Dec 11, 2026, 9:00 AM EST",
    ]);
  });

  it("covers the precondition evidence and stays empty for nothing", () => {
    expect(checkEvidenceSummary({ flagCategory: "outlook_moved" }, ZONE)).toEqual(["Flag: the Outlook event was moved"]);
    expect(checkEvidenceSummary({ cancelledByKind: "host", cancelledAt: "2026-12-10T15:05:00.000Z" }, ZONE)).toEqual([
      "Cancelled by the host on Thu, Dec 10, 2026, 10:05 AM EST",
    ]);
    expect(checkEvidenceSummary({ assignment: "swap_forced", assignedAt: "2026-12-10T10:00:00.000Z", ownerAtStartMatches: false }, ZONE)).toEqual([
      "Someone else owned the Lead at the start",
      "Assigned with Assign anyway",
    ]);
    expect(checkEvidenceSummary({ lateAction: null }, ZONE)).toEqual(["No late action after the window"]);
    expect(checkEvidenceSummary({}, ZONE)).toEqual([]);
  });

  it("never shows values that look like Salesforce Ids", () => {
    const lines = checkEvidenceSummary({ status: "005Vy00000RepAAAAA", statusDetail: "Meeting Booked" }, ZONE);
    expect(lines.join(" ")).not.toMatch(/00[5QGT][A-Za-z0-9]{12}/);
  });
});

describe("taskStatusLine", () => {
  const create = (status: string, result: Record<string, unknown> | null = null) => ({ action: "create", status, result });
  const clear = (status: string, result: Record<string, unknown> | null = null) => ({ action: "clear", status, result });

  it("describes the create and clear jobs", () => {
    expect(taskStatusLine([])).toBeNull();
    expect(taskStatusLine([create("pending")])).toBe("Waiting to be written");
    expect(taskStatusLine([create("failed")])).toBe("Retrying; Salesforce or n8n did not answer");
    expect(taskStatusLine([create("dead")])).toBe("Could not be written; retry it from Admin > Salesforce jobs");
    expect(taskStatusLine([create("succeeded", { status: "created" })])).toBe("Written on the Lead");
    expect(taskStatusLine([create("succeeded", { status: "existing" })])).toBe("Written on the Lead");
    expect(taskStatusLine([create("succeeded", { status: "skipped", reason: "converted_lead" })])).toBe(
      "Not written: The Lead is converted; no Task is added to Contacts or Opportunities",
    );
    expect(taskStatusLine([create("succeeded", { status: "created" }), clear("pending")])).toBe("Written on the Lead; waiting to be marked cleared");
    expect(taskStatusLine([create("succeeded", { status: "created" }), clear("succeeded", { status: "cleared" })])).toBe("Marked cleared on the Lead");
    expect(taskStatusLine([create("succeeded", { status: "skipped", reason: "cleared" }), clear("succeeded", { status: "skipped", reason: "no_task" })])).toBe(
      "Not written: The rep no-show was cleared before the Task was written",
    );
    expect(taskStatusLine([create("succeeded", { status: "created" }), clear("dead")])).toBe(
      "Written on the Lead; could not be marked cleared, retry it from Admin > Salesforce jobs",
    );
  });
});
