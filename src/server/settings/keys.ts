import "server-only";
import { z } from "zod";
import { integrationValueRules } from "@/server/env";

/**
 * The integration keys that Admin > Settings manages, how they are grouped on the page, and
 * how a submitted value is validated. The list must match the check constraints of
 * app.integration_settings (migrations 20261112120000_integration_settings.sql,
 * 20261113120000_twilio_settings.sql, 20261116120000_home_routing.sql,
 * 20261202150000_slack_booking_notices.sql, 20261209120700_launch_settings_keys.sql and
 * 20261209170000_org_calendar_access.sql).
 *
 * URLs the app sends signed requests to (N8N_BASE_URL, N8N_LEAD_WEBHOOK_PATH,
 * N8N_LEAD_ACTION_WEBHOOK_PATH, N8N_LOOKUP_WEBHOOK_PATH, N8N_HEADSHOT_WEBHOOK_PATH) and bootstrap
 * secrets are deliberately not managed here: they stay in the Vercel environment.
 */

/** Write-only keys, stored encrypted. Only the last four characters are ever shown. */
export const SECRET_KEYS = [
  "RESEND_API_KEY",
  "SENDBLUE_API_KEY",
  "SENDBLUE_API_SECRET",
  "SENDBLUE_WEBHOOK_SECRET",
  "TWILIO_AUTH_TOKEN",
  "SLACK_BOT_TOKEN",
  "TURNSTILE_SECRET_KEY",
  "N8N_SIGNING_SECRET",
  "N8N_LOOKUP_TOKEN",
  "SF_SYNC_SIGNING_SECRET",
  "SF_QUEUE_PUSH_BEARER",
] as const;

/** Keys that are not secret. They are stored and shown in full. */
export const PLAIN_KEYS = [
  "EMAIL_FROM",
  "SENDBLUE_FROM_NUMBER",
  "TWILIO_ACCOUNT_SID",
  "TWILIO_FROM_NUMBER",
  "SLACK_ADMIN_NOTIFY_CHANNEL",
  "SLACK_BOOKINGS_CHANNEL",
  "SLACK_HOST_DMS",
  "TURNSTILE_SITE_KEY",
  "REP_NO_SHOW_MODE",
  "REP_NO_SHOW_SINCE",
  "REP_NO_SHOW_SF_TASK",
  "SF_LEAD_OWNER_SYNC",
  "SF_LEAD_ID_MATCH",
  "OUTLOOK_ORG_CONNECTION",
] as const;

export const MANAGED_KEYS = [...SECRET_KEYS, ...PLAIN_KEYS] as const;

export type SecretKey = (typeof SECRET_KEYS)[number];
export type PlainKey = (typeof PLAIN_KEYS)[number];
export type ManagedKey = (typeof MANAGED_KEYS)[number];

const SECRET_SET: ReadonlySet<string> = new Set(SECRET_KEYS);
const MANAGED_SET: ReadonlySet<string> = new Set(MANAGED_KEYS);

export function isManagedKey(value: unknown): value is ManagedKey {
  return typeof value === "string" && MANAGED_SET.has(value);
}

export function isSecretKey(key: ManagedKey): key is SecretKey {
  return SECRET_SET.has(key);
}

/** Encryption context of a stored secret. A ciphertext copied to another key's row does not decrypt. */
export function settingAad(key: ManagedKey): string {
  return `integration_setting:${key}`;
}

/**
 * Shortest secret whose last four characters are shown. Below this length the last four
 * characters would give away too much of the value (or all of it), so none are shown.
 */
export const LAST4_MIN_LENGTH = 16;

/**
 * The last four characters of a secret, for display and the audit log, or null when the
 * secret is shorter than LAST4_MIN_LENGTH characters.
 */
export function last4(value: string): string | null {
  return value.length >= LAST4_MIN_LENGTH ? value.slice(-4) : null;
}

