import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { logError } from "@/server/errors/log";
import { runRepNoShowSweep, type SweepReport } from "@/server/no-shows/sweep";
import { runSalesforceLane, SALESFORCE_LANE_HEADROOM_MS } from "@/server/salesforce/lane";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every minute (vercel.json). First the rep no-show sweep (spec 6.3), then the Salesforce
 * lane: sf_lead_create, sf_lead_owner_sync, rep_no_show_check, rep_no_show_followup and
 * sf_rep_no_show_task behind the n8n circuit breakers. The main /api/cron/jobs worker never
 * claims these kinds, so a slow n8n never delays confirmations, Outlook or Slack. A failing
 * sweep is logged and does not stop the lane. The lane keeps SALESFORCE_LANE_HEADROOM_MS free
 * (longer than the main worker's headroom) because its jobs can wait up to 20 seconds on n8n.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const started = Date.now();
  let sweep: SweepReport | { error: true };
  try {
    sweep = await runRepNoShowSweep();
  } catch (err) {
    await logError(err, { source: "cron", route: "/api/cron/salesforce-jobs", context: { step: "rep_no_show_sweep" } });
    sweep = { error: true };
  }
  const lane = await runSalesforceLane({ deadlineMs: maxDuration * 1000 - SALESFORCE_LANE_HEADROOM_MS - (Date.now() - started) });
  return NextResponse.json({ sweep, ...lane });
}
