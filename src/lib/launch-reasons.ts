/**
 * Reason codes of the launch features and their plain-English labels, shared by the job
 * handlers that record them and every page that shows them (booking page, Admin > Salesforce
 * jobs, Admin overview, /admin/no-shows). Pure: safe in client and server code. Codes are
 * stored in job results, app.rep_no_show_checks.reason and audit entries, so never rename one.
 */

/** Why an owner sync job ended "skipped" (spec 3.3 and 8.3). */
export const OWNER_SYNC_SKIP_REASONS = [
  "disabled",
  "booking_not_live",
  "superseded",
  "no_lead",
  "owner_mode",
  "page_setting_off",
  "partner_protected",
  "owner_not_found",
  "owner_ambiguous",
  "owner_changed_elsewhere",
  "converted_lead",
  "lead_not_found",
  "lead_merged",
  "parking_owner",
  "hot_lead",
] as const;
export type OwnerSyncSkipReason = (typeof OWNER_SYNC_SKIP_REASONS)[number];

export const OWNER_SYNC_SKIP_LABELS: Record<OwnerSyncSkipReason, string> = {
  disabled: "Owner sync is turned off (SF_LEAD_OWNER_SYNC)",
  booking_not_live: "The booking was cancelled or rescheduled",
  superseded: "A newer owner sync of this booking is waiting",
  no_lead: "The booking has no Salesforce Lead",
  owner_mode: "The page's Lead owner is not the assigned host",
  page_setting_off: "The page does not change the Lead owner when the host changes",
  partner_protected: "The partner duplicate check kept the Lead's owner",
  owner_not_found: "No active Salesforce user matches the new host",
  owner_ambiguous: "More than one Salesforce user matches the new host",
  owner_changed_elsewhere: "Someone else owns the Lead now; it was changed in Salesforce",
  converted_lead: "The Lead is converted",
  lead_not_found: "The Lead no longer exists",
  lead_merged: "The Lead was merged into another record",
  parking_owner: "The new host maps to the parking owner, which is never set",
  hot_lead: "The Lead is a Hot Lead",
};

/** Outcomes of app.rep_no_show_checks (spec 6.1). */
export const REP_NO_SHOW_OUTCOMES = ["pending", "held", "rep_no_show", "merchant_no_show", "not_evaluated", "error"] as const;
export type RepNoShowOutcome = (typeof REP_NO_SHOW_OUTCOMES)[number];

export const REP_NO_SHOW_OUTCOME_LABELS: Record<RepNoShowOutcome, string> = {
  pending: "Waiting",
  held: "Meeting held",
  rep_no_show: "Rep no-show",
  merchant_no_show: "Merchant no-show",
  not_evaluated: "Not evaluated",
  error: "Could not be checked",
};

/** Reasons of a "held" outcome (spec 6.3 rule rows 6, 8, 9 and 10). */
export const HELD_REASONS = ["converted", "status_changed", "status_detail_changed", "no_show_stamped"] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

/** Reasons of a "not_evaluated" outcome (spec 6.3 handler steps and rule rows). */
export const NOT_EVALUATED_REASONS = [
  "mode_off",
  "booking_not_live",
  "cancelled_after_start",
  "flagged",
  "no_host",
  "forced_assignment",
  "late_assignment",
  "outlook_event_missing",
  "no_lead",
  "lead_pending",
  "lead_not_found",
  "lead_merged",
  "history_unavailable",
  "rep_not_in_salesforce",
  "lead_owned_by_other",
  "lead_meeting_time_differs",
  "converted_outside_window",
  "changed_before_start",
  "multiple_records",
] as const;
export type NotEvaluatedReason = (typeof NOT_EVALUATED_REASONS)[number];

/** The reason of an "error" outcome: the job used up its attempts without an answer. */
export const REP_NO_SHOW_ERROR_REASON = "attempts_exhausted";

export const REP_NO_SHOW_REASON_LABELS: Record<HeldReason | NotEvaluatedReason | typeof REP_NO_SHOW_ERROR_REASON, string> = {
  converted: "The Lead was converted during the meeting window",
  status_changed: "A user changed the Lead Status",
  status_detail_changed: "A user changed the Lead Status Detail",
  no_show_stamped: "The Lead was stamped Meeting No Show",
  mode_off: "Rep no-show checks were off",
  booking_not_live: "The booking was cancelled before the start or rescheduled",
  cancelled_after_start: "An admin cancelled the booking after it started",
  flagged: "The booking was flagged",
  no_host: "The booking had no active primary host",
  forced_assignment: "The host got the booking with Assign anyway",
  late_assignment: "The host got the booking less than 2 hours before the start",
  outlook_event_missing: "The Outlook event was never created",
  no_lead: "The booking has no confirmed Salesforce Lead",
  lead_pending: "Lead Create had not finished",
  lead_not_found: "The Lead no longer exists",
  lead_merged: "The Lead was merged into another record",
  history_unavailable: "Lead history was missing or incomplete",
  rep_not_in_salesforce: "The rep has no Salesforce user",
  lead_owned_by_other: "Someone else owned the Lead at the start",
  lead_meeting_time_differs: "The Lead was booked for a different meeting time",
  converted_outside_window: "The Lead was converted outside the meeting window",
  changed_before_start: "The Lead no longer said Meeting Booked",
  multiple_records: "Other open Leads or Contacts share the merchant's email",
  attempts_exhausted: "Salesforce could not be reached; retry the job from Admin > Salesforce jobs",
};

/** Why a rep no-show Task job ended "skipped" (spec 6.4, 6.5 and 8.5). */
export const TASK_SKIP_REASONS = ["cleared", "no_task", "converted_lead", "task_not_found"] as const;
export type TaskSkipReason = (typeof TASK_SKIP_REASONS)[number];

export const TASK_SKIP_LABELS: Record<TaskSkipReason, string> = {
  cleared: "The rep no-show was cleared before the Task was written",
  no_task: "No Task was written for this record",
  converted_lead: "The Lead is converted; no Task is added to Contacts or Opportunities",
  task_not_found: "The Task no longer exists in Salesforce",
};

/** Lead Create outcomes of a booking with a requested Lead Id (spec 4.3). */
export const LEAD_LINK_SKIP_REASONS = ["lead_id_not_found", "converted_lead", "lead_contact_mismatch"] as const;
export type LeadLinkSkipReason = (typeof LEAD_LINK_SKIP_REASONS)[number];

/** The permanent failure when an older workflow answered a leadId request by email. */
export const LEAD_ID_NOT_HONOURED = "lead_id_not_honoured";

export const LEAD_LINK_LABELS: Record<LeadLinkSkipReason | typeof LEAD_ID_NOT_HONOURED, string> = {
  lead_id_not_found: "No Lead has this Id",
  converted_lead: "The Lead with this Id is converted",
  lead_contact_mismatch: "The Lead Id does not match the invitee",
  lead_id_not_honoured: "Lead Create did not use the Lead Id; nothing was linked",
};
