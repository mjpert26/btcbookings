import "server-only";
import type { Tx } from "@/server/db/client";
import type { Role } from "@/lib/permissions";
import { formatDateTime } from "@/lib/format";
import { TASK_SKIP_LABELS, type TaskSkipReason } from "@/lib/launch-reasons";
import { loadBookingNoShows, type RepNoShowSummary } from "@/server/no-shows/summary";

/**
 * What the booking page shows of a rep no-show (spec 6.5 and 6.6). The loaders read under the
 * viewer's row-level security, so record-mode rows reach admins and managers only, and the check
 * row and the Task jobs reach admins only on the Salesforce card (managers can read check rows,
 * but the card is admin-only). Nothing here returns Salesforce Ids or merchant details.
 */

export type RepNoShowPanelView = {
  noShowId: string;
  repName: string;
  title: string;
  recordedAt: string;
  /** A record-mode ("shadow") row, visible to admins and managers only. */
  shadow: boolean;
  /** The dispute raised by a merchant mark: admins, managers and the rep see it. */
  dispute: { at: string; open: boolean; closedAt: string | null } | null;
  cleared: { at: string; byName: string | null; reason: string | null } | null;
  canClear: boolean;
  canKeep: boolean;
};

export function repNoShowPanelView(rep: RepNoShowSummary, viewer: { id: string; role: Role }): RepNoShowPanelView {
  const isAdmin = viewer.role === "admin";
  const seesDispute = isAdmin || viewer.role === "manager" || viewer.id === rep.user.id;
  const open = !!rep.disputedAt && !rep.disputeClosedAt;
  return {
    noShowId: rep.id,
    repName: rep.user.name,
    title: `Rep no-show recorded for ${rep.user.name}`,
    recordedAt: rep.recordedAt,
    shadow: rep.mode === "record",
    dispute: seesDispute && rep.disputedAt ? { at: rep.disputedAt, open, closedAt: rep.disputeClosedAt } : null,
    cleared: rep.cleared ? { at: rep.cleared.at, byName: rep.cleared.by?.name ?? null, reason: rep.cleared.reason } : null,
    canClear: isAdmin && !rep.cleared,
    canKeep: isAdmin && !rep.cleared && open,
  };
}

/** The booking's rep no-show as the viewer may see it, or null. */
export async function loadRepNoShowPanel(tx: Tx, bookingId: string, viewer: { id: string; role: Role }): Promise<RepNoShowPanelView | null> {
  const rep = (await loadBookingNoShows(tx, [bookingId])).get(bookingId)?.noShows.rep ?? null;
  return rep ? repNoShowPanelView(rep, viewer) : null;
}

// ---------------------------------------------------------------------------
// Admin-only lines of the Salesforce card
// ---------------------------------------------------------------------------

const FIELD_LABELS: Record<string, string> = {
  Status: "Status",
  csbs__Status_Detail__c: "Status Detail",
  leadConverted: "Conversion",
  Owner: "Owner",
};

const FLAG_LABELS: Record<string, string> = {
  reassignment_needed: "reassignment needed",
  outlook_deleted: "the Outlook event was deleted",
  outlook_moved: "the Outlook event was moved",
  other: "other",
};

const ID_LIKE = /\b00[5QGT][A-Za-z0-9]{12}([A-Za-z0-9]{3})?\b/;

const text = (v: unknown): string | null => (typeof v === "string" && v.trim() && !ID_LIKE.test(v) ? v.trim() : null);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const actorWord = (a: unknown) => (a === "integration" ? "an integration" : "a user");

function changeLine(prefix: string, c: unknown, zone: string): string | null {
  if (!c || typeof c !== "object") return null;
  const { field, at, actor } = c as { field?: unknown; at?: unknown; actor?: unknown };
  if (typeof field !== "string" || typeof at !== "string") return null;
  return `${prefix}: ${FIELD_LABELS[field] ?? "a Lead field"} by ${actorWord(actor)} on ${formatDateTime(at, zone)}`;
}

