import { normalizeSalesforceId } from "@/lib/salesforce-id";
import {
  leadActionKey,
  soqlDateTime,
  type ClearTaskRequest,
  type CreateTaskRequest,
  type LeadStatusRequest,
  type SfUserRef,
} from "@/server/salesforce/lead-actions";

/**
 * Request bodies of the rep no-show jobs for the n8n workflow "BTC Scheduler - SF Lead Actions"
 * (spec 8.4 and 8.5): lead_status for the check and the follow-up read, create_task and
 * clear_task for the Salesforce Task. They carry Salesforce Ids (18 characters), UTC times and
 * the rep's email only, never merchant data. postLeadAction() checks them again with the strict
 * request schema before anything is sent.
 */

function leadId18(raw: string): string {
  const id = normalizeSalesforceId(raw, "00Q");
  if (!id) throw new Error("A rep no-show request needs a Lead Id (00Q)");
  return id;
}

/** The rep as n8n resolves them: the email, and the admin-set override when it is a user Id. */
function userRef(rep: SfUserRef): SfUserRef {
  return { email: rep.email.trim().toLowerCase(), sfUserId: normalizeSalesforceId(rep.sfUserId, "005") };
}

const envelope = (bookingId: string, leadId: string, idempotencyKey: string) =>
  ({ source: "btc-scheduler", contract: 1, idempotencyKey, bookingId, leadId: leadId18(leadId) }) as const;

/**
 * lead_status for the check of `attempt` (key `<booking>:rep_no_show_check:<attempt>`) or the
 * follow-up read of `checkId` (key `<booking>:rep_no_show_followup:<checkId>`). `since` is the
 * meeting start floored to the second.
 */
export function leadStatusRequest(
  p: { bookingId: string; leadId: string; start: Date; rep: SfUserRef } & ({ attempt: number } | { checkId: string }),
): LeadStatusRequest {
  const key = "attempt" in p ? leadActionKey.leadStatus(p.bookingId, p.attempt) : leadActionKey.followupStatus(p.bookingId, p.checkId);
  return { ...envelope(p.bookingId, p.leadId, key), action: "lead_status", since: soqlDateTime(p.start), rep: userRef(p.rep) };
}

/** create_task for a notify-mode rep no-show. `timezone` is the rep's zone (the Task's date). */
export function createTaskRequest(p: {
  bookingId: string;
  leadId: string;
  noShowId: string;
  owner: SfUserRef;
  start: Date;
  end: Date;
  timezone: string;
}): CreateTaskRequest {
  return {
    ...envelope(p.bookingId, p.leadId, leadActionKey.createTask(p.bookingId, p.noShowId)),
    action: "create_task",
    kind: "rep_no_show",
    owner: userRef(p.owner),
    meeting: { startUtc: soqlDateTime(p.start), endUtc: soqlDateTime(p.end), timezone: p.timezone },
  };
}

/** clear_task for a cleared notify-mode rep no-show whose Task was written. */
export function clearTaskRequest(p: { bookingId: string; leadId: string; noShowId: string; taskId: string }): ClearTaskRequest {
  const taskId = normalizeSalesforceId(p.taskId, "00T");
  if (!taskId) throw new Error("A clear_task request needs a Task Id (00T)");
  return {
    ...envelope(p.bookingId, p.leadId, leadActionKey.clearTask(p.bookingId, p.noShowId)),
    action: "clear_task",
    kind: "rep_no_show",
    taskId,
  };
}
