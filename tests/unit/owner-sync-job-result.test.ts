import { describe, expect, it } from "vitest";
import { laneJobResultLines, SF_JOB_KIND_LABELS } from "@/server/salesforce/job-result";
import { SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";

/** Result lines of the Salesforce lane kinds on Admin > Salesforce jobs. */

describe("laneJobResultLines", () => {
  it("labels every lane kind", () => {
    for (const kind of SALESFORCE_JOB_KINDS) expect(SF_JOB_KIND_LABELS[kind]).toBeTruthy();
  });

  it("describes an owner sync result", () => {
    expect(
      laneJobResultLines("sf_lead_owner_sync", {
        trigger: "resync",
        requestId: "r",
        status: "updated",
        reason: null,
        targetUserId: "u",
        ownerApplied: false,
        taskMoved: 1,
        previousOwnerId: "005Vy00000TpHNuIAN",
        ownerId: "005Vy00000TpHNtIAN",
        overrideOwnerGuard: true,
        replayed: true,
      }),
    ).toEqual([
      "Re-sync with the override",
      "Owner changed",
      "Owner: 005Vy00000TpHNuIAN → 005Vy00000TpHNtIAN",
      "Salesforce changed the owner after the update",
      "Meeting Booked Task moved: 1",
      "Answer replayed by n8n",
    ]);
    expect(laneJobResultLines("sf_lead_owner_sync", { trigger: "swap", status: "skipped", reason: "hot_lead", taskMoved: 0 })).toEqual([
      "Host change",
      "Skipped: The Lead is a Hot Lead (hot_lead)",
    ]);
    expect(laneJobResultLines("sf_lead_owner_sync", { status: "unchanged", ownerApplied: true })).toEqual(["Owner already right"]);
    expect(
      laneJobResultLines("sf_lead_owner_sync", {
        status: "updated",
        taskMoved: 0,
        problems: ["Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION", " ", 7],
      }),
    ).toEqual(["Owner changed", "Not completed in Salesforce: Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION"]);
  });

  it("describes rep no-show check, follow-up and Task results", () => {
    expect(
      laneJobResultLines("rep_no_show_check", { checkId: "c", attempt: 1, outcome: "not_evaluated", reason: "lead_owned_by_other", mode: "record", noShowId: null }),
    ).toEqual(["Not evaluated: Someone else owned the Lead at the start (lead_owned_by_other)", "Mode: record", "Attempt 1"]);
    expect(laneJobResultLines("rep_no_show_check", { outcome: "rep_no_show", reason: null, mode: "notify", noShowId: "n1", attempt: 2 })).toEqual([
      "Rep no-show",
      "Mode: notify",
      "Attempt 2",
      "Rep no-show record n1",
    ]);
    expect(laneJobResultLines("rep_no_show_followup", { checkId: "c", lateAction: { at: "2026-12-10T16:40:00Z", field: "Status", actor: "user" } })).toEqual([
      "Late change: Status by a user at 2026-12-10T16:40:00Z",
    ]);
    expect(laneJobResultLines("rep_no_show_followup", { checkId: "c", lateAction: null })).toEqual(["No late change"]);
    expect(
      laneJobResultLines("sf_rep_no_show_task", { action: "clear", noShowId: "n1", status: "skipped", reason: "task_not_found", taskId: null, replayed: false }),
    ).toEqual(["Clear the Task", "Skipped: The Task no longer exists in Salesforce (task_not_found)"]);
    expect(
      laneJobResultLines("sf_rep_no_show_task", { action: "create", noShowId: "n1", status: "created", reason: null, taskId: "00T5e00000AbCdEEAV", replayed: false }),
    ).toEqual(["Create the Task", "Created", "Task 00T5e00000AbCdEEAV"]);
  });

  it("keeps the lead job lines and tolerates missing or odd results", () => {
    expect(laneJobResultLines("sf_lead_create", { skipped: "booking_cancelled" })).toEqual(["Skipped: booking_cancelled"]);
    for (const kind of SALESFORCE_JOB_KINDS) {
      expect(laneJobResultLines(kind, null)).toEqual([]);
      expect(laneJobResultLines(kind, {})).toEqual([]);
      expect(() => laneJobResultLines(kind, { status: 7, reason: { x: 1 }, lateAction: "x", taskMoved: "a", outcome: [] })).not.toThrow();
    }
    expect(laneJobResultLines("sf_lead_owner_sync", { status: "skipped", reason: "something_new" })).toEqual(["Skipped: something_new"]);
    expect(laneJobResultLines("unknown_kind", { status: "updated" })).toEqual([]);
  });
});
