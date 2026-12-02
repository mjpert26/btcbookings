import { describe, expect, it } from "vitest";
import { IntegrationSettingUnavailableError, type IntegrationConfig } from "@/server/settings/integrations";
import { MANAGED_KEYS, type ManagedKey } from "@/server/settings/keys";
import { SMS_REQUIRED_SETTINGS, smsReadiness } from "@/server/sms/readiness";
import { SMS_UNAVAILABLE_MESSAGE, turnsOnSms } from "@/lib/reminders";

const TWILIO = {
  TWILIO_ACCOUNT_SID: "AC" + "0123456789abcdef".repeat(2),
  TWILIO_AUTH_TOKEN: "a".repeat(32),
  TWILIO_FROM_NUMBER: "+18885550100",
};
const SENDBLUE = {
  SENDBLUE_API_KEY: "sb-key-id",
  SENDBLUE_API_SECRET: "sb-secret-key",
  SENDBLUE_FROM_NUMBER: "+12125550100",
  SENDBLUE_WEBHOOK_SECRET: "sb-webhook-secret",
};

function without<T extends Record<string, string>>(values: T, key: keyof T): Partial<T> {
  const copy: Partial<T> = { ...values };
  delete copy[key];
  return copy;
}

/** A resolved configuration with only the given values set. */
function config(values: Partial<Record<ManagedKey, string>>, unavailable: readonly ManagedKey[] = []): IntegrationConfig {
  const base = Object.fromEntries(MANAGED_KEYS.map((k) => [k, undefined])) as Record<ManagedKey, string | undefined>;
  return { ...base, EMAIL_FROM: "BTC <noreply@example.com>", ...values, unavailable } as IntegrationConfig;
}

describe("smsReadiness", () => {
  it("requires credentials, a sending number and reply verification for each provider", () => {
    expect(SMS_REQUIRED_SETTINGS).toEqual({
      twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"],
      sendblue: ["SENDBLUE_API_KEY", "SENDBLUE_API_SECRET", "SENDBLUE_FROM_NUMBER", "SENDBLUE_WEBHOOK_SECRET"],
    });
  });

  it("is ready when the active provider has every required setting", () => {
    expect(smsReadiness(config(SENDBLUE))).toEqual({ ready: true, provider: "sendblue" });
    expect(smsReadiness(config(TWILIO))).toEqual({ ready: true, provider: "twilio" });
  });

  it("lists every missing setting when nothing is configured", () => {
    expect(smsReadiness(config({}))).toEqual({
      ready: false,
      provider: "sendblue",
      missing: ["SENDBLUE_API_KEY", "SENDBLUE_API_SECRET", "SENDBLUE_FROM_NUMBER", "SENDBLUE_WEBHOOK_SECRET"],
    });
  });

  it("is not ready without SendBlue's sending number or reply webhook secret", () => {
    expect(smsReadiness(config(without(SENDBLUE, "SENDBLUE_WEBHOOK_SECRET")))).toEqual({ ready: false, provider: "sendblue", missing: ["SENDBLUE_WEBHOOK_SECRET"] });
    expect(smsReadiness(config(without(SENDBLUE, "SENDBLUE_FROM_NUMBER")))).toEqual({ ready: false, provider: "sendblue", missing: ["SENDBLUE_FROM_NUMBER"] });
  });

  it("does not fall back to a complete SendBlue setup once the Twilio Account SID is set", () => {
    expect(smsReadiness(config({ ...SENDBLUE, ...without(TWILIO, "TWILIO_FROM_NUMBER") }))).toEqual({ ready: false, provider: "twilio", missing: ["TWILIO_FROM_NUMBER"] });
    expect(smsReadiness(config({ ...SENDBLUE, TWILIO_ACCOUNT_SID: TWILIO.TWILIO_ACCOUNT_SID }))).toEqual({
      ready: false,
      provider: "twilio",
      missing: ["TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"],
    });
  });

  it("throws while a setting it depends on cannot be read", () => {
    // No read of Admin > Settings has succeeded, so every key may be set there, including a
    // Twilio Account SID that would make Twilio the provider.
    expect(() => smsReadiness(config(SENDBLUE, MANAGED_KEYS))).toThrow(IntegrationSettingUnavailableError);
    expect(() => smsReadiness(config({}, MANAGED_KEYS))).toThrow(IntegrationSettingUnavailableError);
    expect(smsReadiness(config(TWILIO, MANAGED_KEYS))).toEqual({ ready: true, provider: "twilio" });
    // One stored secret does not decrypt.
    expect(() => smsReadiness(config(without(SENDBLUE, "SENDBLUE_WEBHOOK_SECRET"), ["SENDBLUE_WEBHOOK_SECRET"]))).toThrow(
      expect.objectContaining({ name: "IntegrationSettingUnavailableError", key: "SENDBLUE_WEBHOOK_SECRET" }),
    );
  });

  it("is not ready when a setting is known to be missing, even if another cannot be read", () => {
    expect(smsReadiness(config({ SENDBLUE_API_KEY: "k", SENDBLUE_API_SECRET: "s" }, ["SENDBLUE_WEBHOOK_SECRET"]))).toEqual({
      ready: false,
      provider: "sendblue",
      missing: ["SENDBLUE_FROM_NUMBER"],
    });
  });
});

describe("turnsOnSms", () => {
  it("is true only when text messages are added", () => {
    expect(turnsOnSms(["email"], ["email", "sms"])).toBe(true);
    expect(turnsOnSms([], ["sms"])).toBe(true);
    expect(turnsOnSms(["email", "sms"], ["email", "sms"])).toBe(false);
    expect(turnsOnSms(["email", "sms"], ["email"])).toBe(false);
    expect(turnsOnSms(["email"], ["email", "slack"])).toBe(false);
  });

  it("explains where the setup is finished", () => {
    expect(SMS_UNAVAILABLE_MESSAGE).toContain("Admin > Settings");
  });
});