export type KeyInfo = {
  label: string;
  hint: string;
  /** Shown when the value fails the key's own rule (see integrationValueRules in env.ts). */
  invalid?: string;
  placeholder?: string;
  /** Fixed choices. The panel shows a select instead of a text field. */
  options?: readonly { value: string; label: string }[];
};

export const KEY_INFO: Record<ManagedKey, KeyInfo> = {
  RESEND_API_KEY: { label: "Resend API key", hint: "Starts with re_. Without a key, emails are logged instead of sent.", placeholder: "re_…" },
  EMAIL_FROM: {
    label: "From address",
    hint: "Sender of every email, for example BTC Scheduling <scheduling@bigthinkcapital.com>. The domain must be verified in Resend.",
  },
  SENDBLUE_API_KEY: { label: "SendBlue API key ID", hint: "Without the key ID, secret and sending number, text messages are logged instead of sent." },
  SENDBLUE_API_SECRET: { label: "SendBlue API secret key", hint: "The secret key that belongs to the key ID." },
  SENDBLUE_FROM_NUMBER: {
    label: "Sending number",
    hint: "Required. The only SendBlue line the scheduler texts from, in E.164 format. Texts are not sent without it, and STOP or START replies that arrive on other lines are ignored.",
    invalid: "Use E.164 format: a plus sign and 8 to 15 digits, for example +15551234567.",
    placeholder: "+15551234567",
  },
  SENDBLUE_WEBHOOK_SECRET: {
    label: "Receive webhook signing secret",
    hint: "The secret SendBlue sends in the sb-signing-secret header to /api/sms/inbound (STOP and START replies).",
    invalid: "Use at least 16 characters.",
  },
  TWILIO_ACCOUNT_SID: {
    label: "Account SID",
    hint: "Starts with AC (Twilio Console, Account Info). Set it last: saving it sends every text through Twilio instead of SendBlue, and texts are skipped while the auth token or sending number is missing.",
    invalid: "Use the Account SID: AC followed by 32 letters and digits.",
    placeholder: "AC…",
  },
  TWILIO_AUTH_TOKEN: {
    label: "Auth token",
    hint: "From Twilio Console, Account Info. Sends texts and verifies the signature of replies posted to /api/sms/twilio.",
    invalid: "Use the 32-character auth token.",
  },
  TWILIO_FROM_NUMBER: {
    label: "Sending number",
    hint: "Required. The only Twilio number the scheduler texts from (the toll-free number), in E.164 format. Texts are not sent without it, and replies to other numbers are ignored.",
    invalid: "Use E.164 format: a plus sign and 8 to 15 digits, for example +18885551234.",
    placeholder: "+18885551234",
  },
  SLACK_BOT_TOKEN: { label: "Bot token", hint: "The xoxb- token of the BTC Scheduler Slack app.", placeholder: "xoxb-…" },
  SLACK_ADMIN_NOTIFY_CHANNEL: {
    label: "Admin notice channel",
    hint: "Channel id for sync notices when a linked channel has no notice channel of its own.",
    placeholder: "C0123456789",
  },
  SLACK_BOOKINGS_CHANNEL: {
    label: "Bookings channel",
    hint: "Channel id for a post on every booking made, rescheduled, cancelled or reassigned in the app. For a private channel, invite the bot first. Unset: no posts.",
    invalid: "Use the channel id, for example C0123456789, not the channel name. It is shown at the bottom of the channel details in Slack.",
    placeholder: "C0123456789",
  },
  SLACK_HOST_DMS: {
    label: "Host direct messages",
    hint: "On: hosts get a Slack message when a booking is made, rescheduled, cancelled or reassigned to them, and 5 minutes before it starts. Slack accounts are found by email. Off or unset: no messages.",
    invalid: "Choose On or Off.",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
  },
  TURNSTILE_SITE_KEY: { label: "Site key", hint: "Public key the booking forms use to show the Turnstile check. Set it together with the secret key." },
  TURNSTILE_SECRET_KEY: { label: "Secret key", hint: "Verifies Turnstile tokens on the server. Set it together with the site key." },
  N8N_SIGNING_SECRET: {
    label: "App-to-n8n signing secret",
    hint: "Signs Salesforce lead requests and Sync now requests to n8n. Must equal BTC_SCHEDULER_N8N_SIGNING_SECRET in n8n.",
  },
  N8N_LOOKUP_TOKEN: {
    label: "Account manager lookup token",
    hint: "Bearer token the app sends to the n8n account-manager lookup; must equal the Header Auth credential on that workflow.",
    invalid: "Use at least 32 characters.",
  },
  SF_SYNC_SIGNING_SECRET: {
    label: "Queue sync signing secret",
    hint: "Verifies queue snapshots and pushes signed by n8n or Apex. Must equal BTC_SCHEDULER_SIGNING_SECRET in n8n.",
  },
  SF_QUEUE_PUSH_BEARER: {
    label: "Queue push bearer token",
    hint: "Verifies queue pushes from the Salesforce Flow (Authorization: Bearer). Must equal the Token parameter of the External Credential.",
  },
  REP_NO_SHOW_MODE: {
    label: "Rep no-show checks",
    hint: "Off: no checks. Record: bookings are checked 30 minutes after the end and results are visible to admins and managers only; nothing is sent. Notify: rep no-shows are also messaged to the rep and the admin channel, written to Salesforce (when the Task switch is on) and sent to webhooks. Needs the start time below. Unset: off.",
    invalid: "Choose Off, Record or Notify.",
    options: [
      { value: "off", label: "Off" },
      { value: "record", label: "Record (admins and managers only)" },
      { value: "notify", label: "Notify" },
    ],
  },
  REP_NO_SHOW_SINCE: {
    label: "Check meetings that end after",
    hint: "ISO date and time, for example 2026-12-10T03:00:00Z. Meetings that ended before it are never checked. Required before the checks are turned on, and at most 24 hours in the past when saved.",
    invalid: "Use an ISO date and time with a zone, for example 2026-12-10T03:00:00Z.",
    placeholder: "2026-12-10T03:00:00Z",
  },
  REP_NO_SHOW_SF_TASK: {
    label: "Salesforce Task for rep no-shows",
    hint: "In Notify mode, whether a completed \"BTC Scheduler: Rep No-Show\" Task is added to the Lead. Unset: on.",
    invalid: "Choose On or Off.",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
  },
  SF_LEAD_OWNER_SYNC: {
    label: "Salesforce owner sync on host changes",
    hint: "On: when an admin or team admin changes the host of a meeting on a page with \"Change the Salesforce Lead owner when the host changes\" turned on, the new host becomes the Lead owner. Off stops these changes; Lead Create still sets the owner on later lead jobs. Unset: off.",
    invalid: "Choose On or Off.",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
  },
  OUTLOOK_ORG_CONNECTION: {
    label: "Outlook organization connection",
    hint: "On: people without their own Outlook connection are booked through the app's organization-wide Outlook access, for mailboxes the Microsoft 365 admin allowed (see docs/outlook-org-connection-admin-steps.md). A person's own connection, when healthy, is always used first. Off: only people who connected Outlook themselves can be booked. Unset: off.",
    invalid: "Choose On or Off.",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
  },
  SF_LEAD_ID_MATCH: {
    label: "Match API bookings by Salesforce Lead Id",
    hint: "On: an API booking with a Salesforce Lead Id is sent to Lead Create with that Id, which updates that Lead only. Turn on only after the updated Lead Create workflow passed its tests, and off before Lead Create is restored from a backup. Unset: off.",
    invalid: "Choose On or Off.",
    options: [
      { value: "on", label: "On" },
      { value: "off", label: "Off" },
    ],
  },
};

