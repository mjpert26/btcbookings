import "server-only";
import { IntegrationSettingUnavailableError, integrationSettings, settingUnavailable, type IntegrationConfig } from "@/server/settings/integrations";
import type { ManagedKey } from "@/server/settings/keys";

export type SmsProvider = "twilio" | "sendblue";

/**
 * Settings the active provider needs before any text may go out: its credentials, its
 * sending number, and what verifies its reply webhook, so that STOP replies reach
 * app.sms_opt_outs. Twilio signs replies with the auth token; SendBlue sends
 * SENDBLUE_WEBHOOK_SECRET.
 */
export const SMS_REQUIRED_SETTINGS = {
  twilio: ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_FROM_NUMBER"],
  sendblue: ["SENDBLUE_API_KEY", "SENDBLUE_API_SECRET", "SENDBLUE_FROM_NUMBER", "SENDBLUE_WEBHOOK_SECRET"],
} as const satisfies Record<SmsProvider, readonly ManagedKey[]>;

export type SmsReadiness = { ready: true; provider: SmsProvider } | { ready: false; provider: SmsProvider; missing: ManagedKey[] };

/**
 * The provider texts go through: Twilio when TWILIO_ACCOUNT_SID is set, SendBlue otherwise.
 * Throws when that cannot be determined because the settings could not be read.
 */
export function smsProvider(config: IntegrationConfig): SmsProvider {
  if (config.TWILIO_ACCOUNT_SID) return "twilio";
  if (settingUnavailable(config, "TWILIO_ACCOUNT_SID")) throw new IntegrationSettingUnavailableError("TWILIO_ACCOUNT_SID");
  return "sendblue";
}

/**
 * Whether the active provider has every setting in SMS_REQUIRED_SETTINGS, from the resolved
 * configuration (Admin > Settings, else Vercel). Lists the settings that are not set. Throws
 * IntegrationSettingUnavailableError when the answer depends on a setting that could not be
 * read.
 */
export function smsReadiness(config: IntegrationConfig): SmsReadiness {
  const provider = smsProvider(config);
  const missing: ManagedKey[] = [];
  let unreadable: ManagedKey | null = null;
  for (const key of SMS_REQUIRED_SETTINGS[provider]) {
    if (config[key]) continue;
    if (settingUnavailable(config, key)) unreadable ??= key;
    else missing.push(key);
  }
  if (missing.length) return { ready: false, provider, missing };
  if (unreadable) throw new IntegrationSettingUnavailableError(unreadable);
  return { ready: true, provider };
}

/**
 * For the event type editor: whether text message reminder channels may be turned on. False
 * when the active provider is not ready or its settings could not be read.
 */
export async function smsChannelsAvailable(): Promise<boolean> {
  try {
    return smsReadiness(await integrationSettings()).ready;
  } catch (err) {
    if (err instanceof IntegrationSettingUnavailableError) return false;
    throw err;
  }
}
