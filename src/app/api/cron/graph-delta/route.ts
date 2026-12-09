import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { enqueueDeltaForHealthy } from "@/server/graph/delta";
import { reconcileMissingEvents } from "@/server/graph/jobs";
import { enqueuePeriodicOrgCheck } from "@/server/graph/org-access";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every 15 minutes (vercel.json). Enqueues a delta sync, due within the next 10
 * minutes, for every healthy connection that has none waiting (/api/cron/graph-delta-jobs
 * runs them), and re-queues the Outlook event write of confirmed future bookings that have
 * no Outlook event and no open upsert job. While the Outlook organization connection is on,
 * also enqueues a check of mailboxes whose organization access is unknown or stale, once
 * every 6 hours.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const enqueued = await enqueueDeltaForHealthy();
  const reconciled = await reconcileMissingEvents();
  const orgCheck = await enqueuePeriodicOrgCheck();
  return NextResponse.json({ enqueued, reconciled, orgCheck });
}
