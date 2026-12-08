import { ACTIVITY_FIELDS, BTC_MEETING_STATUS_DETAIL, isLateAssignment, REP_NO_SHOW_LEAD_WAIT_MS } from "@/lib/no-show-rules";
import type { HeldReason, NotEvaluatedReason } from "@/lib/launch-reasons";
import { normalizeSalesforceId, toSalesforceId18 } from "@/lib/salesforce-id";
import type { LeadChange, LeadStatusResponse } from "@/server/salesforce/lead-actions";

/**
 * The rep no-show rule (spec 6.3) as pure functions, so every row is unit tested. The job
 * handlers in src/server/no-shows/jobs.ts load the state, call these and record the answer.
 *
 * The rule prefers "not evaluated" over a doubtful record: a rep no-show needs a Lead the rep
 * owned at the start that still says Meeting Booked, with no Status or Status Detail change by a
 * user, no conversion and no Meeting No Show stamp between the start and the due time (30 minutes
 * after the scheduled end). Only changes inside that window count, so a late check gives the same
 * answer as one on time.
 *
 * Evidence holds picklist values, times, actors and counts only: never contact details or
 * Salesforce Ids (Owner rows keep no values).
 */

export const LEAD_FIELD = {
  status: "Status",
  statusDetail: "csbs__Status_Detail__c",
  converted: "leadConverted",
  owner: "Owner",
} as const;

/** Meeting_booked_time__c may differ from the booking's start by this much (rule row 5). */
export const MEETING_TIME_TOLERANCE_MS = 2 * 60_000;

/** Evidence entries for the history rows of the window. */
const MAX_EVIDENCE_CHANGES = 20;

/** Fields whose old and new values are picklist values or flags, kept in the evidence. */
const VALUE_FIELDS: ReadonlySet<string> = new Set([LEAD_FIELD.status, LEAD_FIELD.statusDetail, LEAD_FIELD.converted]);

/** A value that looks like a Salesforce Id; never kept in the evidence. */
const SALESFORCE_ID_LIKE = /^[A-Za-z0-9]{3}[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

export type EvidenceChange = {
  field: string;
  at: string;
  actor: "user" | "integration";
  oldValue: string | null;
  newValue: string | null;
};

export type LeadEvidence = {
  status: string | null;
  statusDetail: string | null;
  isConverted: boolean;
  repResolved: boolean;
  /** The rep was sent with an admin-set Salesforce user override. */
  repOverride: boolean;
  ownerAtStartMatches: boolean;
  /** False when the Owner history rows disagree with n8n's owner at the start. */
  ownerHistoryConsistent: boolean;
  meetingBookedTime: string | null;
  noShowStampedAt: string | null;
  lastStatusChangeAt: string | null;
  lastStatusDetailChangeAt: string | null;
  otherRecords: { openLeads: number; contacts: number } | null;
  truncated: boolean;
  /** History rows inside the window, oldest first (at most 20). */
  changes: EvidenceChange[];
  /** The change that decided a "held" outcome. */
  decidingChange?: { field: string; at: string; actor: "user" | "integration" };
};

export type RepNoShowDecision =
  | { outcome: "rep_no_show"; reason: null; evidence: LeadEvidence }
  | { outcome: "held"; reason: HeldReason; evidence: LeadEvidence }
  | { outcome: "not_evaluated"; reason: NotEvaluatedReason; evidence: LeadEvidence };

export type RepNoShowDecisionInput = {
  /** The booking's start. */
  start: Date;
  /** The check's due time: the scheduled end plus 30 minutes. */
  due: Date;
  /** The rep as sent to n8n. */
  rep: { sfUserId: string | null };
  response: LeadStatusResponse;
  /** Fields whose change by a user counts as activity (ACTIVITY_FIELDS; Q1). */
  activityFields?: readonly string[];
};

const ms = (iso: string | null | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** The 18-character form of a 15- or 18-character Id (any prefix), for comparisons. */
function id18(value: string | null | undefined): string | null {
  if (!value || !/^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/.test(value)) return null;
  return toSalesforceId18(value);
}

function safeValue(field: string, value: string | null): string | null {
  if (!VALUE_FIELDS.has(field) || value === null) return null;
  return SALESFORCE_ID_LIKE.test(value) && value.startsWith("00") ? null : value;
}

/**
 * The owner just before the first Owner change at or after the start: the old value of the
 * earliest Owner row in the window's history, else the owner n8n reports. When both exist and
 * differ, the history is inconsistent.
 */
function ownerAtStart(response: LeadStatusResponse, windowStart: number): { id: string | null; consistent: boolean } {
  const reported = id18(response.owner.atStart);
  const owners = (response.changes ?? [])
    .filter((c) => c.field === LEAD_FIELD.owner && (ms(c.at) ?? -Infinity) >= windowStart)
    .sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0));
  const rewound = owners.length ? id18(owners[0].oldValue) : null;
  if (rewound && reported && rewound !== reported) return { id: null, consistent: false };
  return { id: rewound ?? reported, consistent: true };
}

