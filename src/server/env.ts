import "server-only";
import { z } from "zod";

/** E.164 phone number, for example +15551234567. */
export const E164_RE = /^\+[1-9]\d{7,14}$/;

/** A Slack conversation id, for example C0123456789 (public or private channel). */
export const SLACK_CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,20}$/;

/** An on/off switch value. Case is ignored. */
export const ON_OFF_RE = /^(on|off)$/i;

/** The rep no-show mode switch. Case is ignored. */
export const REP_NO_SHOW_MODE_RE = /^(off|record|notify)$/i;

export const DEFAULT_EMAIL_FROM = "BTC Scheduling <scheduling@bigthinkcapital.com>";

/**
 * Value rules for the integration keys that Admin > Settings can also set. The environment
 * schema below and the settings panel (src/server/settings/keys.ts) both use them, so the
 * panel accepts exactly the values the environment accepts.
 */
export const integrationValueRules = {
  TURNSTILE_SITE_KEY: z.string(),
  TURNSTILE_SECRET_KEY: z.string(),
  RESEND_API_KEY: z.string(),
  EMAIL_FROM: z.string(),
  SLACK_BOT_TOKEN: z.string(),
  SLACK_ADMIN_NOTIFY_CHANNEL: z.string(),
  SLACK_BOOKINGS_CHANNEL: z.string().regex(SLACK_CHANNEL_ID_RE),
  SLACK_HOST_DMS: z.string().regex(ON_OFF_RE),
  SENDBLUE_API_KEY: z.string(),
  SENDBLUE_API_SECRET: z.string(),
  SENDBLUE_FROM_NUMBER: z.string().regex(E164_RE),
  SENDBLUE_WEBHOOK_SECRET: z.string().min(16),
  TWILIO_ACCOUNT_SID: z.string().regex(/^AC[0-9a-fA-F]{32}$/),
  TWILIO_AUTH_TOKEN: z.string().regex(/^[0-9A-Za-z]{32}$/),
  TWILIO_FROM_NUMBER: z.string().regex(E164_RE),
  N8N_SIGNING_SECRET: z.string(),
  N8N_LOOKUP_TOKEN: z.string().min(32),
  SF_SYNC_SIGNING_SECRET: z.string(),
  SF_QUEUE_PUSH_BEARER: z.string(),
  REP_NO_SHOW_MODE: z.string().regex(REP_NO_SHOW_MODE_RE),
  REP_NO_SHOW_SINCE: z.iso.datetime({ offset: true }),
  REP_NO_SHOW_SF_TASK: z.string().regex(ON_OFF_RE),
  SF_LEAD_OWNER_SYNC: z.string().regex(ON_OFF_RE),
  SF_LEAD_ID_MATCH: z.string().regex(ON_OFF_RE),
  OUTLOOK_ORG_CONNECTION: z.string().regex(ON_OFF_RE),
} as const;

const rules = integrationValueRules;
const emptyToUndefined = (v: unknown) => (v === "" ? undefined : v);
/**
 * Trims a string and maps an empty result to undefined. Used for optional integration values
 * with a strict format, so a value pasted with a stray space or line break does not make
 * env() (and with it the whole app) fail.
 */
const trimmedOrUndefined = (v: unknown) => (typeof v === "string" ? v.trim() || undefined : v);

/**
 * Server environment. Validated lazily on first access so that `next build` does not
 * require production secrets. Every variable is documented in .env.example.
 *
 * The keys in integrationValueRules are read through integrationSettings()
 * (src/server/settings/integrations.ts), not through env(): a value set in Admin > Settings
 * overrides the environment.
 */
