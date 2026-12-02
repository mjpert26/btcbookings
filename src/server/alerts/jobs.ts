import "server-only";
import { z } from "zod";
import { service, type Sql } from "@/server/db/client";
import { env } from "@/server/env";
import { PermanentJobError, type JobHandler, type JobResult } from "@/server/jobs/types";
import { integrationSettings } from "@/server/settings/integrations";
import { SLACK_CONFIG_ERRORS, slackClientFromSettings, SlackNotConfiguredError, type SlackClient } from "@/server/slack/client";
import { redactEmail, sendEmail } from "@/server/email/send";
import { renderReconnectEmail } from "@/server/alerts/reconnect-email";

/** Slack errors for an admin alert post that will not succeed on retry. */
const PERMANENT_POST_ERRORS = new Set(["channel_not_found", "is_archived", "msg_too_long", "no_text", "restricted_action", "not_in_channel"]);

const alertPayload = z.object({ text: z.string().min(1).max(40_000) });
const reconnectPayload = z.object({ userId: z.uuid() });

export type AlertHandlerDeps = {
  /** Returns the Slack client. Defaults to one built from the SLACK_BOT_TOKEN setting. */
  client?: () => SlackClient | Promise<SlackClient>;
  /** Returns the admin channel id. Defaults to the SLACK_ADMIN_NOTIFY_CHANNEL setting. */
  channel?: () => Promise<string | null>;
  sql?: () => Sql;
};

function skipped(reason: string): JobResult {
  return { result: { skipped: reason } };
}

/** Sign-in link that re-runs the Microsoft consent flow and returns to the dashboard. */
export function reconnectUrl(): string {
  return `${env().APP_BASE_URL}/api/auth/login?reconnect=1&returnTo=${encodeURIComponent("/dashboard")}`;
}

/**
 * Handlers of the alerts module.
 *
 * slack_admin_alert { text }: posts the text to SLACK_ADMIN_NOTIFY_CHANNEL. Succeeds as
 * skipped when the channel or the bot token is not set. Slack errors that cannot succeed on
 * retry (for example the bot is not in the channel) end the job; the worker records them in
 * the error log. Rate limits and transport failures are retried.
 *
 * outlook_reconnect_email { userId }: emails the host a reconnect link, unless the host is
 * inactive or the connection is no longer broken when the job runs.
 */
export function createAlertHandlers(deps: AlertHandlerDeps = {}): Record<string, JobHandler> {
  const db = deps.sql ?? service;

  const slackAdminAlert: JobHandler = async (job, ctx) => {
    const parsed = alertPayload.safeParse(job.payload);
    if (!parsed.success) throw new PermanentJobError("Invalid slack_admin_alert payload");
    const channel = deps.channel ? await deps.channel() : (await integrationSettings()).SLACK_ADMIN_NOTIFY_CHANNEL || null;
    if (!channel) return skipped("channel_not_set");
    let client: SlackClient;
    try {
      client = await (deps.client ?? (() => slackClientFromSettings()))();
    } catch (err) {
      if (err instanceof SlackNotConfiguredError) return skipped("slack_not_configured");
      throw err;
    }
    ctx.log({ request: { kind: "slack_admin_alert", channel, length: parsed.data.text.length } });
    const res = await client.chatPostMessage(channel, parsed.data.text);
    if (res.ok) {
      ctx.log({ responseCode: 200 });
      return { result: { posted: true, ts: res.data?.ts ?? null } };
    }
    const code = res.error ?? "unknown_error";
    if (SLACK_CONFIG_ERRORS.has(code) || PERMANENT_POST_ERRORS.has(code)) {
      const hint = code === "not_in_channel" ? " Invite the bot to the channel set in SLACK_ADMIN_NOTIFY_CHANNEL." : "";
      throw new PermanentJobError(`Slack could not post the admin alert (${code}).${hint}`, { errorCode: code });
    }
    throw new Error(`Slack could not post the admin alert (${code})`);
  };

  const reconnectEmail: JobHandler = async (job, ctx) => {
    const parsed = reconnectPayload.safeParse(job.payload);
    if (!parsed.success) throw new PermanentJobError("Invalid outlook_reconnect_email payload");
    const [row] = await db()<{ name: string; email: string; is_active: boolean; status: string | null }[]>`
      select u.name, u.email, u.is_active, cc.status
      from app.users u left join app.calendar_connections cc on cc.user_id = u.id
      where u.id = ${parsed.data.userId}
    `;
    if (!row || !row.is_active) return skipped("user_inactive");
    if (row.status !== "broken") return skipped("not_broken");
    const rendered = await renderReconnectEmail({
      hostName: row.name,
      reconnectUrl: reconnectUrl(),
      logoUrl: `${env().APP_BASE_URL}/brand/btc-logo.png`,
    });
    ctx.log({ request: { template: "outlook_reconnect", to: redactEmail(row.email) } });
    const sent = await sendEmail({
      to: row.email,
      ...rendered,
      idempotencyKey: `outlook_reconnect_email:${job.idempotency_key ?? job.id}`,
      tag: "outlook_reconnect",
    });
    ctx.log({ responseCode: sent.skipped ? 0 : 200 });
    return { result: { sent: !sent.skipped, providerId: sent.id } };
  };

  return { slack_admin_alert: slackAdminAlert, outlook_reconnect_email: reconnectEmail };
}

/** Job handlers owned by the alerts module. Keys are job kinds. */
export const alertHandlers: Record<string, JobHandler> = createAlertHandlers();