export type SettingGroupId = "email" | "twilio" | "sms" | "slack" | "turnstile" | "salesforce" | "launch" | "outlook";

export type SettingGroup = { id: SettingGroupId; title: string; description: string; keys: readonly ManagedKey[] };

export const SETTING_GROUPS: readonly SettingGroup[] = [
  { id: "email", title: "Email (Resend)", description: "Booking confirmations, reminders and host notices.", keys: ["RESEND_API_KEY", "EMAIL_FROM"] },
  {
    id: "twilio",
    title: "Text messages (Twilio)",
    description: "Merchant and agent text reminders, and STOP / START replies. Used for every text when the Account SID is set.",
    keys: ["TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER", "TWILIO_ACCOUNT_SID"],
  },
  {
    id: "sms",
    title: "Text messages (SendBlue)",
    description: "Used for text reminders only while no Twilio Account SID is set. SendBlue holds back links until the person has replied.",
    keys: ["SENDBLUE_API_KEY", "SENDBLUE_API_SECRET", "SENDBLUE_FROM_NUMBER", "SENDBLUE_WEBHOOK_SECRET"],
  },
  {
    id: "slack",
    title: "Slack",
    description: "Channel and user group sync, admin notices, booking notifications and agent reminder messages.",
    keys: ["SLACK_BOT_TOKEN", "SLACK_ADMIN_NOTIFY_CHANNEL", "SLACK_BOOKINGS_CHANNEL", "SLACK_HOST_DMS"],
  },
  {
    id: "turnstile",
    title: "Bot protection (Turnstile)",
    description: "Cloudflare Turnstile check on the public booking, reschedule and cancel forms and the home page email lookup. Without both keys the check is skipped.",
    keys: ["TURNSTILE_SITE_KEY", "TURNSTILE_SECRET_KEY"],
  },
  {
    id: "salesforce",
    title: "Salesforce and n8n",
    description: "Shared secrets for requests between the app, n8n and Salesforce. The n8n URLs stay in Vercel.",
    keys: ["N8N_SIGNING_SECRET", "N8N_LOOKUP_TOKEN", "SF_SYNC_SIGNING_SECRET", "SF_QUEUE_PUSH_BEARER"],
  },
  {
    id: "launch",
    title: "Salesforce owner sync and no-shows",
    description: "Switches for features that write to Salesforce or judge reps. Each can be turned off at any time without a deploy.",
    keys: ["SF_LEAD_OWNER_SYNC", "SF_LEAD_ID_MATCH", "REP_NO_SHOW_MODE", "REP_NO_SHOW_SINCE", "REP_NO_SHOW_SF_TASK"],
  },
  {
    id: "outlook",
    title: "Outlook organization connection",
    description:
      "Books people through the app's organization-wide Outlook access when they have not connected Outlook themselves. Can be turned off at any time without a deploy.",
    keys: ["OUTLOOK_ORG_CONNECTION"],
  },
];

