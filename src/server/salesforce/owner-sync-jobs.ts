import "server-only";
import { z } from "zod";
import type { Db } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";
import { getEffectiveSfSettings } from "@/server/salesforce/settings";
import { assertAdminReadable, launchSwitchesIn } from "@/server/settings/switches";
import type { SalesforceOwnerEnqueue } from "@/lib/host-swap";

/**
 * Enqueuing the Salesforce Lead owner sync (spec 3.1 and 3.6). The handler is
 * src/server/salesforce/owner-sync.ts; it re-reads every condition when it runs.
 *
 * Job keys (unique per kind):
 *   swap    <bookingId>:sf_owner:<swapId>
 *   resync  <bookingId>:sf_owner:resync:<resyncId>
 */

export const OWNER_SYNC_JOB_KIND = "sf_lead_owner_sync";

export type OwnerSyncPayload = JobPayloads["sf_lead_owner_sync"];

export const ownerSyncPayloadSchema = z.object({
  bookingId: z.uuid(),
  trigger: z.enum(["swap", "resync"]),
  requestId: z.uuid(),
  overrideOwnerGuard: z.boolean().optional(),
});

export function ownerSyncJobKey(p: Pick<OwnerSyncPayload, "bookingId" | "trigger" | "requestId">): string {
  return p.trigger === "resync" ? `${p.bookingId}:sf_owner:resync:${p.requestId}` : `${p.bookingId}:sf_owner:${p.requestId}`;
}

/** Adds one owner sync job. Returns the job id, or null when the same key was enqueued before. */
export async function enqueueOwnerSync(db: Db, payload: OwnerSyncPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "sf_lead_owner_sync",
    payload: { ...payload },
    idempotencyKey: ownerSyncJobKey(payload),
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: payload.bookingId,
  });
}

/**
 * Whether a manual swap syncs the Lead owner (A8, spec 3.1), without enqueuing anything. In
 * order: the primary host did not change (not_primary); the booking is imported (imported);
 * SF_LEAD_OWNER_SYNC is off (disabled); the page's effective Salesforce settings are missing
 * (page_setting_off) or their owner mode is not assigned_host (owner_mode); the page's
 * sync_owner_on_host_change is off (page_setting_off). Partner protection is not checked here;
 * the handler checks it when it runs. Read on `db`, normally the swap transaction.
 *
 * `db` must be the service connection or an admin's transaction: the switch
 * (app.integration_settings) and the page settings (app.event_type_sf_settings) are admin-only
 * under row-level security, so a non-admin's transaction (a team admin's, for example) is
 * refused rather than answered with the Vercel switch and page_setting_off. A caller acting
 * for a team admin checks the permission itself and then plans on the service connection.
 */
export async function ownerSyncPlan(
  db: Db,
  input: { eventTypeId: string; primaryChanged: boolean; imported: boolean },
): Promise<SalesforceOwnerEnqueue> {
  await assertAdminReadable(db, "ownerSyncPlan");
  if (!input.primaryChanged) return { status: "not_applicable", reason: "not_primary" };
  if (input.imported) return { status: "not_applicable", reason: "imported" };
  if (!(await launchSwitchesIn(db)).sfLeadOwnerSync) return { status: "not_applicable", reason: "disabled" };
  const { settings } = await getEffectiveSfSettings(input.eventTypeId, db);
  if (!settings) return { status: "not_applicable", reason: "page_setting_off" };
  if (settings.owner_mode !== "assigned_host") return { status: "not_applicable", reason: "owner_mode" };
  if (!settings.sync_owner_on_host_change) return { status: "not_applicable", reason: "page_setting_off" };
  return { status: "queued", reason: null };
}

/**
 * The swap transaction's one call (work package B): plans and, when it applies, enqueues the
 * owner sync keyed by the swap id. Returns what the REST answer reports as salesforceOwner.
 */
export async function enqueueOwnerSyncForSwap(
  db: Db,
  input: { bookingId: string; eventTypeId: string; primaryChanged: boolean; imported: boolean; swapId: string },
): Promise<SalesforceOwnerEnqueue> {
  const plan = await ownerSyncPlan(db, input);
  if (plan.status === "queued") {
    await enqueueOwnerSync(db, { bookingId: input.bookingId, trigger: "swap", requestId: input.swapId });
  }
  return plan;
}
