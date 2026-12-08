import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { service, serviceTx } from "@/server/db/client";
import { purgeRateLimits } from "@/server/http/rate-limit";
import { purgeErrorLog } from "@/server/errors/admin";
import { closeExpiredImpersonations } from "@/server/auth/impersonation";

export const dynamic = "force-dynamic";

/** Daily cleanup: records the end of expired "Sign in as" sessions, then purges expired sessions, OAuth state and tokens, nonces, rate-limit windows, old job attempts, succeeded jobs (90 days; delta syncs 7 days), old error log entries, the 30-day API request log, API idempotency keys older than 30 days (the key can then be reused) and finished webhook deliveries older than 30 days. */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const sql = service();
  // Before sessions are purged, because their impersonation rows are deleted with them.
  await serviceTx((tx) => closeExpiredImpersonations(tx));
  await sql`delete from app.sessions where expires_at < now()`;
  await sql`delete from app.oauth_states where expires_at < now()`;
  await sql`delete from app.webhook_nonces where received_at < now() - interval '1 day'`;
  await purgeRateLimits(sql);
  await sql`delete from app.job_attempts where created_at < now() - interval '180 days'`;
  await sql`delete from app.jobs where status = 'succeeded' and updated_at < now() - interval '90 days'`;
  // Delta syncs run for every mailbox every 15 minutes; keep their successes for 7 days only.
  await sql`delete from app.jobs where kind = 'graph_delta_sync' and status = 'succeeded' and updated_at < now() - interval '7 days'`;
  await purgeErrorLog(sql);
  await sql`delete from app.api_request_log where created_at < now() - interval '30 days'`;
  await sql`delete from app.api_idempotency_keys where created_at < now() - interval '30 days'`;
  await sql`delete from app.webhook_deliveries where created_at < now() - interval '30 days' and status <> 'pending'`;
  await sql`delete from app.oauth_codes where expires_at < now() - interval '1 day'`;
  await sql`delete from app.api_tokens where kind in ('oauth_access', 'oauth_refresh') and expires_at < now() - interval '1 day'`;
  return NextResponse.json({ ok: true });
}