/** Longest value the panel accepts. */
export const MAX_VALUE_LENGTH = 4096;

// Line breaks and other control characters are never valid in a key, a header or an address.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

const baseValue = z
  .string({ message: "Enter a value." })
  .trim()
  .min(1, "Enter a value.")
  .max(MAX_VALUE_LENGTH, `Use at most ${MAX_VALUE_LENGTH} characters.`)
  .refine((v) => !CONTROL_CHARS.test(v), "Remove line breaks and other control characters.");

export type ParsedValue = { ok: true; value: string } | { ok: false; error: string };

/**
 * Cloudflare's documented Turnstile test keys, such as the secret 1x0000000000000000000000000000000AA
 * that accepts every token. Real site and secret keys start with "0x".
 */
const TURNSTILE_TEST_KEY = /^[1-3]x0+[A-F]{2}$/;

/** How far in the past REP_NO_SHOW_SINCE may be when it is saved. */
export const REP_NO_SHOW_SINCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const REP_NO_SHOW_SINCE_TOO_OLD_MESSAGE =
  "Use a time no more than 24 hours in the past, so turning the checks on never judges older meetings.";

export const TURNSTILE_TEST_KEY_MESSAGE =
  "This is a Cloudflare Turnstile test key. Test keys either let every request pass or block every booking, so they are not accepted in production. Use the keys of your Turnstile widget.";

