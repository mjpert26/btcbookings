import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { JOB_HEADROOM_MS, runJobs } from "@/server/jobs/worker";
import { DELTA_JOB_KINDS } from "@/server/jobs/kinds";
import { graphHandlers } from "@/server/graph/jobs";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every minute (vercel.json). The worker for Outlook delta sync jobs, which the main
 * /api/cron/jobs worker never claims, so slow or failing mailboxes only delay other delta
 * syncs. A change notification is applied within about one to two minutes.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const report = await runJobs(graphHandlers, {
    kinds: [...DELTA_JOB_KINDS],
    deadlineMs: maxDuration * 1000 - JOB_HEADROOM_MS,
  });
  return NextResponse.json(report);
}
