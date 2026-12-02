import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { runAlerts } from "@/server/alerts/run";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every 10 minutes (vercel.json). Reports new error log entries, jobs that went dead,
 * Outlook connections that broke, stale Outlook syncs and new queue-sync alerts to SLACK_ADMIN_NOTIFY_CHANNEL
 * through the jobs outbox, emails hosts whose connection broke, and emails hosts whose
 * Outlook event job died. Each condition is reported once.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const report = await runAlerts();
  return NextResponse.json(report);
}
