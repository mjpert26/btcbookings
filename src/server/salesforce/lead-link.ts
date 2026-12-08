import { normalizeSalesforceId } from "@/lib/salesforce-id";
import { LEAD_LINK_SKIP_REASONS, type LeadLinkSkipReason } from "@/lib/launch-reasons";

/**
 * The Salesforce Lead link of an API booking (spec 4.3, A11): which Lead Create answers a
 * request with a requested Lead Id (contract 2) may record. Pure; used by the sf_lead_create
 * handler (src/server/salesforce/jobs.ts).
 */

/** How Lead Create found the Lead (bookings.sf_lead_matched_by). */
export type LeadMatchedBy = "lead_id" | "email" | "created";

/** The parts of a Lead Create answer the decision reads. */
export type LeadLinkAnswer = {
  status: string;
  leadId?: string | null;
  matchedBy?: string | null;
  reason?: string | null;
};

export type LeadLinkOutcome =
  /** The requested Lead was matched by its Id and updated: record it with matchedBy lead_id. */
  | { kind: "linked"; leadId: string }
  /** Nothing was written in Salesforce: the booking ends skipped with this reason. */
  | { kind: "skipped"; reason: LeadLinkSkipReason }
  /** An error answer: the usual error handling applies (retry or permanent failure). */
  | { kind: "error" }
  /** The workflow did not use the Id (an older copy answering by email): fail, link nothing. */
  | { kind: "not_honoured"; detail: string };

const isLeadLinkSkip = (reason: unknown): reason is LeadLinkSkipReason =>
  typeof reason === "string" && (LEAD_LINK_SKIP_REASONS as readonly string[]).includes(reason);

/**
 * Decides on the answer to a request that sent `sentLeadId` (18 characters). Accepted: an
 * update matched by the Id whose Lead is the one sent, or a skip with lead_id_not_found,
 * converted_lead or lead_contact_mismatch. Error answers keep their usual handling. Anything
 * else is not honoured. `detail` names the answer, never an Id.
 */
export function leadLinkOutcome(sentLeadId: string, answer: LeadLinkAnswer): LeadLinkOutcome {
  if (answer.status === "error") return { kind: "error" };
  if (answer.status === "skipped" && isLeadLinkSkip(answer.reason)) return { kind: "skipped", reason: answer.reason };
  if (answer.status === "updated" && answer.matchedBy === "lead_id") {
    const returned = normalizeSalesforceId(answer.leadId, "00Q");
    if (returned !== null && returned === normalizeSalesforceId(sentLeadId, "00Q")) return { kind: "linked", leadId: returned };
    return { kind: "not_honoured", detail: "Lead Create answered updated with a different Lead than the one sent" };
  }
  const how = answer.status === "skipped" ? `skipped (${typeof answer.reason === "string" ? answer.reason.slice(0, 60) : "no reason"})` : answer.status;
  const by = typeof answer.matchedBy === "string" && answer.matchedBy ? answer.matchedBy.slice(0, 20) : "missing";
  return { kind: "not_honoured", detail: `Lead Create answered ${how} with matchedBy ${by} to a request with a Lead Id` };
}

/**
 * How the Lead was matched, for an answer to a request without a Lead Id: "email" for an
 * update and "created" for a created (or replayed, "existing") Lead, when Lead Create says so.
 * Older workflows send no matchedBy; an inconsistent value is ignored.
 */
export function answerMatchedBy(answer: LeadLinkAnswer): LeadMatchedBy | null {
  if (answer.status === "updated" && answer.matchedBy === "email") return "email";
  if ((answer.status === "created" || answer.status === "existing") && answer.matchedBy === "created") return "created";
  return null;
}
