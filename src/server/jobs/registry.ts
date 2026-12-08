import "server-only";
import type { JobHandler } from "@/server/jobs/types";
import { DELTA_JOB_KINDS, SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
import { graphHandlers } from "@/server/graph/jobs";
import { slackHandlers } from "@/server/slack/jobs";
import { salesforceHandlers } from "@/server/salesforce/jobs";
import { emailHandlers } from "@/server/email/jobs";
import { bookingHandlers } from "@/server/booking/jobs";
import { syncHandlers } from "@/server/sync/jobs";
import { smsHandlers } from "@/server/sms/jobs";
import { slackDmHandlers } from "@/server/slack/dm-jobs";
import { webhookHandlers } from "@/server/webhooks/jobs";
import { alertHandlers } from "@/server/alerts/jobs";
import { ownerSyncHandlers } from "@/server/salesforce/owner-sync";
import { repNoShowHandlers } from "@/server/no-shows/jobs";
import { repNoShowTaskHandlers } from "@/server/salesforce/no-show-task";

export const jobHandlers: Record<string, JobHandler> = {
  ...graphHandlers,
  ...slackHandlers,
  ...salesforceHandlers,
  ...emailHandlers,
  ...bookingHandlers,
  ...syncHandlers,
  ...smsHandlers,
  ...slackDmHandlers,
  ...webhookHandlers,
  ...alertHandlers,
  ...ownerSyncHandlers,
  ...repNoShowHandlers,
  ...repNoShowTaskHandlers,
};

/**
 * Kinds run by the main /api/cron/jobs worker: every registered kind except DELTA_JOB_KINDS
 * (/api/cron/graph-delta-jobs) and SALESFORCE_JOB_KINDS (/api/cron/salesforce-jobs).
 */
export const mainWorkerKinds: string[] = Object.keys(jobHandlers).filter(
  (kind) => !(DELTA_JOB_KINDS as readonly string[]).includes(kind) && !(SALESFORCE_JOB_KINDS as readonly string[]).includes(kind),
);
