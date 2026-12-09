import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { serviceTx } from "@/server/db/client";
import { logError } from "@/server/errors/log";
import { applyHeadshotSync, fetchSalesforceHeadshots } from "@/server/salesforce/headshots";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs daily (vercel.json). Copies Salesforce headshot URLs into app.users.photo_url through
 * the n8n "SF User Headshots" workflow (src/server/salesforce/headshots.ts). A failed read
 * changes nothing and is recorded in Admin > Errors.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const fetched = await fetchSalesforceHeadshots();
  if (!fetched.ok) {
    await logError(new Error(`Headshot sync failed: ${fetched.reason}`), { source: "cron", route: "/api/cron/headshot-sync" });
    return NextResponse.json({ ok: false, error: fetched.reason }, { status: 502 });
  }
  const summary = await serviceTx((tx) => applyHeadshotSync(tx, fetched.users, null));
  return NextResponse.json({ ok: true, ...summary });
}
