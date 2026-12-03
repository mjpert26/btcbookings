import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { encryptWith, parseKeyRing } from "@/server/crypto/aes";
import { settingAad } from "@/server/settings/keys";

// Server actions read the signed-in user, request headers and the cache; stand those in.
const current = vi.hoisted(() => ({ user: null as SessionUser | null }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  requireUser: async () => current.user,
}));

const { createEventTypeAction, updateEventTypeAction } = await import("@/app/(app)/event-types/_actions");
const { createBooking } = await import("@/server/booking/create");
const { loadPublicEventType, toPublicEventType } = await import("@/server/booking/load");
const { resetEnvCache } = await import("@/server/env");
const { resetIntegrationSettingsCache } = await import("@/server/settings/integrations");
const { setIntegrationSetting } = await import("@/server/settings/admin");
const { smsChannelsAvailable } = await import("@/server/sms/readiness");
const { handleSmsSend, SmsNotConfiguredError } = await import("@/server/sms/jobs");
const { setSmsTransport } = await import("@/server/sms/send");
const { SMS_UNAVAILABLE_MESSAGE } = await import("@/lib/reminders");

let sql: Sql;
const ctx = { log: () => {} };
const IDLE = { status: "idle" } as never;

const SENDBLUE_ENV = {
  SENDBLUE_API_KEY: "sb-env-key-id",
  SENDBLUE_API_SECRET: "sb-env-secret-key",
  SENDBLUE_FROM_NUMBER: "+12125550100",
};
const WEBHOOK_SECRET = "sb-webhook-secret-0000";

beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  // A real provider is used: no test transport stands in for it.
  setSmsTransport(null);
  resetEnvCache();
  resetIntegrationSettingsCache();
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

/** Sets the SendBlue credentials and sending number in the environment, without the reply webhook secret. */
function sendblueEnvWithoutWebhookSecret() {
  for (const [k, v] of Object.entries(SENDBLUE_ENV)) vi.stubEnv(k, v);
  resetEnvCache();
  resetIntegrationSettingsCache();
}

function sendblueEnvReady() {
  sendblueEnvWithoutWebhookSecret();
  vi.stubEnv("SENDBLUE_WEBHOOK_SECRET", WEBHOOK_SECRET);
  resetEnvCache();
  resetIntegrationSettingsCache();
}

/**
 * SendBlue credentials and sending number in the environment, and a reply webhook secret
 * saved in Admin > Settings that no longer decrypts, so readiness cannot be determined.
 */
async function sendblueWebhookSecretUnreadable() {
  sendblueEnvWithoutWebhookSecret();
  const admin = await makeUser(sql, { role: "admin" });
  const removedRing = parseKeyRing(`k9:${Buffer.alloc(32, 9).toString("base64")}`, "k9");
  await sql`
    insert into app.integration_settings (key, is_secret, value_enc, last4, updated_by)
    values ('SENDBLUE_WEBHOOK_SECRET', true, ${encryptWith(removedRing, WEBHOOK_SECRET, settingAad("SENDBLUE_WEBHOOK_SECRET"))}, '0000', ${admin.id})
  `;
  resetIntegrationSettingsCache();
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

async function adminSession(): Promise<SessionUser> {
  const u = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  return { id: u.id, email: u.email, name: "Ada Admin", slug: u.id, role: "admin", timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: null, impersonator: null };
}

function signIn(u: { id: string; email: string }) {
  current.user = { id: u.id, email: u.email, name: "Signed In", slug: "signed-in", role: "user", timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: "healthy", impersonator: null };
}

function form(fields: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const item of Array.isArray(v) ? v : [v]) fd.append(k, item);
  return fd;
}

function eventForm(over: Record<string, string | string[]> = {}) {
  return form({
    name: "Intro call",
    slug: "intro",
    descriptionEn: "",
    descriptionEs: "",
    durations: ["30"],
    defaultDuration: "30",
    locationType: "teams",
    locationDetail: "",
    scheduleId: "",
    bufferBefore: "0",
    bufferAfter: "0",
    minNotice: "0",
    maxPerDay: "",
    bookingWindowDays: "60",
    slotInterval: "",
    reminders: ["1440", "60"],
    merchantReminderChannels: ["email"],
    agentReminders: ["15"],
    isActive: "on",
    isListed: "on",
    brandAccent: "",
    questions: "[]",
    hosts: "[]",
    ...over,
  });
}

