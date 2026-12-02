import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { JOB_HEADROOM_MS, runJobs } from "@/server/jobs/worker";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every minute (vercel.json). Drains the outbox in run_at order and starts no job in
 * the last 15 seconds before the time limit. Outlook delta sync jobs have their own worker
 * (/api/cron/graph-delta-jobs) and are never claimed here.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const report = await runJobs(jobHandlers, { kinds: mainWorkerKinds, deadlineMs: maxDuration * 1000 - JOB_HEADROOM_MS });
  return NextResponse.json(report);
}
