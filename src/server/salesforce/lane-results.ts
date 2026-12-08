import type { HeldReason, NotEvaluatedReason, OwnerSyncSkipReason, RepNoShowOutcome, TaskSkipReason } from "@/lib/launch-reasons";

/**
 * Shapes of app.jobs.result for the new Salesforce lane kinds. The handlers (work packages F
 * and I) write them; Admin > Salesforce jobs, the Admin overview and the booking page's
 * Salesforce card (work package F) read them. Ids and reason codes only; never names, emails
 * or merchant data. Readers must tolerate missing fields (older results, failed jobs).
 */

/** sf_lead_owner_sync (spec 3.3 step 10). Salesforce Ids stay here, not in the audit entry. */
export type OwnerSyncJobResult = {
  trigger: "swap" | "resync";
  requestId: string;
  status: "updated" | "unchanged" | "skipped";
  reason: OwnerSyncSkipReason | null;
  /** BTC user id of the primary host the Lead was synced to. */
  targetUserId: string | null;
  /** n8n read the owner back after the PATCH (false: a flow re-routed the Lead). */
  ownerApplied: boolean | null;
  taskMoved: number;
  previousOwnerId: string | null;
  ownerId: string | null;
  overrideOwnerGuard: boolean;
  replayed: boolean;
};

/** rep_no_show_check (spec 6.3 step 12). */
export type RepNoShowCheckJobResult = {
  checkId: string;
  attempt: number;
  outcome: Exclude<RepNoShowOutcome, "pending">;
  reason: HeldReason | NotEvaluatedReason | null;
  mode: "off" | "record" | "notify";
  /** booking_no_shows.id when the outcome is rep_no_show. */
  noShowId: string | null;
};

/** rep_no_show_followup (spec 6.7). */
export type RepNoShowFollowupJobResult = {
  checkId: string;
  lateAction: { at: string; field: string; actor: "user" | "integration" } | null;
};

/** sf_rep_no_show_task (spec 6.4 and 6.5). */
export type RepNoShowTaskJobResult = {
  action: "create" | "clear";
  noShowId: string;
  status: "created" | "existing" | "cleared" | "skipped";
  reason: TaskSkipReason | null;
  taskId: string | null;
  replayed: boolean;
};
