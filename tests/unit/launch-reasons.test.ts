import { describe, expect, it } from "vitest";
import {
  HELD_REASONS,
  LEAD_ID_NOT_HONOURED,
  LEAD_LINK_LABELS,
  LEAD_LINK_SKIP_REASONS,
  NOT_EVALUATED_REASONS,
  OWNER_SYNC_SKIP_LABELS,
  OWNER_SYNC_SKIP_REASONS,
  REP_NO_SHOW_ERROR_REASON,
  REP_NO_SHOW_OUTCOME_LABELS,
  REP_NO_SHOW_OUTCOMES,
  REP_NO_SHOW_REASON_LABELS,
  TASK_SKIP_LABELS,
  TASK_SKIP_REASONS,
} from "@/lib/launch-reasons";
import { CHANGE_OWNER_SKIP_REASONS } from "@/server/salesforce/lead-actions";

const labelled = (codes: readonly string[], labels: Record<string, string>) => codes.filter((c) => !labels[c]?.trim());

describe("launch reason codes", () => {
  it("label every code", () => {
    expect(labelled(OWNER_SYNC_SKIP_REASONS, OWNER_SYNC_SKIP_LABELS)).toEqual([]);
    expect(labelled(REP_NO_SHOW_OUTCOMES, REP_NO_SHOW_OUTCOME_LABELS)).toEqual([]);
    expect(labelled([...HELD_REASONS, ...NOT_EVALUATED_REASONS, REP_NO_SHOW_ERROR_REASON], REP_NO_SHOW_REASON_LABELS)).toEqual([]);
    expect(labelled(TASK_SKIP_REASONS, TASK_SKIP_LABELS)).toEqual([]);
    expect(labelled([...LEAD_LINK_SKIP_REASONS, LEAD_ID_NOT_HONOURED], LEAD_LINK_LABELS)).toEqual([]);
  });

  it("cover every change_owner skip reason n8n can answer", () => {
    expect(CHANGE_OWNER_SKIP_REASONS.filter((r) => !(OWNER_SYNC_SKIP_REASONS as readonly string[]).includes(r))).toEqual([]);
  });

  it("show the Lead Id mismatch in the spec's words", () => {
    expect(LEAD_LINK_LABELS.lead_contact_mismatch).toBe("The Lead Id does not match the invitee");
  });
});
