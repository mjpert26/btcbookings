import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DEFAULT_AGENT_CHANNELS, DEFAULT_MERCHANT_CHANNELS, SMS_UNAVAILABLE_MESSAGE, turnsOnSms } from "@/lib/reminders";
import { NEW_EVENT_TYPE, toFormValues } from "@/app/(app)/event-types/_values";
import { EventTypeForm } from "@/app/(app)/event-types/EventTypeForm";
import type { EventTypeRow } from "@/server/scheduling/resolve";

/** The rendered <input> of a reminder channel checkbox, found by its name and value. */
function channelInput(html: string, name: string, value: string): string {
  const input = [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).find((tag) => tag.includes(`name="${name}"`) && tag.includes(`value="${value}"`));
  if (!input) throw new Error(`no ${name}=${value} checkbox`);
  return input;
}

function renderNewPageForm(smsAvailable: boolean): string {
  return renderToString(
    createElement(EventTypeForm, {
      action: async () => ({ status: "idle" }) as never,
      values: NEW_EVENT_TYPE,
      mode: "create",
      ownerOptions: [{ value: "me", label: "Me" }],
      defaultOwner: "me",
      isTeam: false,
      schedules: [],
      smsAvailable,
    }),
  );
}

describe("default merchant reminder channels", () => {
  it("are Email and SMS for a new booking page", () => {
    expect(DEFAULT_MERCHANT_CHANNELS).toEqual(["email", "sms"]);
    expect(NEW_EVENT_TYPE.merchantReminderChannels).toEqual(["email", "sms"]);
    // Agent reminders and the reminder times are unchanged.
    expect(DEFAULT_AGENT_CHANNELS).toEqual([]);
    expect(NEW_EVENT_TYPE.agentReminderChannels).toEqual([]);
    expect(NEW_EVENT_TYPE.reminders).toEqual([1440, 60]);
  });

  it("are used by the editor when a row has no reminder channel columns", () => {
    const row = { reminder_offsets_min: [1440, 60], durations: [30], default_duration: 30 } as unknown as EventTypeRow;
    expect(toFormValues(row, [], []).merchantReminderChannels).toEqual(["email", "sms"]);
  });

  it("do not count as turning text messages on for a new page", () => {
    // createEventTypeAction compares the form with the defaults while the provider is not ready.
    expect(turnsOnSms(DEFAULT_MERCHANT_CHANNELS, NEW_EVENT_TYPE.merchantReminderChannels)).toBe(false);
    expect(turnsOnSms(DEFAULT_MERCHANT_CHANNELS, ["email"])).toBe(false);
    expect(turnsOnSms(DEFAULT_AGENT_CHANNELS, ["email", "sms"])).toBe(true);
  });

  it("render the merchant text message checkbox checked on a new page", () => {
    for (const smsAvailable of [true, false]) {
      const html = renderNewPageForm(smsAvailable);
      const sms = channelInput(html, "merchantReminderChannels", "sms");
      expect(sms).toMatch(/\schecked=""/);
      // The default stays on and can be saved while the provider is not ready.
      expect(sms).not.toMatch(/\sdisabled=""/);
      expect(channelInput(html, "merchantReminderChannels", "email")).toMatch(/\schecked=""/);
      // Agent texts stay off, and cannot be turned on until the provider is ready.
      const agentSms = channelInput(html, "agentReminderChannels", "sms");
      expect(agentSms).not.toMatch(/\schecked=""/);
      expect(/\sdisabled=""/.test(agentSms)).toBe(!smsAvailable);
      // The notice explains that texts wait for the provider (the text is HTML-escaped).
      expect(html.includes(SMS_UNAVAILABLE_MESSAGE.replace(">", "&gt;"))).toBe(!smsAvailable);
    }
  });
});