const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  // Trailing slashes are stripped so "${APP_BASE_URL}/api/..." never produces "//".
  APP_BASE_URL: z.string().url().transform((v) => v.replace(/\/+$/, "")),
  // Public origin of the MCP server. The MCP endpoint is "<origin>/mcp". Defaults to
  // APP_BASE_URL. Never mcp.bigthinkcapital.com: that host is the BTC MCP Gateway.
  MCP_BASE_URL: z.preprocess(
    (v) => (v === "" ? undefined : v),
    z
      .string()
      .url()
      .transform((v) => v.replace(/\/+$/, ""))
      .optional(),
  ),
  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),

  ENTRA_TENANT_ID: z.string().uuid(),
  ENTRA_CLIENT_ID: z.string().uuid(),
  ENTRA_CLIENT_SECRET: z.string().min(1),
  ALLOWED_EMAIL_DOMAINS: z.string().default("bigthinkcapital.com"),
  ADMIN_EMAILS: z.string().default(""),

  // "kid1:base64key,kid2:base64key". Keys are 32 bytes. The active key encrypts; all keys decrypt.
  TOKEN_ENCRYPTION_KEYS: z.string().min(1),
  TOKEN_ENCRYPTION_ACTIVE_KID: z.string().min(1),
  IP_HASH_SALT: z.string().min(16),

  CRON_SECRET: z.string().min(16),

  TURNSTILE_SITE_KEY: rules.TURNSTILE_SITE_KEY.optional(),
  TURNSTILE_SECRET_KEY: rules.TURNSTILE_SECRET_KEY.optional(),
  // Comma-separated frontend hostnames whose Turnstile tokens the server accepts. Defaults to
  // the hostname of APP_BASE_URL. localhost and 127.0.0.1 are ignored in production.
  TURNSTILE_HOSTNAMES: z.preprocess(emptyToUndefined, z.string().max(1000).optional()),

  RESEND_API_KEY: rules.RESEND_API_KEY.optional(),
  EMAIL_FROM: rules.EMAIL_FROM.default(DEFAULT_EMAIL_FROM),

  SLACK_BOT_TOKEN: rules.SLACK_BOT_TOKEN.optional(),
  SLACK_ADMIN_NOTIFY_CHANNEL: rules.SLACK_ADMIN_NOTIFY_CHANNEL.optional(),
  // Booking notifications in Slack (src/server/slack/booking-notices.ts). Both unset by default:
  // the channel that receives a post per booking change, and "on" to message the assigned host.
  SLACK_BOOKINGS_CHANNEL: z.preprocess(trimmedOrUndefined, rules.SLACK_BOOKINGS_CHANNEL.optional()),
  SLACK_HOST_DMS: z.preprocess(trimmedOrUndefined, rules.SLACK_HOST_DMS.optional()),

  // SendBlue SMS. Without the key, secret and sending number, text messages are logged and not sent.
  SENDBLUE_API_KEY: rules.SENDBLUE_API_KEY.optional(),
  SENDBLUE_API_SECRET: rules.SENDBLUE_API_SECRET.optional(),
  SENDBLUE_FROM_NUMBER: z.preprocess(trimmedOrUndefined, rules.SENDBLUE_FROM_NUMBER.optional()),
  // Shared secret SendBlue sends in the sb-signing-secret header of inbound webhooks.
  SENDBLUE_WEBHOOK_SECRET: z.preprocess(trimmedOrUndefined, rules.SENDBLUE_WEBHOOK_SECRET.optional()),

  // Twilio SMS. When TWILIO_ACCOUNT_SID is set, every text goes through Twilio from
  // TWILIO_FROM_NUMBER and SendBlue is not used. The auth token also verifies the
  // X-Twilio-Signature of replies posted to /api/sms/twilio.
  TWILIO_ACCOUNT_SID: z.preprocess(trimmedOrUndefined, rules.TWILIO_ACCOUNT_SID.optional()),
  TWILIO_AUTH_TOKEN: z.preprocess(trimmedOrUndefined, rules.TWILIO_AUTH_TOKEN.optional()),
  TWILIO_FROM_NUMBER: z.preprocess(trimmedOrUndefined, rules.TWILIO_FROM_NUMBER.optional()),

  N8N_BASE_URL: z.string().url().default("https://api.bigthinkcapital.com"),
  N8N_LEAD_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/lead"),
  // "BTC Scheduler - SF Lead Actions" (owner sync, rep no-show reads and Tasks). Same base URL
  // and signing secret as the lead workflow.
  N8N_LEAD_ACTION_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/lead-action"),
  // "BTC Scheduler - SF User Headshots" (read-only list of active Salesforce users and their
  // headshot URLs, n8n/sf-user-headshots.json). Same base URL and signing secret.
  N8N_HEADSHOT_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/user-headshots"),
  N8N_SIGNING_SECRET: rules.N8N_SIGNING_SECRET.optional(),
  // Account-manager lookup for the public home page (n8n workflow "BTC Scheduler - Account
  // Manager Lookup"). The app sends N8N_LOOKUP_TOKEN as a bearer token; without it the home
  // page skips the lookup and offers the new-business page.
  N8N_LOOKUP_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/lookup"),
  N8N_LOOKUP_TOKEN: z.preprocess(trimmedOrUndefined, rules.N8N_LOOKUP_TOKEN.optional()),
  SF_SYNC_SIGNING_SECRET: rules.SF_SYNC_SIGNING_SECRET.optional(),
  SF_QUEUE_PUSH_BEARER: rules.SF_QUEUE_PUSH_BEARER.optional(),
  SF_LEAD_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
  // Launch switches (src/server/settings/switches.ts). Admin > Settings overrides these; unset
  // means the deploy value: rep no-show mode off, Task on, owner sync off, Lead Id match off.
  REP_NO_SHOW_MODE: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_MODE.optional()),
  REP_NO_SHOW_SINCE: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_SINCE.optional()),
  REP_NO_SHOW_SF_TASK: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_SF_TASK.optional()),
  SF_LEAD_OWNER_SYNC: z.preprocess(trimmedOrUndefined, rules.SF_LEAD_OWNER_SYNC.optional()),
  SF_LEAD_ID_MATCH: z.preprocess(trimmedOrUndefined, rules.SF_LEAD_ID_MATCH.optional()),
  // Outlook organization connection (src/server/graph/org-access.ts). Admin > Settings
  // overrides it; unset means off.
  OUTLOOK_ORG_CONNECTION: z.preprocess(trimmedOrUndefined, rules.OUTLOOK_ORG_CONNECTION.optional()),
  QUEUE_POLL_STALE_MINUTES: z.coerce.number().int().positive().default(10),
});

export type Env = z.infer<typeof schema>;

/** Thrown when required configuration is missing or invalid. The message lists variable names only. */
export class EnvConfigError extends Error {
  constructor(readonly variables: string[]) {
    super(`Invalid server environment. Missing or invalid: ${variables.join(", ")}`);
    this.name = "EnvConfigError";
  }
}

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    // Only variable names are reported, never values.
    throw new EnvConfigError([...new Set(parsed.error.issues.map((i) => i.path.join(".")))]);
  }
  cached = parsed.data;
  return cached;
}

/** For tests only. */
export function resetEnvCache(): void {
  cached = null;
}

export function adminEmails(): string[] {
  return env()
    .ADMIN_EMAILS.split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

export function allowedEmailDomains(): string[] {
  return env()
    .ALLOWED_EMAIL_DOMAINS.split(",")
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
}
