import type { Db } from "@/server/db/client";
import { normalizeSalesforceId } from "@/lib/salesforce-id";
import { LEAD_ID_NOT_HONOURED, LEAD_LINK_LABELS, LEAD_LINK_SKIP_REASONS, type LeadLinkSkipReason } from "@/lib/launch-reasons";

/**
 * The Salesforce Lead link of an API booking (spec 4.3, A11): which Lead Create answers a
 * request with a requested Lead Id (contract 2) may record (used by the sf_lead_create handler,
 * src/server/salesforce/jobs.ts), and the lines the admin-only Salesforce card of the booking
 * page shows about it (LeadLinkLines.tsx).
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

// ---------------------------------------------------------------------------
// Salesforce card (admins only)
// ---------------------------------------------------------------------------

/** What the Salesforce card shows about the Lead link of one booking. */
export type LeadLinkInfo = {
  /** bookings.sf_lead_id_requested. */
  requestedLeadId: string | null;
  /** bookings.sf_lead_matched_by. */
  matchedBy: string | null;
  /** result.leadLink of the booking's newest sf_lead_create job: a skip reason or lead_id_not_honoured. */
  leadLink: string | null;
};

export type LeadLinkLine = { key: string; text: string; tone: "muted" | "warning"; mono?: boolean };

const MATCHED_BY_TEXT: Record<LeadMatchedBy, string> = {
  lead_id: "Matched by the requested Lead Id",
  email: "Matched by the invitee's email",
  created: "A new Lead was created",
};

/** The card's lines, in order: the requested Lead, how the Lead was matched, why a match was not made. */
export function leadLinkLines(info: LeadLinkInfo): LeadLinkLine[] {
  const lines: LeadLinkLine[] = [];
  if (info.requestedLeadId) lines.push({ key: "requested", text: `Requested Lead ${info.requestedLeadId}`, tone: "muted", mono: true });
  if (info.matchedBy && Object.hasOwn(MATCHED_BY_TEXT, info.matchedBy)) {
    lines.push({ key: "matched", text: MATCHED_BY_TEXT[info.matchedBy as LeadMatchedBy], tone: "muted" });
  }
  if (info.leadLink && Object.hasOwn(LEAD_LINK_LABELS, info.leadLink)) {
    lines.push({ key: "reason", text: LEAD_LINK_LABELS[info.leadLink as LeadLinkSkipReason | typeof LEAD_ID_NOT_HONOURED], tone: "warning" });
  }
  return lines;
}

/**
 * The Lead link of a booking, read on `db`: an admin's transaction (app.jobs is admin-only
 * under row-level security). Null when the booking is not readable.
 */
export async function loadLeadLink(db: Db, bookingId: string): Promise<LeadLinkInfo | null> {
  const [row] = await db<{ requested: string | null; matched_by: string | null; lead_link: string | null }[]>`
    select b.sf_lead_id_requested as requested, b.sf_lead_matched_by as matched_by,
           (select j.result ->> 'leadLink' from app.jobs j
            where j.kind = 'sf_lead_create' and j.booking_id = b.id
            order by j.created_at desc, j.id desc limit 1) as lead_link
    from app.bookings b where b.id = ${bookingId}
  `;
  return row ? { requestedLeadId: row.requested, matchedBy: row.matched_by, leadLink: row.lead_link } : null;
}
