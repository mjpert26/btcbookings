import type { SfSettingsRow } from "@/server/salesforce/settings";

/**
 * Partner notification emails (docs/partner-extras.md). Decides, from the lead outcome n8n
 * reported, which partner emails a booking gets. Pure: the caller records the outcome and
 * enqueues the chosen emails in the same transaction.
 */

export const PARTNER_EMAIL_TEMPLATES = [
  "partner_lead_created",
  "partner_duplicate_lead_recent",
  "partner_duplicate_lead_stale",
  "partner_duplicate_opp_recent",
  "partner_duplicate_opp_stale",
] as const;
export type PartnerEmailTemplate = (typeof PARTNER_EMAIL_TEMPLATES)[number];

/** Result of the n8n partner duplicate check (response field partnerCheck). */
export type PartnerCheck = {
  kind: "lead_recent" | "lead_stale" | "opp_recent" | "opp_stale" | "none" | "unavailable";
  recordType?: "lead" | "opportunity" | null;
  recordId?: string | null;
  noteDays?: number | null;
  matchedBy?: "email" | "phone" | null;
};

export type PartnerEmailFamily = "lead_created" | "duplicate";

/** One entry per enabled option: the template to send, or why nothing is sent. */
export type PartnerEmailPlan = { template?: PartnerEmailTemplate; family: PartnerEmailFamily; skipped?: string };

/** Lead outcome as n8n reported it. "existing" is a replay of "created". */
export type PartnerLeadStatus = "created" | "existing" | "updated" | "skipped" | "duplicate";

type DuplicateKind = "lead_recent" | "lead_stale" | "opp_recent" | "opp_stale";

const DUPLICATE_TEMPLATE: Record<DuplicateKind, PartnerEmailTemplate> = {
  lead_recent: "partner_duplicate_lead_recent",
  lead_stale: "partner_duplicate_lead_stale",
  opp_recent: "partner_duplicate_opp_recent",
  opp_stale: "partner_duplicate_opp_stale",
};

/**
 * The duplicate notice for a match, or the reason none is sent. "Not accepted" notices
 * (recent activity) say the record stays with its owner, which holds whatever BTC Scheduler
 * did. "Accepted" notices say the record was merged under the partner, so they are sent
 * only when BTC Scheduler put the Lead under the partner: a created Lead, or for a stale
 * Lead an updated one. An updated recent Lead keeps its owner only when it is the Lead the
 * check matched (n8n protects that Lead, D9).
 */
function duplicateDecision(kind: DuplicateKind, status: PartnerLeadStatus, check: PartnerCheck, leadId: string | null): string | null {
  const created = status === "created" || status === "existing";
  switch (kind) {
    case "lead_recent":
      if (status === "updated") return check.recordType === "lead" && !!leadId && check.recordId === leadId ? null : "reattributed";
      return null;
    case "lead_stale":
      return created || status === "updated" ? null : "not_attributed";
    case "opp_recent":
      return null;
    case "opp_stale":
      return created ? null : "not_attributed";
  }
}

/**
 * Partner emails for one lead outcome. Rules, in order:
 *   1. A cancelled booking gets none (booking_cancelled). The caller passes the status of the
 *      newest booking of the reschedule chain, so rescheduled and then cancelled counts too.
 *   2. A reschedule job gets none (reschedule); the partner was notified at the first booking.
 *   3. Meeting Booked: sent when the booking created a Lead (created or existing).
 *   4. Duplicate notice: by partnerCheck.kind and the outcome (see duplicateDecision).
 */
export function decidePartnerEmails(input: {
  settings: Pick<SfSettingsRow, "partner_notify_lead_created" | "partner_duplicate_check">;
  status: PartnerLeadStatus;
  /** As sent to n8n: after a takeover of the original booking's intent this is false. */
  isReschedule: boolean;
  leadId: string | null;
  partnerCheck: PartnerCheck | null;
  /** Status of the newest booking of the reschedule chain (latestRescheduledBooking). */
  bookingStatus: string;
}): PartnerEmailPlan[] {
  const families: PartnerEmailFamily[] = [];
  if (input.settings.partner_notify_lead_created) families.push("lead_created");
  if (input.settings.partner_duplicate_check) families.push("duplicate");
  if (input.bookingStatus === "cancelled") return families.map((family) => ({ family, skipped: "booking_cancelled" }));
  if (input.isReschedule) return families.map((family) => ({ family, skipped: "reschedule" }));

  return families.map((family): PartnerEmailPlan => {
    if (family === "lead_created") {
      return input.status === "created" || input.status === "existing"
        ? { family, template: "partner_lead_created" }
        : { family, skipped: "no_new_lead" };
    }
    const check = input.partnerCheck;
    if (!check) return { family, skipped: "no_partner_check" };
    if (check.kind === "none") return { family, skipped: "no_match" };
    if (check.kind === "unavailable") return { family, skipped: "check_unavailable" };
    const skipped = duplicateDecision(check.kind, input.status, check, input.leadId);
    return skipped ? { family, skipped } : { family, template: DUPLICATE_TEMPLATE[check.kind] };
  });
}
