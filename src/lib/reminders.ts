/**
 * Reminder choices for the booking page editor. Shared by the client form and the server
 * action so the labels and allowed values stay in one place.
 */

export const MERCHANT_REMINDER_CHANNELS = [
  { value: "email", label: "Email" },
  { value: "sms", label: "Text message (SMS)" },
] as const;

export const AGENT_REMINDER_CHANNELS = [
  { value: "email", label: "Email" },
  { value: "slack", label: "Slack direct message" },
  { value: "sms", label: "Text message (SMS)" },
] as const;

export const AGENT_REMINDER_CHOICES = [
  { value: 5, label: "5 minutes before" },
  { value: 15, label: "15 minutes before" },
  { value: 30, label: "30 minutes before" },
  { value: 60, label: "1 hour before" },
  { value: 1440, label: "1 day before" },
] as const;

export type MerchantChannelValue = (typeof MERCHANT_REMINDER_CHANNELS)[number]["value"];
export type AgentChannelValue = (typeof AGENT_REMINDER_CHANNELS)[number]["value"];

/**
 * Defaults for a new booking page: merchant reminders by email and text message, no agent
 * reminders. Merchant texts go only to people who check the consent box on the booking form.
 * The column default of app.event_types.merchant_reminder_channels matches (migration
 * 20261203170000_merchant_sms_default.sql).
 */
export const DEFAULT_MERCHANT_CHANNELS: MerchantChannelValue[] = ["email", "sms"];
export const DEFAULT_AGENT_CHANNELS: AgentChannelValue[] = [];
export const DEFAULT_AGENT_OFFSETS: number[] = [15];

/** The text message channel value, shared by merchant and agent reminders. */
export const SMS_CHANNEL = "sms";

/**
 * Shown in the editor, and returned by the save action, while the SMS provider is not ready
 * (credentials, sending number and reply webhook verification in Admin > Settings).
 */
export const SMS_UNAVAILABLE_MESSAGE = "Text message reminders are unavailable until an admin finishes the SMS provider setup in Admin > Settings.";

/** True when `next` turns on text messages that `saved` does not have. */
export function turnsOnSms(saved: readonly string[], next: readonly string[]): boolean {
  return next.includes(SMS_CHANNEL) && !saved.includes(SMS_CHANNEL);
}
