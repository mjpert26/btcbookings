import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decryptSecret, encryptSecret } from "@/server/crypto/aes";
import {
  BOOTSTRAP_KEYS,
  bootstrapStatus,
  isManagedKey,
  isSecretKey,
  KEY_INFO,
  last4,
  LAST4_MIN_LENGTH,
  MANAGED_KEYS,
  MAX_VALUE_LENGTH,
  parseSettingValue,
  PLAIN_KEYS,
  SECRET_KEYS,
  SETTING_GROUPS,
  settingAad,
  TURNSTILE_TEST_KEY_MESSAGE,
} from "@/server/settings/keys";

const MIGRATIONS_DIR = join(__dirname, "../../supabase/migrations");

/** The latest migration (by file name, the order they are applied in) that contains `marker`. */
function latestMigrationWith(marker: string): string {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort().reverse();
  for (const f of files) {
    const text = readFileSync(join(MIGRATIONS_DIR, f), "utf8");
    if (text.includes(marker)) return text;
  }
  throw new Error(`No migration contains ${marker}`);
}

/** The quoted key names inside the first `check (... in (...))` list that follows `marker` in the latest migration that has it. */
function quotedListAfter(marker: string): string[] {
  const migration = latestMigrationWith(marker);
  const start = migration.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  const open = migration.indexOf("in (", start);
  const close = migration.indexOf(")", open);
  return [...migration.slice(open, close).matchAll(/'([A-Z0-9_]+)'/g)].map((m) => m[1]);
}