/**
 * Validates a submitted value: trimmed, not empty, at most MAX_VALUE_LENGTH characters, no
 * control characters, and accepted by the same rule env.ts applies to the variable. In
 * production, Cloudflare's Turnstile test keys are refused as well. REP_NO_SHOW_SINCE may be at
 * most 24 hours in the past (`now`, default the current time). Switch values are stored in
 * lower case.
 */
export function parseSettingValue(key: ManagedKey, raw: unknown, opts: { production?: boolean; now?: Date } = {}): ParsedValue {
  const base = baseValue.safeParse(raw);
  if (!base.success) return { ok: false, error: base.error.issues[0]?.message ?? "Enter a value." };
  const rule = integrationValueRules[key].safeParse(base.data);
  if (!rule.success) return { ok: false, error: KEY_INFO[key].invalid ?? "This value is not valid." };
  const production = opts.production ?? process.env.NODE_ENV === "production";
  if (production && (key === "TURNSTILE_SECRET_KEY" || key === "TURNSTILE_SITE_KEY") && TURNSTILE_TEST_KEY.test(base.data)) {
    return { ok: false, error: TURNSTILE_TEST_KEY_MESSAGE };
  }
  if (key === "REP_NO_SHOW_SINCE") {
    const now = (opts.now ?? new Date()).getTime();
    if (Date.parse(base.data) < now - REP_NO_SHOW_SINCE_MAX_AGE_MS) return { ok: false, error: REP_NO_SHOW_SINCE_TOO_OLD_MESSAGE };
  }
  if (
    key === "REP_NO_SHOW_MODE" ||
    key === "REP_NO_SHOW_SF_TASK" ||
    key === "SF_LEAD_OWNER_SYNC" ||
    key === "SF_LEAD_ID_MATCH" ||
    key === "OUTLOOK_ORG_CONNECTION"
  ) {
    return { ok: true, value: base.data.toLowerCase() };
  }
  return { ok: true, value: base.data };
}

/**
 * Bootstrap variables that stay in the Vercel environment and are never editable in the app.
 * The page shows only whether each one is set.
 */
export const BOOTSTRAP_KEYS: readonly { name: string; required: boolean }[] = [
  { name: "DATABASE_URL", required: true },
  { name: "TOKEN_ENCRYPTION_KEYS", required: true },
  { name: "TOKEN_ENCRYPTION_ACTIVE_KID", required: true },
  { name: "ENTRA_TENANT_ID", required: true },
  { name: "ENTRA_CLIENT_ID", required: true },
  { name: "ENTRA_CLIENT_SECRET", required: true },
  { name: "CRON_SECRET", required: true },
  { name: "IP_HASH_SALT", required: true },
  { name: "APP_BASE_URL", required: true },
  { name: "MCP_BASE_URL", required: false },
  { name: "ADMIN_EMAILS", required: false },
  { name: "ALLOWED_EMAIL_DOMAINS", required: false },
  { name: "N8N_BASE_URL", required: false },
  { name: "N8N_LEAD_WEBHOOK_PATH", required: false },
  { name: "N8N_LEAD_ACTION_WEBHOOK_PATH", required: false },
  { name: "N8N_LOOKUP_WEBHOOK_PATH", required: false },
  { name: "N8N_HEADSHOT_WEBHOOK_PATH", required: false },
];

/** Whether each bootstrap variable has a non-empty value. Never returns values. */
export function bootstrapStatus(source: Record<string, string | undefined> = process.env): { name: string; required: boolean; set: boolean }[] {
  return BOOTSTRAP_KEYS.map((k) => ({ ...k, set: typeof source[k.name] === "string" && source[k.name]!.trim() !== "" }));
}