async function channels(eventTypeId: string) {
  const [row] = await sql<{ merchant_reminder_channels: string[]; agent_reminder_channels: string[] }[]>`
    select merchant_reminder_channels, agent_reminder_channels from app.event_types where id = ${eventTypeId}
  `;
  return row;
}

describe("SMS provider readiness from the settings resolver", () => {
  it("requires SendBlue's reply webhook secret, and Admin > Settings can complete an environment setup", async () => {
    expect(await smsChannelsAvailable()).toBe(false);
    sendblueEnvWithoutWebhookSecret();
    expect(await smsChannelsAvailable()).toBe(false);

    const admin = await adminSession();
    await setIntegrationSetting(admin, "SENDBLUE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    expect(await smsChannelsAvailable()).toBe(true);

    // A Twilio Account SID in Admin > Settings makes Twilio the provider, which is incomplete.
    await setIntegrationSetting(admin, "TWILIO_ACCOUNT_SID", "AC" + "0123456789abcdef".repeat(2));
    expect(await smsChannelsAvailable()).toBe(false);
    await setIntegrationSetting(admin, "TWILIO_AUTH_TOKEN", "a".repeat(32));
    await setIntegrationSetting(admin, "TWILIO_FROM_NUMBER", "+18885550100");
    expect(await smsChannelsAvailable()).toBe(true);
  });
});

describe("event type editor while the SMS provider is not ready", () => {
  it("rejects a new event type with agent text reminders, and keeps the default merchant texts", async () => {
    const host = await makeHost(sql);
    signIn(host);
    const agent = await createEventTypeAction(IDLE, eventForm({ owner: "me", agentReminderChannels: ["email", "sms"] }));
    expect(agent).toMatchObject({ status: "error", message: SMS_UNAVAILABLE_MESSAGE, fieldErrors: { agentReminderChannels: SMS_UNAVAILABLE_MESSAGE } });
    expect(await sql`select 1 from app.event_types`).toHaveLength(0);

    // Merchant texts are on by default for a new page, so they are saved; they are held back until the provider is ready.
    await expect(createEventTypeAction(IDLE, eventForm({ owner: "me", merchantReminderChannels: ["email", "sms"] }))).rejects.toThrow(/^redirect:\/event-types\//);
    const [created] = await sql<{ id: string }[]>`select id from app.event_types where slug = 'intro'`;
    expect(await channels(created.id)).toEqual({ merchant_reminder_channels: ["email", "sms"], agent_reminder_channels: [] });

    // Without text messages the event type is created as before.
    await expect(createEventTypeAction(IDLE, eventForm({ owner: "me", slug: "intro-email", agentReminderChannels: ["email"] }))).rejects.toThrow(/^redirect:\/event-types\//);
    expect(await sql`select 1 from app.event_types`).toHaveLength(2);
  });

  it("rejects turning text messages on for an existing event type and changes nothing", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro", name: "Intro call" });
    // A page whose merchant texts were turned off.
    await sql`update app.event_types set merchant_reminder_channels = '{email}' where id = ${ev.id}`;
    signIn(host);

    const merchant = await updateEventTypeAction(ev.id, IDLE, eventForm({ name: "Renamed", merchantReminderChannels: ["email", "sms"] }));
    expect(merchant).toMatchObject({ status: "error", fieldErrors: { merchantReminderChannels: SMS_UNAVAILABLE_MESSAGE } });
    const agent = await updateEventTypeAction(ev.id, IDLE, eventForm({ name: "Renamed", agentReminderChannels: ["sms"] }));
    expect(agent).toMatchObject({ status: "error", fieldErrors: { agentReminderChannels: SMS_UNAVAILABLE_MESSAGE } });

    const [row] = await sql<{ name: string }[]>`select name from app.event_types where id = ${ev.id}`;
    expect(row.name).toBe("Intro call");
    expect(await channels(ev.id)).toEqual({ merchant_reminder_channels: ["email"], agent_reminder_channels: [] });
    expect(await sql`select 1 from app.audit_log where entity_id = ${ev.id}`).toHaveLength(0);
  });

  it("keeps text messages that were already on, and lets them be turned off", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro", name: "Intro call" });
    await sql`update app.event_types set merchant_reminder_channels = '{email,sms}', agent_reminder_channels = '{sms}' where id = ${ev.id}`;
    signIn(host);

    const keep = await updateEventTypeAction(ev.id, IDLE, eventForm({ name: "Renamed", merchantReminderChannels: ["email", "sms"], agentReminderChannels: ["sms"] }));
    expect(keep).toMatchObject({ status: "success" });
    expect(await channels(ev.id)).toEqual({ merchant_reminder_channels: ["email", "sms"], agent_reminder_channels: ["sms"] });

    const off = await updateEventTypeAction(ev.id, IDLE, eventForm({ name: "Renamed", merchantReminderChannels: ["email"] }));
    expect(off).toMatchObject({ status: "success" });
    expect(await channels(ev.id)).toEqual({ merchant_reminder_channels: ["email"], agent_reminder_channels: [] });

    // Once off, it cannot be turned back on until the provider is ready.
    const again = await updateEventTypeAction(ev.id, IDLE, eventForm({ name: "Renamed", merchantReminderChannels: ["email", "sms"] }));
    expect(again).toMatchObject({ status: "error", fieldErrors: { merchantReminderChannels: SMS_UNAVAILABLE_MESSAGE } });
  });

  it("accepts text messages once the provider is ready", async () => {
    sendblueEnvReady();
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro", name: "Intro call" });
    signIn(host);
    const res = await updateEventTypeAction(ev.id, IDLE, eventForm({ merchantReminderChannels: ["email", "sms"], agentReminderChannels: ["sms"] }));
    expect(res).toMatchObject({ status: "success" });
    expect(await channels(ev.id)).toEqual({ merchant_reminder_channels: ["email", "sms"], agent_reminder_channels: ["sms"] });
  });

  it("treats settings that cannot be read as not ready", async () => {
    await sendblueWebhookSecretUnreadable();
    expect(await smsChannelsAvailable()).toBe(false);
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro", name: "Intro call" });
    await sql`update app.event_types set merchant_reminder_channels = '{email}' where id = ${ev.id}`;
    signIn(host);

    const res = await updateEventTypeAction(ev.id, IDLE, eventForm({ merchantReminderChannels: ["email", "sms"] }));
    expect(res).toMatchObject({ status: "error", fieldErrors: { merchantReminderChannels: SMS_UNAVAILABLE_MESSAGE } });
    expect(await channels(ev.id)).toEqual({ merchant_reminder_channels: ["email"], agent_reminder_channels: [] });
  });
});

describe("SMS consent on the public booking page", () => {
  it("is offered only when the page sends merchant texts and the provider is ready", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { slug: "intro", name: "Intro call" });
    const consentOffered = async () => {
      resetIntegrationSettingsCache();
      const loaded = await loadPublicEventType(sql, { kind: "user", slug: host.slug }, ev.slug, "en");
      return (await toPublicEventType(sql, loaded!)).smsReminders;
    };

    sendblueEnvReady();
    // Merchant texts are on by default.
    expect(await consentOffered()).toBe(true);

    await sql`update app.event_types set merchant_reminder_channels = '{email}' where id = ${ev.id}`;
    expect(await consentOffered()).toBe(false);

    await sql`update app.event_types set merchant_reminder_channels = '{email,sms}' where id = ${ev.id}`;
    expect(await consentOffered()).toBe(true);

    // Provider missing a setting: no text would go out, so the checkbox is hidden.
    vi.unstubAllEnvs();
    sendblueEnvWithoutWebhookSecret();
    expect(await consentOffered()).toBe(false);

    // Settings that cannot be read count as not ready.
    await sendblueWebhookSecretUnreadable();
    expect(await consentOffered()).toBe(false);
  });
});

