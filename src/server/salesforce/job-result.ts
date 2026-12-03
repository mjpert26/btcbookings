import type { PartnerCheck, PartnerEmailFamily, PartnerEmailTemplate } from "@/server/salesforce/partner-extras";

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
