import type { PartnerCheck, PartnerEmailFamily, PartnerEmailTemplate } from "@/server/salesforce/partner-extras";
import type { SalesforceJobKind } from "@/server/jobs/kinds";
import {
  OWNER_SYNC_SKIP_LABELS,
  REP_NO_SHOW_OUTCOME_LABELS,
  REP_NO_SHOW_REASON_LABELS,
  TASK_SKIP_LABELS,
} from "@/lib/launch-reasons";

/**
 * Readable lines for an sf_lead_create job result on Admin > Salesforce jobs: why the job
 * skipped the booking, the problems n8n reported (for example a failed Skipped Converted log
 * row), what the partner duplicate check found (for a reschedule, the Lead it kept protected)
 * and the partner emails the outcome queued (docs/partner-extras.md). Salesforce ids and
 * reason codes only; the result holds no invitee data.
 */

const CHECK_LABEL: Record<PartnerCheck["kind"], string> = {
  lead_recent: "Lead with a note within 3 days",
  lead_stale: "Lead without a note within 3 days",
  opp_recent: "Opportunity with a note within 7 days",
  opp_stale: "Opportunity without a note within 7 days",
  none: "no Lead or Opportunity",
  unavailable: "check unavailable",
};

const FAMILY_LABEL: Record<PartnerEmailFamily, string> = {
  lead_created: "Meeting Booked email",
  duplicate: "Duplicate notice",
};

const TEMPLATE_LABEL: Record<PartnerEmailTemplate, string> = {
  partner_lead_created: "Meeting Booked",
  partner_duplicate_lead_recent: "Lead Not Accepted",
  partner_duplicate_lead_stale: "Lead Accepted",
  partner_duplicate_opp_recent: "Opportunity Not Accepted",
  partner_duplicate_opp_stale: "Opportunity Accepted",
};

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const record = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const label = <K extends string>(labels: Record<K, string>, v: unknown): string | null =>
  typeof v === "string" && Object.hasOwn(labels, v) ? labels[v as K] : text(v);

function checkLine(raw: unknown): string | null {
  const c = record(raw);
  const kind = label(CHECK_LABEL, c?.kind);
  if (!c || !kind) return null;
  const details = [
    text(c.recordId),
    typeof c.noteDays === "number" && Number.isFinite(c.noteDays) ? `last note ${c.noteDays} days ago` : null,
    text(c.matchedBy) ? `matched by ${text(c.matchedBy)}` : null,
  ].filter(Boolean);
  return `Duplicate check: ${kind}${details.length ? ` (${details.join(", ")})` : ""}`;
}

function emailLine(raw: unknown): string | null {
  const n = record(raw);
  const family = label(FAMILY_LABEL, n?.family);
  if (!n || !family) return null;
  const template = label(TEMPLATE_LABEL, n.template);
  if (template) return `${family}: ${n.jobId ? "queued" : "already queued"} (${template})`;
  return `${family}: not sent (${text(n.skipped) ?? "no reason recorded"})`;
}