describe("sms_send while the SMS provider is not ready", () => {
  async function merchantTextJob() {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    await sql`update app.event_types set merchant_reminder_channels = '{email,sms}', reminder_offsets_min = '{1440,60}' where id = ${ev.id}`;
    const start = futureSlot(3);
    const res = await createBooking({
      owner: { kind: "user", slug: host.slug },
      eventSlug: ev.slug,
      language: "en",
      start,
      durationMin: 30,
      ...invitee({ name: "Pat Smith" }),
      phone: "(212) 555-0142",
      smsConsent: true,
    });
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where booking_id = ${res.bookingId} and kind = 'sms_send' and idempotency_key = ${`${res.bookingId}:sms:invitee:60`}
    `;
    expect(j).toBeDefined();
    return { job: j, now: Date.parse(start) - 60 * 60_000 };
  }

  type LogRow = { fingerprint: string; source: string; route: string; error_name: string; occurrences: number; context: Record<string, unknown> };
  const errorLog = () => sql<LogRow[]>`select fingerprint, source, route, error_name, occurrences, context from app.error_log`;

  function fakeSendblue() {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ status: "QUEUED", message_handle: "mh_1" }), { status: 200, headers: { "content-type": "application/json" } });
    });
    return calls;
  }

  it("finishes as skipped for configuration and records one error log entry", async () => {
    sendblueEnvWithoutWebhookSecret();
    const http = fakeSendblue();
    const { job, now } = await merchantTextJob();

    const expected = { result: { skipped: "sms_not_configured", provider: "sendblue", missing: ["SENDBLUE_WEBHOOK_SECRET"] } };
    expect(await handleSmsSend(job, ctx, { sql, now })).toEqual(expected);
    expect(await handleSmsSend(job, ctx, { sql, now })).toEqual(expected);
    expect(http).toHaveLength(0);

    const rows = await errorLog();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      source: "job",
      route: "sms_send",
      error_name: "SmsNotConfiguredError",
      occurrences: 2,
      context: { jobKind: "sms_send", provider: "sendblue", missingSettings: ["SENDBLUE_WEBHOOK_SECRET"] },
    });
    expect(rows[0].fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(new SmsNotConfiguredError().message).toContain("Admin > Settings");
    // The number is never stored.
    expect(JSON.stringify(rows)).not.toContain("555");
  });

  it("sends once Admin > Settings completes the setup", async () => {
    sendblueEnvWithoutWebhookSecret();
    const http = fakeSendblue();
    const { job, now } = await merchantTextJob();
    expect(await handleSmsSend(job, ctx, { sql, now })).toMatchObject({ result: { skipped: "sms_not_configured" } });

    await setIntegrationSetting(await adminSession(), "SENDBLUE_WEBHOOK_SECRET", WEBHOOK_SECRET);
    expect(await handleSmsSend(job, ctx, { sql, now })).toEqual({ result: { sent: true, providerId: "mh_1", status: "QUEUED" } });
    expect(http).toHaveLength(1);
    expect(JSON.parse(String(http[0].init.body))).toMatchObject({ number: "+12125550142", from_number: "+12125550100" });
  });

  it("holds back host texts as well", async () => {
    sendblueEnvWithoutWebhookSecret();
    const http = fakeSendblue();
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    await sql`update app.event_types set agent_reminder_channels = '{sms}', agent_reminder_offsets_min = '{15}' where id = ${ev.id}`;
    await sql`update app.user_settings set sms_phone = '+13105550199' where user_id = ${host.id}`;
    const start = futureSlot(3);
    const res = await createBooking({
      owner: { kind: "user", slug: host.slug },
      eventSlug: ev.slug,
      language: "en",
      start,
      durationMin: 30,
      ...invitee({ name: "Pat Smith" }),
    });
    const [job] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where kind = 'sms_send' and idempotency_key = ${`${res.bookingId}:sms:${host.id}:15`}
    `;
    expect(job).toBeDefined();

    expect(await handleSmsSend(job, ctx, { sql, now: Date.parse(start) - 15 * 60_000 })).toEqual({
      result: { skipped: "sms_not_configured", provider: "sendblue", missing: ["SENDBLUE_WEBHOOK_SECRET"] },
    });
    expect(http).toHaveLength(0);
    expect(await errorLog()).toHaveLength(1);
  });

  it("fails the job so it is retried while a setting cannot be read", async () => {
    const { job, now } = await merchantTextJob();
    await sendblueWebhookSecretUnreadable();
    const http = fakeSendblue();

    await expect(handleSmsSend(job, ctx, { sql, now })).rejects.toMatchObject({
      name: "IntegrationSettingUnavailableError",
      key: "SENDBLUE_WEBHOOK_SECRET",
    });
    expect(http).toHaveLength(0);
    // Not reported as missing configuration: the secret may be set and only unreadable here.
    expect(await errorLog()).toHaveLength(0);
  });
});