describe("integration settings catalog", () => {
  it("manages exactly the agreed keys, split into secret and plain", () => {
    expect([...SECRET_KEYS].sort()).toEqual(
      [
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
      ].sort(),
    );
    expect([...PLAIN_KEYS].sort()).toEqual(
      [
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
      ].sort(),
    );
    for (const k of SECRET_KEYS) expect(isSecretKey(k)).toBe(true);
    for (const k of PLAIN_KEYS) expect(isSecretKey(k)).toBe(false);
  });

  it("never manages bootstrap secrets or the URLs the app sends signed requests to", () => {
    for (const name of ["DATABASE_URL", "TOKEN_ENCRYPTION_KEYS", "TOKEN_ENCRYPTION_ACTIVE_KID", "ENTRA_CLIENT_SECRET", "CRON_SECRET", "IP_HASH_SALT", "APP_BASE_URL", "MCP_BASE_URL", "ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "N8N_BASE_URL", "N8N_LEAD_WEBHOOK_PATH", "N8N_LEAD_ACTION_WEBHOOK_PATH", "N8N_LOOKUP_WEBHOOK_PATH", "N8N_HEADSHOT_WEBHOOK_PATH"]) {
      expect(isManagedKey(name)).toBe(false);
    }
    const managed = new Set<string>(MANAGED_KEYS);
    expect(BOOTSTRAP_KEYS.filter((b) => managed.has(b.name))).toEqual([]);
  });

  it("matches the check constraints of the migration", () => {
    expect(quotedListAfter("add constraint integration_settings_key_check").sort()).toEqual([...MANAGED_KEYS].sort());
    expect(quotedListAfter("add constraint integration_settings_secret_kind_check").sort()).toEqual([...SECRET_KEYS].sort());
  });

  it("puts every key in exactly one group and describes every key", () => {
    const grouped = SETTING_GROUPS.flatMap((g) => g.keys);
    expect([...grouped].sort()).toEqual([...MANAGED_KEYS].sort());
    expect(new Set(grouped).size).toBe(grouped.length);
    for (const k of MANAGED_KEYS) expect(KEY_INFO[k].label.length).toBeGreaterThan(0);
    expect(SETTING_GROUPS.map((g) => g.title)).toEqual([
      "Email (Resend)",
      "Text messages (Twilio)",
      "Text messages (SendBlue)",
      "Slack",
      "Bot protection (Turnstile)",
      "Salesforce and n8n",
      "Salesforce owner sync and no-shows",
      "Outlook organization connection",
    ]);
  });
});

describe("parseSettingValue", () => {
  it("trims and accepts valid values", () => {
    expect(parseSettingValue("SLACK_BOT_TOKEN", "  xoxb-123  ")).toEqual({ ok: true, value: "xoxb-123" });
    expect(parseSettingValue("SENDBLUE_FROM_NUMBER", "+15551234567")).toEqual({ ok: true, value: "+15551234567" });
    expect(parseSettingValue("EMAIL_FROM", "BTC <scheduling@bigthinkcapital.com>")).toEqual({ ok: true, value: "BTC <scheduling@bigthinkcapital.com>" });
    expect(parseSettingValue("SENDBLUE_WEBHOOK_SECRET", "a".repeat(16))).toMatchObject({ ok: true });
  });

  it("rejects empty, too long and multi-line values", () => {
    expect(parseSettingValue("RESEND_API_KEY", "")).toEqual({ ok: false, error: "Enter a value." });
    expect(parseSettingValue("RESEND_API_KEY", "   ")).toEqual({ ok: false, error: "Enter a value." });
    expect(parseSettingValue("RESEND_API_KEY", undefined)).toMatchObject({ ok: false });
    expect(parseSettingValue("RESEND_API_KEY", 42)).toMatchObject({ ok: false });
    expect(parseSettingValue("RESEND_API_KEY", "x".repeat(MAX_VALUE_LENGTH))).toMatchObject({ ok: true });
    expect(parseSettingValue("RESEND_API_KEY", "x".repeat(MAX_VALUE_LENGTH + 1))).toMatchObject({ ok: false, error: expect.stringContaining("4096") });
    expect(parseSettingValue("SLACK_BOT_TOKEN", "xoxb-1\nX-Injected: 1")).toMatchObject({ ok: false, error: expect.stringContaining("line breaks") });
    expect(parseSettingValue("EMAIL_FROM", "a\u0000b")).toMatchObject({ ok: false });
  });

  it("applies the same rule env.ts uses for the variable", () => {
    expect(parseSettingValue("SENDBLUE_FROM_NUMBER", "5551234567")).toEqual({
      ok: false,
      error: "Use E.164 format: a plus sign and 8 to 15 digits, for example +15551234567.",
    });
    expect(parseSettingValue("SENDBLUE_FROM_NUMBER", "+0555123456")).toMatchObject({ ok: false });
    expect(parseSettingValue("SENDBLUE_FROM_NUMBER", "+1 555 123 4567")).toMatchObject({ ok: false });
    expect(parseSettingValue("SENDBLUE_WEBHOOK_SECRET", "short-secret")).toEqual({ ok: false, error: "Use at least 16 characters." });
  });

  it("requires at least 32 characters for the n8n lookup token", () => {
    expect(parseSettingValue("N8N_LOOKUP_TOKEN", ` ${"t".repeat(32)} `)).toEqual({ ok: true, value: "t".repeat(32) });
    expect(parseSettingValue("N8N_LOOKUP_TOKEN", "t".repeat(31))).toEqual({ ok: false, error: "Use at least 32 characters." });
  });

  it("accepts a Slack channel id for booking posts and on/off for host messages", () => {
    expect(parseSettingValue("SLACK_BOOKINGS_CHANNEL", " C09220MLLK0 ")).toEqual({ ok: true, value: "C09220MLLK0" });
    expect(parseSettingValue("SLACK_BOOKINGS_CHANNEL", "G0123456789")).toMatchObject({ ok: true });
    expect(parseSettingValue("SLACK_BOOKINGS_CHANNEL", "#calendly-meetings")).toMatchObject({ ok: false, error: expect.stringContaining("channel id") });
    expect(parseSettingValue("SLACK_BOOKINGS_CHANNEL", "U0123456789")).toMatchObject({ ok: false });
    expect(parseSettingValue("SLACK_HOST_DMS", "on")).toEqual({ ok: true, value: "on" });
    expect(parseSettingValue("SLACK_HOST_DMS", "off")).toEqual({ ok: true, value: "off" });
    expect(parseSettingValue("SLACK_HOST_DMS", "yes")).toEqual({ ok: false, error: "Choose On or Off." });
    expect(KEY_INFO.SLACK_HOST_DMS.options?.map((o) => o.value)).toEqual(["on", "off"]);
    expect(isSecretKey("SLACK_BOOKINGS_CHANNEL")).toBe(false);
    expect(isSecretKey("SLACK_HOST_DMS")).toBe(false);
  });

  it("checks the shape of the Twilio settings", () => {
    const sid = "AC" + "0123456789abcdef".repeat(2);
    expect(parseSettingValue("TWILIO_ACCOUNT_SID", ` ${sid} `)).toEqual({ ok: true, value: sid });
    expect(parseSettingValue("TWILIO_ACCOUNT_SID", "SK" + sid.slice(2))).toMatchObject({ ok: false, error: expect.stringContaining("Account SID") });
    expect(parseSettingValue("TWILIO_AUTH_TOKEN", "a".repeat(32))).toMatchObject({ ok: true });
    expect(parseSettingValue("TWILIO_AUTH_TOKEN", "a".repeat(31))).toMatchObject({ ok: false, error: expect.stringContaining("32-character") });
    expect(parseSettingValue("TWILIO_FROM_NUMBER", "+18885550100")).toMatchObject({ ok: true });
    expect(parseSettingValue("TWILIO_FROM_NUMBER", "888-555-0100")).toMatchObject({ ok: false, error: expect.stringContaining("E.164") });
  });

  it("refuses Cloudflare's Turnstile test keys in production only", () => {
    const testKeys: [("TURNSTILE_SECRET_KEY" | "TURNSTILE_SITE_KEY"), string][] = [
      ["TURNSTILE_SECRET_KEY", "1x0000000000000000000000000000000AA"],
      ["TURNSTILE_SECRET_KEY", "2x0000000000000000000000000000000AA"],
      ["TURNSTILE_SECRET_KEY", "3x0000000000000000000000000000000AA"],
      ["TURNSTILE_SITE_KEY", "1x00000000000000000000AA"],
      ["TURNSTILE_SITE_KEY", "2x00000000000000000000AB"],
      ["TURNSTILE_SITE_KEY", "1x00000000000000000000BB"],
      ["TURNSTILE_SITE_KEY", "3x00000000000000000000FF"],
    ];
    for (const [key, value] of testKeys) {
      expect(parseSettingValue(key, value, { production: true })).toEqual({ ok: false, error: TURNSTILE_TEST_KEY_MESSAGE });
      expect(parseSettingValue(key, value, { production: false })).toEqual({ ok: true, value });
    }
    // Real keys start with 0x.
    expect(parseSettingValue("TURNSTILE_SECRET_KEY", "0x4AAAAAAABkMYinukE8nzYS_7Ca4oZYTlS", { production: true })).toMatchObject({ ok: true });
    expect(parseSettingValue("TURNSTILE_SITE_KEY", "0x4AAAAAAABkMYinukE8nzY", { production: true })).toMatchObject({ ok: true });
    // Other keys are not affected.
    expect(parseSettingValue("N8N_SIGNING_SECRET", "1x0000000000000000000000000000000AA", { production: true })).toMatchObject({ ok: true });
  });
});

describe("secret storage helpers", () => {
  it("binds a stored secret to its key name", () => {
    const enc = encryptSecret("xoxb-panel-token", settingAad("SLACK_BOT_TOKEN"));
    expect(decryptSecret(enc, settingAad("SLACK_BOT_TOKEN"))).toBe("xoxb-panel-token");
    // The same ciphertext copied to another key's row does not decrypt.
    expect(() => decryptSecret(enc, settingAad("RESEND_API_KEY"))).toThrow();
    expect(() => decryptSecret(enc)).toThrow();
  });

  it("keeps only the last four characters for display, and none of a short secret", () => {
    expect(LAST4_MIN_LENGTH).toBe(16);
    expect(last4("re_abcdefghi_1234")).toBe("1234");
    expect(last4("x".repeat(12) + "WXYZ")).toBe("WXYZ");
    expect(last4("x".repeat(11) + "WXYZ")).toBeNull();
    expect(last4("shortK3y")).toBeNull();
    expect(last4("abcd")).toBeNull();
    expect(last4("abc")).toBeNull();
  });

  it("reports whether bootstrap variables are set, never their values", () => {
    const status = bootstrapStatus({ DATABASE_URL: "postgres://user:pw@host/db", CRON_SECRET: "  ", APP_BASE_URL: "https://x" });
    expect(status.find((s) => s.name === "DATABASE_URL")).toEqual({ name: "DATABASE_URL", required: true, set: true });
    expect(status.find((s) => s.name === "CRON_SECRET")?.set).toBe(false);
    expect(status.find((s) => s.name === "MCP_BASE_URL")).toEqual({ name: "MCP_BASE_URL", required: false, set: false });
    expect(JSON.stringify(status)).not.toContain("postgres://");
  });
});

describe("launch switch values", () => {
  const now = new Date("2026-12-10T12:00:00Z");

  it("accepts the switch choices in any case and stores them in lower case", () => {
    expect(parseSettingValue("REP_NO_SHOW_MODE", " Record ", { now })).toEqual({ ok: true, value: "record" });
    expect(parseSettingValue("REP_NO_SHOW_MODE", "NOTIFY", { now })).toEqual({ ok: true, value: "notify" });
    expect(parseSettingValue("SF_LEAD_OWNER_SYNC", "On", { now })).toEqual({ ok: true, value: "on" });
    expect(parseSettingValue("SF_LEAD_ID_MATCH", "off", { now })).toEqual({ ok: true, value: "off" });
    expect(parseSettingValue("REP_NO_SHOW_SF_TASK", "OFF", { now })).toEqual({ ok: true, value: "off" });
  });

  it("refuses other values with the key's message", () => {
    expect(parseSettingValue("REP_NO_SHOW_MODE", "shadow", { now })).toEqual({ ok: false, error: "Choose Off, Record or Notify." });
    expect(parseSettingValue("SF_LEAD_OWNER_SYNC", "yes", { now })).toEqual({ ok: false, error: "Choose On or Off." });
  });

  it("accepts REP_NO_SHOW_SINCE up to 24 hours in the past and in the future", () => {
    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-10T03:00:00Z", { now })).toEqual({ ok: true, value: "2026-12-10T03:00:00Z" });
    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-09T12:00:00Z", { now })).toMatchObject({ ok: true });
    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-11T09:00:00-05:00", { now })).toMatchObject({ ok: true });
  });

  it("refuses REP_NO_SHOW_SINCE older than 24 hours or without a zone", () => {
    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-09T11:59:59Z", { now })).toEqual({
      ok: false,
      error: "Use a time no more than 24 hours in the past, so turning the checks on never judges older meetings.",
    });
    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-10 03:00", { now })).toEqual({
      ok: false,
      error: "Use an ISO date and time with a zone, for example 2026-12-10T03:00:00Z.",
    });
  });
});
