import "server-only";
import type { JobHandler } from "@/server/jobs/types";
import { DELTA_JOB_KINDS } from "@/server/jobs/kinds";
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
};

/** Kinds run by the main /api/cron/jobs worker: every registered kind except DELTA_JOB_KINDS. */
export const mainWorkerKinds: string[] = Object.keys(jobHandlers).filter(
  (kind) => !(DELTA_JOB_KINDS as readonly string[]).includes(kind),
);