export function decideRepNoShow(input: RepNoShowDecisionInput): RepNoShowDecision {
  const { response } = input;
  const activity = new Set(input.activityFields ?? ACTIVITY_FIELDS);
  // n8n's `since` is the start floored to the second; the window starts there.
  const windowStart = Math.floor(input.start.getTime() / 1000) * 1000;
  const windowEnd = input.due.getTime();
  const inWindow = (iso: string | null | undefined) => {
    const t = ms(iso);
    return t !== null && t >= windowStart && t <= windowEnd;
  };

  const lead = response.lead;
  const changes: LeadChange[] = [...(response.changes ?? [])].sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0));
  const windowChanges = changes.filter((c) => inWindow(c.at));
  const repIds = new Set(response.rep.userIds.map((id) => id18(id)).filter((id): id is string => !!id));
  const owner = ownerAtStart(response, windowStart);

  const evidence: LeadEvidence = {
    status: lead?.status ?? null,
    statusDetail: lead?.statusDetail ?? null,
    isConverted: lead?.isConverted ?? false,
    repResolved: response.rep.resolved && repIds.size > 0,
    repOverride: !!input.rep.sfUserId,
    ownerAtStartMatches: !!owner.id && repIds.has(owner.id),
    ownerHistoryConsistent: owner.consistent,
    meetingBookedTime: lead?.meetingBookedTime ?? null,
    noShowStampedAt: lead?.noShowStampedAt ?? null,
    lastStatusChangeAt: lead?.lastStatusChangeAt ?? null,
    lastStatusDetailChangeAt: lead?.lastStatusDetailChangeAt ?? null,
    otherRecords: response.otherRecords,
    truncated: response.truncated,
    changes: windowChanges.slice(0, MAX_EVIDENCE_CHANGES).map((c) => ({
      field: c.field,
      at: c.at,
      actor: c.actor,
      oldValue: safeValue(c.field, c.oldValue),
      newValue: safeValue(c.field, c.newValue),
    })),
  };

  const notEvaluated = (reason: NotEvaluatedReason): RepNoShowDecision => ({ outcome: "not_evaluated", reason, evidence });
  const held = (reason: HeldReason, by?: LeadChange): RepNoShowDecision => ({
    outcome: "held",
    reason,
    evidence: by ? { ...evidence, decidingChange: { field: by.field, at: by.at, actor: by.actor } } : evidence,
  });
  const userChange = (field: string) => windowChanges.find((c) => c.field === field && c.actor === "user");

  // 1. Deleted or merged.
  if (response.status === "not_found") return notEvaluated("lead_not_found");
  if (lead?.merged) return notEvaluated("lead_merged");
  if (lead?.isDeleted) return notEvaluated("lead_not_found");
  // 2. History that cannot be trusted (the schema turns missing or malformed safety fields into
  // truncated history). Any other status is not a usable answer either.
  if (response.status !== "ok" || response.truncated || !lead || !response.changes) return notEvaluated("history_unavailable");
  // 3. No Salesforce user for the rep.
  if (!evidence.repResolved) return notEvaluated("rep_not_in_salesforce");
  // 4. The rep owned the Lead at the start.
  if (!owner.consistent) return notEvaluated("history_unavailable");
  if (!evidence.ownerAtStartMatches) return notEvaluated("lead_owned_by_other");
  // 5. The Lead is booked for this meeting.
  const booked = ms(lead.meetingBookedTime);
  if (booked !== null && Math.abs(booked - input.start.getTime()) > MEETING_TIME_TOLERANCE_MS) return notEvaluated("lead_meeting_time_differs");
  // 6 and 7. Conversion is never a rep no-show.
  const converted = windowChanges.find((c) => c.field === LEAD_FIELD.converted);
  if (converted) return held("converted", converted);
  if (lead.isConverted) return notEvaluated("converted_outside_window");
  // 8 and 9. Activity by a user.
  if (activity.has(LEAD_FIELD.status)) {
    const c = userChange(LEAD_FIELD.status);
    if (c) return held("status_changed", c);
  }
  const statusDetailRule = activity.has(LEAD_FIELD.statusDetail);
  if (statusDetailRule) {
    const c = userChange(LEAD_FIELD.statusDetail);
    if (c) return held("status_detail_changed", c);
  }
  // 10. The Meeting No Show stamp (part of the Status Detail rule, Q1).
  if (statusDetailRule && inWindow(lead.noShowStampedAt)) return held("no_show_stamped");
  // 11. A last-change time in the window that the history does not explain.
  const hasRow = (field: string) => windowChanges.some((c) => c.field === field);
  if ((inWindow(lead.lastStatusChangeAt) && !hasRow(LEAD_FIELD.status)) || (inWindow(lead.lastStatusDetailChangeAt) && !hasRow(LEAD_FIELD.statusDetail))) {
    return notEvaluated("history_unavailable");
  }
  // 12. The Lead still says Meeting Booked.
  if ((lead.statusDetail ?? "").trim() !== BTC_MEETING_STATUS_DETAIL) return notEvaluated("changed_before_start");
  // 13. Other records with the merchant's email.
  if (!response.otherRecords) return notEvaluated("history_unavailable");
  if (response.otherRecords.openLeads + response.otherRecords.contacts > 0) return notEvaluated("multiple_records");
  // 14.
  return { outcome: "rep_no_show", reason: null, evidence };
}