export function leadJobResultLines(result: Record<string, unknown> | null | undefined): string[] {
  if (!result) return [];
  const lines: string[] = [];
  const skipped = text(result.skipped);
  if (skipped) lines.push(`Skipped: ${skipped}`);
  const reason = text(result.reason);
  if (reason) {
    const converted = text(result.matchedConvertedId);
    lines.push(`Skipped by n8n: ${reason}${converted ? ` (converted Lead ${converted})` : ""}`);
  }
  if (Array.isArray(result.problems)) {
    for (const p of result.problems) if (text(p)) lines.push(`Problem: ${text(p)}`);
  }
  const check = checkLine(result.partnerCheck);
  if (check) lines.push(check);
  const kept = text(result.partnerProtectLeadId);
  if (kept) lines.push(`Duplicate check: kept the owner and ISO of ${kept} (protected at the first booking)`);
  if (Array.isArray(result.partnerEmails)) {
    for (const n of result.partnerEmails) {
      const line = emailLine(n);
      if (line) lines.push(line);
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Salesforce lane kinds (spec section 7; result shapes in lane-results.ts)
// ---------------------------------------------------------------------------

/** Names of the Salesforce lane job kinds on Admin > Salesforce jobs and the Admin overview. */
export const SF_JOB_KIND_LABELS: Record<SalesforceJobKind, string> = {
  sf_lead_create: "Lead create",
  sf_lead_owner_sync: "Owner sync",
  rep_no_show_check: "Rep no-show check",
  rep_no_show_followup: "Rep no-show follow-up",
  sf_rep_no_show_task: "Rep no-show Task",
};

/** A label with its code, or the code alone when the label is unknown. */
const coded = (labels: Record<string, string>, v: unknown): string | null => {
  const code = text(v);
  if (!code) return null;
  return Object.hasOwn(labels, code) ? `${labels[code]} (${code})` : code;
};

function ownerSyncLines(r: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (r.trigger === "swap") lines.push("Host change");
  if (r.trigger === "resync") lines.push(r.overrideOwnerGuard === true ? "Re-sync with the override" : "Re-sync");
  if (r.status === "updated") lines.push("Owner changed");
  if (r.status === "unchanged") lines.push("Owner already right");
  if (r.status === "skipped") lines.push(`Skipped: ${coded(OWNER_SYNC_SKIP_LABELS, r.reason) ?? "no reason recorded"}`);
  const before = text(r.previousOwnerId);
  const after = text(r.ownerId);
  if (before || after) lines.push(`Owner: ${before ?? "unknown"} → ${after ?? "unknown"}`);
  if (r.ownerApplied === false) lines.push("Salesforce changed the owner after the update");
  if (typeof r.taskMoved === "number" && r.taskMoved > 0) lines.push(`Meeting Booked Task moved: ${r.taskMoved}`);
  if (r.replayed === true) lines.push("Answer replayed by n8n");
  if (Array.isArray(r.problems)) {
    for (const p of r.problems) if (text(p)) lines.push(`Not completed in Salesforce: ${text(p)}`);
  }
  return lines;
}

function repNoShowCheckLines(r: Record<string, unknown>): string[] {
  const outcome = text(r.outcome);
  if (!outcome) return [];
  const name = Object.hasOwn(REP_NO_SHOW_OUTCOME_LABELS, outcome) ? REP_NO_SHOW_OUTCOME_LABELS[outcome as keyof typeof REP_NO_SHOW_OUTCOME_LABELS] : outcome;
  const reason = coded(REP_NO_SHOW_REASON_LABELS, r.reason);
  const lines = [reason ? `${name}: ${reason}` : name];
  if (text(r.mode)) lines.push(`Mode: ${text(r.mode)}`);
  if (typeof r.attempt === "number") lines.push(`Attempt ${r.attempt}`);
  if (text(r.noShowId)) lines.push(`Rep no-show record ${text(r.noShowId)}`);
  return lines;
}

function followupLines(r: Record<string, unknown>): string[] {
  if (!("lateAction" in r)) return [];
  const a = record(r.lateAction);
  if (!a) return r.lateAction === null ? ["No late change"] : [];
  const who = a.actor === "integration" ? "the integration" : "a user";
  return [`Late change: ${text(a.field) ?? "a field"} by ${who} at ${text(a.at) ?? "an unknown time"}`];
}

const TASK_STATUS: Record<string, string> = { created: "Created", existing: "Already in Salesforce", cleared: "Cleared" };

function taskLines(r: Record<string, unknown>): string[] {
  const lines: string[] = [];
  if (r.action === "create") lines.push("Create the Task");
  if (r.action === "clear") lines.push("Clear the Task");
  const status = text(r.status);
  if (status === "skipped") lines.push(`Skipped: ${coded(TASK_SKIP_LABELS, r.reason) ?? "no reason recorded"}`);
  else if (status && TASK_STATUS[status]) lines.push(TASK_STATUS[status]);
  if (text(r.taskId)) lines.push(`Task ${text(r.taskId)}`);
  return lines;
}

/**
 * Readable lines for the result of any Salesforce lane job. Ids and reason codes only (the
 * results hold no names or merchant data); missing or malformed fields are left out.
 */
export function laneJobResultLines(kind: string, result: Record<string, unknown> | null | undefined): string[] {
  const r = record(result);
  if (!r) return [];
  switch (kind) {
    case "sf_lead_create":
      return leadJobResultLines(r);
    case "sf_lead_owner_sync":
      return ownerSyncLines(r);
    case "rep_no_show_check":
      return repNoShowCheckLines(r);
    case "rep_no_show_followup":
      return followupLines(r);
    case "sf_rep_no_show_task":
      return taskLines(r);
    default:
      return [];
  }
}
