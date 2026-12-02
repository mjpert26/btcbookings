import "server-only";
import type { Sql } from "@/server/db/client";
import { logError } from "@/server/errors/log";
import { PermanentJobError, type JobContext, type JobResult } from "@/server/jobs/types";
import { SLACK_CONFIG_ERRORS, slackClientFromSettings, SlackNotConfiguredError, type SlackClient } from "@/server/slack/client";
import { configErrorMessage, resolveSlackUserId, SlackConfigError } from "@/server/slack/sync";

/**
 * Delivery of one Slack message from a job: a direct message to an app user, or a post to a
 * channel. Shared by slack_dm_send (reminders and booking notices) and slack_channel_post.
 *
 * - No bot token: the job succeeds as skipped (slack_not_configured).
 * - A host whose email matches no Slack user: the job succeeds as skipped (no_slack_account)
 *   and the miss is recorded in the error log (Admin > Errors), one entry per host, so the
 *   job never retries in a loop and admins can fix the email.
 * - Credential and scope problems, and Slack errors that cannot succeed on retry, end the job
 *   (PermanentJobError); the worker records them in the error log.
 * - Rate limits and transient failures throw, so the worker retries with backoff.
 */

export type SlackDeliveryDeps = { client?: () => SlackClient | Promise<SlackClient> };

export function skipped(reason: string): JobResult {
  return { result: { skipped: reason } };
}

/** Slack errors for a single DM that will not succeed on retry. */
export const PERMANENT_DM_ERRORS = new Set(["channel_not_found", "user_not_found", "users_not_found", "is_archived", "msg_too_long", "no_text", "user_disabled"]);

/** Slack errors for a channel post that will not succeed on retry. */
const PERMANENT_POST_ERRORS = new Set(["channel_not_found", "is_archived", "msg_too_long", "no_text", "restricted_action", "not_in_channel"]);

/** The Slack client, or null (after a log line) when no bot token is set. */
export async function slackClientOrNull(deps: SlackDeliveryDeps, kind: string): Promise<SlackClient | null> {
  try {
    return await (deps.client ?? (() => slackClientFromSettings()))();
  } catch (err) {
    if (err instanceof SlackNotConfiguredError) {
      console.info(JSON.stringify({ msg: "slack message skipped", kind, reason: "slack_not_configured" }));
      return null;
    }
    throw err;
  }
}

/** Recorded in the error log when a host has no Slack account under their email. */
export class SlackUserNotFoundError extends Error {
  constructor(hostSlug: string) {
    super(
      `No Slack user matches the email of host "${hostSlug}", so Slack messages to this host are skipped. Make the email of their Slack account match their BTC Scheduler email.`,
    );
    this.name = "SlackUserNotFound";
  }
}

/**
 * Sends `text` as a direct message to app user `userId`. The Slack user is resolved by email
 * (cached in app.slack_identities). A deactivated user is skipped (host_inactive).
 */
export async function deliverSlackDm(
  sql: Sql,
  client: SlackClient,
  input: { userId: string; text: string; bookingId: string; jobId: string },
  ctx: Pick<JobContext, "log">,
): Promise<JobResult> {
  const [user] = await sql<{ email: string; slug: string; is_active: boolean }[]>`
    select email, slug, is_active from app.users where id = ${input.userId}
  `;
  if (!user) return skipped("user_not_found");
  if (!user.is_active) return skipped("host_inactive");

  let slackUserId: string | null;
  try {
    ({ slackUserId } = await resolveSlackUserId(sql, client, { userId: input.userId, email: user.email }));
  } catch (err) {
    if (err instanceof SlackConfigError) throw new PermanentJobError(configErrorMessage(err.code), { errorCode: err.code });
    throw err;
  }
  if (!slackUserId) {
    // Only ids and the public page slug are logged; never the email.
    await logError(new SlackUserNotFoundError(user.slug), {
      source: "job",
      route: "slack_dm_send",
      db: sql,
      context: { jobKind: "slack_dm_send", jobId: input.jobId, userId: input.userId, bookingId: input.bookingId, outcome: "skipped" },
    });
    return skipped("no_slack_account");
  }

  ctx.log({ request: { channel: "slack_dm", slackUserId } });
  const res = await client.chatPostMessage(slackUserId, input.text);
  ctx.log({ responseCode: res.ok ? 200 : 0 });
  if (!res.ok) {
    const code = res.error ?? "unknown_error";
    if (SLACK_CONFIG_ERRORS.has(code)) throw new PermanentJobError(configErrorMessage(code), { errorCode: code });
    if (PERMANENT_DM_ERRORS.has(code)) throw new PermanentJobError(`Slack chat.postMessage failed: ${code}`, { errorCode: code });
    throw new Error(`Slack chat.postMessage failed: ${code}`);
  }
  return { result: { sent: true, slackUserId } };
}

/**
 * Posts `text` to a channel. When the bot is not a member, it joins once (public channels)
 * and posts again; a private channel needs the bot invited.
 */
export async function postToSlackChannel(
  client: SlackClient,
  channel: string,
  text: string,
  ctx: Pick<JobContext, "log">,
): Promise<JobResult> {
  ctx.log({ request: { channel: "slack_channel", channelId: channel } });
  let res = await client.chatPostMessage(channel, text);
  if (!res.ok && res.error === "not_in_channel") {
    const joined = await client.conversationsJoin(channel);
    if (joined.ok) {
      res = await client.chatPostMessage(channel, text);
    } else {
      const code = joined.error ?? "unknown_error";
      if (SLACK_CONFIG_ERRORS.has(code)) throw new PermanentJobError(configErrorMessage(code), { errorCode: code });
      throw new PermanentJobError(
        `The Slack bot is not in the bookings channel and could not join it (${code}). Invite the bot to the channel set in SLACK_BOOKINGS_CHANNEL.`,
        { errorCode: "not_in_channel" },
      );
    }
  }
  ctx.log({ responseCode: res.ok ? 200 : 0 });
  if (!res.ok) {
    const code = res.error ?? "unknown_error";
    if (SLACK_CONFIG_ERRORS.has(code)) throw new PermanentJobError(configErrorMessage(code), { errorCode: code });
    if (PERMANENT_POST_ERRORS.has(code)) {
      // Slack answers channel_not_found for a private channel the bot has not been invited to.
      throw new PermanentJobError(`Slack post to the bookings channel failed (${code}). Check SLACK_BOOKINGS_CHANNEL in Admin > Settings; for a private channel, invite the bot.`, {
        errorCode: code,
      });
    }
    throw new Error(`Slack chat.postMessage failed: ${code}`);
  }
  return { result: { posted: true, channel } };
}