// ---------------------------------------------------------------------------
// Preconditions (handler steps 2 to 9), checked before n8n is asked and again,
// under the booking lock, before the answer is recorded.
// ---------------------------------------------------------------------------

export type CheckBookingState = {
  /** The effective REP_NO_SHOW_MODE. */
  mode: "off" | "record" | "notify";
  booking: {
    status: "confirmed" | "flagged" | "cancelled" | "rescheduled";
    startAt: Date;
    endAt: Date;
    createdAt: Date;
    cancelledAt: Date | null;
    /** app.bookings.cancelled_by: invitee, host or system. */
    cancelledBy: string | null;
    flaggedReason: string | null;
  };
  /** An active merchant no-show mark. */
  merchantNoShow: boolean;
  /**
   * The primary host row with reassigned_at null (the rep a check charges). `active` is false
   * once the booking is cancelled; such a row still names the rep for the report.
   */
  primary: {
    userId: string;
    active: boolean;
    assignedAt: Date | null;
    assignment: string | null;
    hasOutlookEvent: boolean;
  } | null;
};

export type FlagCategory = "reassignment_needed" | "outlook_deleted" | "outlook_moved" | "other";

export type BookingPrecheck =
  | {
      kind: "final";
      outcome: "not_evaluated";
      reason: NotEvaluatedReason;
      repUserId: string | null;
      evidence: Record<string, unknown>;
    }
  | { kind: "final"; outcome: "merchant_no_show"; reason: null; repUserId: string | null; evidence: Record<string, unknown> }
  /** The booking can be checked against the Lead for this rep. */
  | { kind: "rep"; repUserId: string; evidence: { assignment: string | null } };

/** The category of a flagged booking's reason, as the app writes them. */
export function flagCategory(reason: string | null): FlagCategory {
  const r = reason ?? "";
  if (r.startsWith("Reassignment needed")) return "reassignment_needed";
  if (r.startsWith("The event was deleted from the host's Outlook calendar")) return "outlook_deleted";
  if (r.startsWith("The event was moved in the host's Outlook calendar")) return "outlook_moved";
  return "other";
}