/** Plain-English lines of a check's evidence for admins; picklist values and times only. */
export function checkEvidenceSummary(evidence: Record<string, unknown>, zone: string): string[] {
  const lines: string[] = [];
  const status = text(evidence.status);
  const detail = text(evidence.statusDetail);
  if (status || detail) lines.push(`Lead: ${status ?? "no Status"} / ${detail ?? "no Status Detail"}`);
  if (evidence.ownerAtStartMatches === true) lines.push("The rep owned the Lead at the start");
  if (evidence.ownerAtStartMatches === false) lines.push("Someone else owned the Lead at the start");
  if (Array.isArray(evidence.changes)) {
    const byUser = evidence.changes.filter((c) => (c as { actor?: unknown })?.actor === "user").length;
    lines.push(`Changes in the window: ${evidence.changes.length} (${byUser} by a user)`);
  }
  const deciding = changeLine("Deciding change", evidence.decidingChange, zone);
  if (deciding) lines.push(deciding);
  const other = evidence.otherRecords as { openLeads?: unknown; contacts?: unknown } | null | undefined;
  if (other && typeof other.openLeads === "number" && typeof other.contacts === "number" && other.openLeads + other.contacts > 0) {
    lines.push(`Other records with the merchant's email: ${plural(other.openLeads, "open Lead", "open Leads")}, ${plural(other.contacts, "Contact", "Contacts")}`);
  }
  if (evidence.repTimeOff === true) lines.push("The rep had time off over the meeting");
  if (evidence.assignment === "swap") lines.push("Assigned by a host change");
  if (evidence.assignment === "swap_forced") lines.push("Assigned with Assign anyway");
  if (typeof evidence.flagCategory === "string") lines.push(`Flag: ${FLAG_LABELS[evidence.flagCategory] ?? "other"}`);
  if (typeof evidence.cancelledAt === "string") {
    const who = typeof evidence.cancelledByKind === "string" ? `the ${evidence.cancelledByKind}` : "someone";
    lines.push(`Cancelled by ${who} on ${formatDateTime(evidence.cancelledAt, zone)}`);
  }
  if ("lateAction" in evidence) {
    const late = changeLine("Late action", evidence.lateAction, zone);
    lines.push(late ?? (evidence.lateActionUnavailable ? "Late action: the Lead's history could not be read" : "No late action after the window"));
  }
  return lines;
}

export type TaskJob = { action: string; status: string; result: Record<string, unknown> | null };

function skipLabel(result: Record<string, unknown> | null): string {
  const reason = result?.reason;
  return typeof reason === "string" && reason in TASK_SKIP_LABELS ? TASK_SKIP_LABELS[reason as TaskSkipReason] : "no reason given";
}

/** The Salesforce Task's state from its create and clear jobs, or null when there are none. */
export function taskStatusLine(jobs: readonly TaskJob[]): string | null {
  const create = jobs.find((j) => j.action === "create");
  const clear = jobs.find((j) => j.action === "clear");
  if (!create && !clear) return null;
  let written = false;
  let line: string;
  if (!create) {
    line = "Not written";
  } else if (create.status === "pending" || create.status === "running") {
    line = "Waiting to be written";
  } else if (create.status === "failed") {
    line = "Retrying; Salesforce or n8n did not answer";
  } else if (create.status === "dead") {
    line = "Could not be written; retry it from Admin > Salesforce jobs";
  } else if (create.result?.status === "created" || create.result?.status === "existing") {
    written = true;
    line = "Written on the Lead";
  } else {
    line = `Not written: ${skipLabel(create.result)}`;
  }
  if (!clear || !written) return line;
  if (clear.status === "succeeded") {
    return clear.result?.status === "cleared" ? "Marked cleared on the Lead" : `${line}; not marked cleared: ${skipLabel(clear.result)}`;
  }
  if (clear.status === "dead") return `${line}; could not be marked cleared, retry it from Admin > Salesforce jobs`;
  return `${line}; waiting to be marked cleared`;
}

export type RepNoShowCheckView = {
  attempt: number;
  outcome: string;
  reason: string | null;
  mode: string | null;
  dueAt: string;
  checkedAt: string | null;
  evidence: Record<string, unknown>;
  task: string | null;
};

/**
 * The booking's latest rep no-show check and its Task status, for the admin-only Salesforce card.
 * Check rows are readable by managers and admins; the Task jobs (app.sf_jobs) by admins only.
 */
export async function loadRepNoShowCheckView(tx: Tx, bookingId: string): Promise<RepNoShowCheckView | null> {
  const [c] = await tx<{ attempt: number; outcome: string; reason: string | null; mode: string | null; due_at: Date; checked_at: Date | null; evidence: Record<string, unknown> }[]>`
    select attempt, outcome, reason, mode, due_at, checked_at, evidence
    from app.rep_no_show_checks
    where booking_id = ${bookingId}
    order by attempt desc
    limit 1
  `;
  if (!c) return null;
  const jobs = await tx<TaskJob[]>`
    select payload ->> 'action' as action, status::text as status, result
    from app.sf_jobs
    where booking_id = ${bookingId} and kind = 'sf_rep_no_show_task'
    order by created_at desc
  `;
  return {
    attempt: c.attempt,
    outcome: c.outcome,
    reason: c.reason,
    mode: c.mode,
    dueAt: c.due_at.toISOString(),
    checkedAt: c.checked_at?.toISOString() ?? null,
    evidence: c.evidence ?? {},
    task: taskStatusLine(jobs),
  };
}