/** Handler steps 2 to 8 of spec 6.3: the booking's state and its primary host. */
export function precheckBooking(s: CheckBookingState): BookingPrecheck {
  const b = s.booking;
  const repUserId = s.primary?.userId ?? null;
  const notEvaluated = (reason: NotEvaluatedReason, evidence: Record<string, unknown> = {}): BookingPrecheck => ({
    kind: "final",
    outcome: "not_evaluated",
    reason,
    repUserId,
    evidence,
  });

  // 2.
  if (s.mode === "off") return notEvaluated("mode_off");
  // 3. The new booking of a reschedule has its own check.
  if (b.status === "rescheduled") return notEvaluated("booking_not_live");
  if (b.status === "cancelled") {
    if (!b.cancelledAt || b.cancelledAt.getTime() < b.startAt.getTime()) return notEvaluated("booking_not_live");
    return notEvaluated("cancelled_after_start", { cancelledByKind: b.cancelledBy, cancelledAt: b.cancelledAt.toISOString() });
  }
  // 4. Only confirmed bookings can be charged.
  if (b.status === "flagged") return notEvaluated("flagged", { flagCategory: flagCategory(b.flaggedReason) });
  // 5.
  if (s.merchantNoShow) return { kind: "final", outcome: "merchant_no_show", reason: null, repUserId, evidence: {} };
  // 6.
  const p = s.primary;
  if (!p || !p.active) return notEvaluated("no_host");
  // 7.
  const assignment = { assignment: p.assignment, assignedAt: p.assignedAt?.toISOString() ?? null };
  if (p.assignment === "swap_forced") return notEvaluated("forced_assignment", assignment);
  if (isLateAssignment({ assignedAt: p.assignedAt, bookingCreatedAt: b.createdAt, startAt: b.startAt })) return notEvaluated("late_assignment", assignment);
  // 8.
  if (!p.hasOutlookEvent) return notEvaluated("outlook_event_missing");
  return { kind: "rep", repUserId: p.userId, evidence: { assignment: p.assignment } };
}

export type LeadState = {
  sfLeadId: string | null;
  sfLeadStatus: string | null;
  /** A sf_lead_create job of the booking is pending, failed (in backoff) or running. */
  leadJobOpen: boolean;
  now: Date;
  dueAt: Date;
};

export type LeadReadiness =
  | { kind: "evaluate"; leadId: string }
  | { kind: "defer"; seconds: number }
  | { kind: "final"; reason: "no_lead" | "lead_pending" };

/** While a lead job is open, the check waits this long between looks. */
export const LEAD_DEFER_SECONDS = 15 * 60;

/**
 * Handler step 9: only a Lead that Lead Create confirmed (created or updated) is evaluated. An
 * open lead job is waited for until 24 hours after the due time.
 */
export function leadReadiness(s: LeadState): LeadReadiness {
  const leadId = normalizeSalesforceId(s.sfLeadId, "00Q");
  if (leadId && (s.sfLeadStatus === "created" || s.sfLeadStatus === "updated")) return { kind: "evaluate", leadId };
  if (s.leadJobOpen) {
    if (s.now.getTime() < s.dueAt.getTime() + REP_NO_SHOW_LEAD_WAIT_MS) return { kind: "defer", seconds: LEAD_DEFER_SECONDS };
    return { kind: "final", reason: "lead_pending" };
  }
  return { kind: "final", reason: s.sfLeadStatus === "pending" ? "lead_pending" : "no_lead" };
}

// ---------------------------------------------------------------------------
// Follow-up read (spec 6.7)
// ---------------------------------------------------------------------------

export type LateAction = { at: string; field: string; actor: "user" | "integration" };

/**
 * The first change by a user after the due time of Status, Status Detail (ACTIVITY_FIELDS) or
 * the conversion, or null. Owner changes are not an action on the meeting.
 */
export function firstLateAction(changes: readonly LeadChange[] | null | undefined, due: Date, activityFields: readonly string[] = ACTIVITY_FIELDS): LateAction | null {
  const fields = new Set<string>([...activityFields, LEAD_FIELD.converted]);
  const late = (changes ?? [])
    .filter((c) => c.actor === "user" && fields.has(c.field) && (ms(c.at) ?? -Infinity) > due.getTime())
    .sort((a, b) => (ms(a.at) ?? 0) - (ms(b.at) ?? 0));
  return late.length ? { at: late[0].at, field: late[0].field, actor: late[0].actor } : null;
}
