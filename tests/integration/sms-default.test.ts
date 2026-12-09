import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";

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

const { createEventTypeAction, createSpanishVariantAction } = await import("@/app/(app)/event-types/_actions");
const { NEW_EVENT_TYPE } = await import("@/app/(app)/event-types/_values");
const { DEFAULT_MERCHANT_CHANNELS, SMS_UNAVAILABLE_MESSAGE } = await import("@/lib/reminders");
const { createBooking } = await import("@/server/booking/create");
const { loadPublicEventType, toPublicEventType } = await import("@/server/booking/load");
const { DEFAULT_REMINDER_SETTINGS, enqueueAllReminders } = await import("@/server/booking/side-effects");
const { handleSmsSend } = await import("@/server/sms/jobs");
const { setSmsTransport } = await import("@/server/sms/send");
const { resetEnvCache } = await import("@/server/env");
const { resetIntegrationSettingsCache } = await import("@/server/settings/integrations");
const { createApiKey } = await import("@/server/oauth/server");
const { POST: eventTypesPOST } = await import("@/app/api/v1/event-types/route");
const { POST: mcpPOST } = await import("@/app/api/mcp/route");
const { importCalendly } = await import("@/server/import/calendly/run");
const { snapshotSchema } = await import("@/server/import/calendly/map");

const MIGRATION = "20261203180000_merchant_sms_default.sql";
const MIGRATIONS_DIR = path.resolve(__dirname, "../../supabase/migrations");

let sql: Sql;
const ctx = { log: () => {} };
const IDLE = { status: "idle" } as never;
const texts: { to: string; content: string }[] = [];

beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  texts.length = 0;
  setSmsTransport(async (m) => {
    texts.push({ to: m.to, content: m.content });
    return { messageHandle: "mh_test", status: "QUEUED", skipped: false };
  });
  resetEnvCache();
  resetIntegrationSettingsCache();
});
afterEach(() => {
  setSmsTransport(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

/** SendBlue fully configured in the environment, so smsChannelsAvailable() is true. */
function smsProviderReady() {
  vi.stubEnv("SENDBLUE_API_KEY", "sb-env-key-id");
  vi.stubEnv("SENDBLUE_API_SECRET", "sb-env-secret-key");
  vi.stubEnv("SENDBLUE_FROM_NUMBER", "+12125550100");
  vi.stubEnv("SENDBLUE_WEBHOOK_SECRET", "sb-webhook-secret-0000");
  resetEnvCache();
  resetIntegrationSettingsCache();
}

async function adminSession(): Promise<SessionUser> {
  const u = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const [{ slug }] = await sql<{ slug: string }[]>`select slug from app.users where id = ${u.id}`;
  await sql`insert into app.user_settings (user_id) values (${u.id}) on conflict do nothing`;
  return { id: u.id, email: u.email, name: "Ada Admin", slug, role: "admin", timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: null, impersonator: null };
}

/** The editor's form as submitted for a new page with its default values. */
function newPageForm(over: Record<string, string | string[]> = {}): FormData {
  const v = NEW_EVENT_TYPE;
  const fields: Record<string, string | string[]> = {
    name: "Intro call",
    slug: "intro",
    descriptionEn: "",
    descriptionEs: "",
    durations: v.durations.map(String),
    defaultDuration: String(v.defaultDuration),
    locationType: v.locationType,
    locationDetail: "",
    scheduleId: "",
    bufferBefore: String(v.bufferBefore),
    bufferAfter: String(v.bufferAfter),
    minNotice: String(v.minNotice),
    maxPerDay: "",
    bookingWindowDays: String(v.bookingWindowDays),
    slotInterval: "",
    reminders: v.reminders.map(String),
    merchantReminderChannels: v.merchantReminderChannels,
    agentReminderChannels: v.agentReminderChannels,
    agentReminders: v.agentReminders.map(String),
    isActive: "on",
    isListed: "on",
    brandAccent: "",
    questions: "[]",
    hosts: "[]",
    schedulingMode: v.schedulingMode,
    rrStrategy: v.rrStrategy,
    ...over,
  };
  const fd = new FormData();
  for (const [k, val] of Object.entries(fields)) for (const item of Array.isArray(val) ? val : [val]) fd.append(k, item);
  return fd;
}

/** Runs a server action that redirects on success. */
async function expectRedirect(p: Promise<unknown>, to: RegExp): Promise<void> {
  await expect(p).rejects.toThrow(to);
}

type ChannelRow = { id: string; merchant_reminder_channels: string[]; reminder_offsets_min: number[]; agent_reminder_channels: string[] };

async function pageBySlug(slug: string, language = "en"): Promise<ChannelRow> {
  const [row] = await sql<ChannelRow[]>`
    select id, merchant_reminder_channels, reminder_offsets_min, agent_reminder_channels
    from app.event_types where slug = ${slug} and language = ${language}
  `;
  expect(row).toBeDefined();
  return row;
}

async function channelsOf(id: string): Promise<string[]> {
  const [row] = await sql<{ merchant_reminder_channels: string[] }[]>`select merchant_reminder_channels from app.event_types where id = ${id}`;
  return row.merchant_reminder_channels;
}

describe("new booking pages get merchant Email and SMS reminders by default", () => {
  it("in the column default, which matches the app default and the reminder settings default", async () => {
    const host = await makeHost(sql);
    const [row] = await sql<{ merchant_reminder_channels: string[]; reminder_offsets_min: number[] }[]>`
      insert into app.event_types (owner_user_id, slug, name, location_type, scheduling_mode)
      values (${host.id}, 'plain', 'Plain', 'teams', 'individual')
      returning merchant_reminder_channels, reminder_offsets_min
    `;
    expect(row).toEqual({ merchant_reminder_channels: ["email", "sms"], reminder_offsets_min: [1440, 60] });
    expect(DEFAULT_MERCHANT_CHANNELS).toEqual(["email", "sms"]);
    expect(DEFAULT_REMINDER_SETTINGS.merchantChannels).toEqual(["email", "sms"]);
    expect(DEFAULT_REMINDER_SETTINGS.merchantOffsetsMin).toEqual([1440, 60]);
  });

  it("in the editor, for personal and team pages, even while the SMS provider is not ready", async () => {
    const admin = await adminSession();
    current.user = admin;

    await expectRedirect(createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "mine" })), /^redirect:\/event-types\/[0-9a-f-]{36}\?created=1$/);
    const mine = await pageBySlug("mine");
    expect(mine.merchant_reminder_channels).toEqual(["email", "sms"]);
    expect(mine.reminder_offsets_min).toEqual([1440, 60]);
    expect(mine.agent_reminder_channels).toEqual([]);

    const host = await makeHost(sql);
    const team = await makeTeam(sql, [host.id]);
    await expectRedirect(
      createEventTypeAction(IDLE, newPageForm({ owner: team.id, slug: "team-page", hosts: JSON.stringify([{ teamMemberId: team.memberIds[host.id], isRequired: false, weightOverride: null, priorityTierOverride: null }]) })),
      /^redirect:\/event-types\//,
    );
    expect((await pageBySlug("team-page")).merchant_reminder_channels).toEqual(["email", "sms"]);

    // Agent texts are not a default: turning them on still needs a ready provider.
    const agent = await createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "agent-sms", agentReminderChannels: ["sms"] }));
    expect(agent).toMatchObject({ status: "error", fieldErrors: { agentReminderChannels: SMS_UNAVAILABLE_MESSAGE } });
    expect(await sql`select 1 from app.event_types where slug = 'agent-sms'`).toHaveLength(0);
  });

  it("in the editor, unless the creator turns texts off", async () => {
    current.user = await adminSession();
    await expectRedirect(createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "email-only", merchantReminderChannels: ["email"] })), /^redirect:/);
    expect((await pageBySlug("email-only")).merchant_reminder_channels).toEqual(["email"]);
    await expectRedirect(createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "none", merchantReminderChannels: [] })), /^redirect:/);
    expect((await pageBySlug("none")).merchant_reminder_channels).toEqual([]);
  });

  it("for Spanish variants, which copy their parent's channels", async () => {
    current.user = await adminSession();
    await expectRedirect(createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "parent" })), /^redirect:/);
    const parent = await pageBySlug("parent");
    await expectRedirect(createSpanishVariantAction(parent.id), /^redirect:\/event-types\/.*\/variants\?created=1$/);
    expect((await pageBySlug("parent", "es")).merchant_reminder_channels).toEqual(["email", "sms"]);

    await expectRedirect(createEventTypeAction(IDLE, newPageForm({ owner: "me", slug: "parent-email", merchantReminderChannels: ["email"] })), /^redirect:/);
    const emailParent = await pageBySlug("parent-email");
    await expectRedirect(createSpanishVariantAction(emailParent.id), /^redirect:/);
    expect((await pageBySlug("parent-email", "es")).merchant_reminder_channels).toEqual(["email"]);
  });

  it("through the REST API and the MCP create_booking_page tool", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const { key } = await createApiKey(admin.id, "sms-default", { expiresInDays: 1 });
    const headers = { authorization: `Bearer ${key}`, "content-type": "application/json" };

    const rest = await eventTypesPOST(
      new Request("http://localhost:3000/api/v1/event-types", { method: "POST", headers, body: JSON.stringify({ name: "Rest page", slug: "rest-page" }) }),
      { params: Promise.resolve({}) } as never,
    );
    expect(rest.status).toBe(201);
    const restId = ((await rest.json()) as { data: { id: string } }).data.id;
    expect(await channelsOf(restId)).toEqual(["email", "sms"]);

    const mcp = await mcpPOST(
      new Request("http://localhost:3000/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_booking_page", arguments: { name: "Mcp page", slug: "mcp-page" } } }),
      }),
    );
    const body = (await mcp.json()) as { result: { isError: boolean; structuredContent: { id: string } } };
    expect(body.result.isError).toBe(false);
    expect(await channelsOf(body.result.structuredContent.id)).toEqual(["email", "sms"]);
    const [page] = await sql<{ reminder_offsets_min: number[] }[]>`select reminder_offsets_min from app.event_types where id = ${body.result.structuredContent.id}`;
    expect(page.reminder_offsets_min).toEqual([1440, 60]);
  });

  it("through the Calendly import", async () => {
    const snapshot = snapshotSchema.parse({
      source: "calendly",
      pulledAt: "2026-12-01T12:00:00Z",
      eventsWindow: { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
      includesCanceled: true,
      members: [{ uri: "https://api.calendly.com/users/a", name: "Aidan Miller", email: "aidan.miller@bigthinkcapital.com", slug: "aidan-miller" }],
      eventTypes: [
        {
          uri: "https://api.calendly.com/event_types/intro",
          name: "Financing Intro Call",
          slug: "financing-intro-call",
          active: true,
          duration: 15,
          scheduling_url: "https://calendly.com/aidan-miller/financing-intro-call",
          profile: { type: "User", name: "Aidan Miller", owner: "https://api.calendly.com/users/a" },
        },
      ],
      events: [],
    });
    const r = await importCalendly(snapshot, { apply: true, actorUserId: null, now: new Date("2026-12-01T12:00:00Z") });
    expect(r.eventTypes.created).toBe(1);
    const [page] = await sql<{ merchant_reminder_channels: string[] }[]>`select merchant_reminder_channels from app.event_types where import_source = 'calendly'`;
    expect(page.merchant_reminder_channels).toEqual(["email", "sms"]);
  });
});

describe("merchant texts on a default page need the merchant's consent", () => {
  type JobRow = { kind: string; idempotency_key: string; run_at: Date };
  const reminderJobs = (bookingId: string) => sql<JobRow[]>`
    select kind, idempotency_key, run_at from app.jobs
    where booking_id = ${bookingId}
      and ((kind = 'email_send' and payload ->> 'template' = 'booking_reminder') or kind = 'sms_send')
    order by kind, idempotency_key
  `;

  async function defaultPage() {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    expect(await channelsOf(ev.id)).toEqual(["email", "sms"]);
    return { host, ev };
  }

  async function book(host: { slug: string }, ev: { slug: string }, over: { phone?: string | null; smsConsent?: boolean; days?: number } = {}) {
    const start = futureSlot(over.days ?? 3);
    const res = await createBooking({
      owner: { kind: "user", slug: host.slug },
      eventSlug: ev.slug,
      language: "en",
      start,
      durationMin: 30,
      ...invitee({ name: "Pat Smith" }),
      phone: over.phone === undefined ? "(212) 555-0142" : over.phone,
      ...(over.smsConsent === undefined ? {} : { smsConsent: over.smsConsent }),
    });
    return { ...res, startMs: Date.parse(start) };
  }

  it("asks for consent on the booking page only while the provider is ready", async () => {
    const { host, ev } = await defaultPage();
    const offered = async () => {
      resetIntegrationSettingsCache();
      const loaded = await loadPublicEventType(sql, { kind: "user", slug: host.slug }, ev.slug, "en");
      return (await toPublicEventType(sql, loaded!)).smsReminders;
    };
    expect(await offered()).toBe(false);
    smsProviderReady();
    expect(await offered()).toBe(true);
  });

  it("creates no merchant text jobs for a booking without consent, and still sends email reminders", async () => {
    const { host, ev } = await defaultPage();
    const cases = [{ smsConsent: false }, {}, { phone: null, smsConsent: true }];
    for (const [i, over] of cases.entries()) {
      const res = await book(host, ev, { ...over, days: 3 + i });
      const [b] = await sql<{ sms_consent_at: Date | null }[]>`select sms_consent_at from app.bookings where id = ${res.bookingId}`;
      expect(b.sms_consent_at).toBeNull();
      expect((await reminderJobs(res.bookingId)).map((j) => `${j.kind}:${j.idempotency_key}`)).toEqual([
        `email_send:${res.bookingId}:reminder:1440`,
        `email_send:${res.bookingId}:reminder:60`,
      ]);
      // Enqueueing again (as a retry would) still adds no text.
      await enqueueAllReminders(sql, { bookingId: res.bookingId, startMs: res.startMs, hostUserIds: [host.id] });
      expect((await reminderJobs(res.bookingId)).filter((j) => j.kind === "sms_send")).toHaveLength(0);
    }
    expect(texts).toHaveLength(0);
  });

  it("texts a merchant who consented, at the same times as the email reminders", async () => {
    smsProviderReady();
    const { host, ev } = await defaultPage();
    const res = await book(host, ev, { smsConsent: true });
    const jobs = await reminderJobs(res.bookingId);
    expect(jobs.map((j) => `${j.kind}:${j.idempotency_key}`)).toEqual([
      `email_send:${res.bookingId}:reminder:1440`,
      `email_send:${res.bookingId}:reminder:60`,
      `sms_send:${res.bookingId}:sms:invitee:1440`,
      `sms_send:${res.bookingId}:sms:invitee:60`,
    ]);
    const at = (key: string) => jobs.find((j) => j.idempotency_key === key)!.run_at.getTime();
    expect(at(`${res.bookingId}:sms:invitee:60`)).toBe(at(`${res.bookingId}:reminder:60`));
    expect(at(`${res.bookingId}:sms:invitee:1440`)).toBe(at(`${res.bookingId}:reminder:1440`));

    const [job] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where idempotency_key = ${`${res.bookingId}:sms:invitee:60`}
    `;
    expect(await handleSmsSend(job, ctx, { sql, now: res.startMs - 60 * 60_000 })).toMatchObject({ result: { sent: true } });
    expect(texts.map((t) => t.to)).toEqual(["+12125550142"]);
  });

  it("never texts a merchant without consent, even when a text job exists", async () => {
    smsProviderReady();
    const { host, ev } = await defaultPage();
    const res = await book(host, ev, { smsConsent: false });
    // A job made some other way (for example before this check existed) is refused by the handler.
    const job = { id: randomUUID(), payload: { template: "booking_reminder", bookingId: res.bookingId, recipient: "invitee", offsetMin: 60 } };
    expect(await handleSmsSend(job, ctx, { sql, now: res.startMs - 60 * 60_000 })).toEqual({ result: { skipped: "no_consent" } });
    expect(texts).toHaveLength(0);
  });

  it("creates no reminder jobs at all for an imported booking", async () => {
    const { host, ev } = await defaultPage();
    const id = randomUUID();
    const start = new Date(Date.parse(futureSlot(3)));
    await sql`
      insert into app.bookings (id, event_type_id, start_at, end_at, invitee_name, invitee_email, invitee_phone, invitee_timezone,
                                location_type, manage_token_hash, import_source, import_ref)
      values (${id}, ${ev.id}, ${start}, ${new Date(start.getTime() + 30 * 60_000)}, 'Imported', 'imp@example.com', '(212) 555-0142', 'UTC',
              'teams', ${randomUUID()}, 'calendly', 'ref-sms-default')
    `;
    await enqueueAllReminders(sql, { bookingId: id, startMs: start.getTime(), hostUserIds: [host.id] });
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.jobs where booking_id = ${id} or payload ->> 'bookingId' = ${id}`;
    expect(n).toBe(0);
  });
});

describe(`migration ${MIGRATION}`, () => {
  const base = new URL(process.env.DATABASE_URL!);
  const dbName = `${base.pathname.slice(1)}_sms_mig`;
  let root: postgres.Sql;
  let db: postgres.Sql;
  const migrationSql = () => readFileSync(path.join(MIGRATIONS_DIR, MIGRATION), "utf8");

  beforeAll(async () => {
    const adminUrl = new URL(base.toString());
    adminUrl.pathname = "/postgres";
    root = postgres(adminUrl.toString(), { max: 1, onnotice: () => {} });
    await root.unsafe(`drop database if exists ${dbName} with (force)`);
    await root.unsafe(`create database ${dbName}`);
    const url = new URL(base.toString());
    url.pathname = `/${dbName}`;
    db = postgres(url.toString(), { max: 1, onnotice: () => {} });
    // The database as it was before this migration.
    for (const f of readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith(".sql") && x < MIGRATION).sort()) {
      await db.unsafe(readFileSync(path.join(MIGRATIONS_DIR, f), "utf8"));
    }
  }, 120_000);

  afterAll(async () => {
    await db?.end();
    await root?.unsafe(`drop database if exists ${dbName} with (force)`);
    await root?.end();
  });

  type Row = { slug: string; merchant_reminder_channels: string[]; reminder_offsets_min: number[]; agent_reminder_channels: string[]; updated_at: Date };
  const rows = () => db<Row[]>`
    select slug, merchant_reminder_channels, reminder_offsets_min, agent_reminder_channels, updated_at from app.event_types order by slug
  `;
  const audit = () => db<{ actor_user_id: string | null; action: string; entity_type: string; entity_id: string | null; before: unknown; after: Record<string, unknown>; via: string }[]>`
    select actor_user_id, action, entity_type, entity_id, before, after, via from app.audit_log order by created_at
  `;

  it("adds sms to every page without it, keeps everything else, sets the default, and runs again without changes", async () => {
    const [u] = await db<{ id: string }[]>`
      insert into app.users (email, name, slug, role, timezone) values ('owner@bigthinkcapital.com', 'Page Owner', 'page-owner', 'user', 'America/New_York') returning id
    `;
    const page = (slug: string, channels: string | null, offsets = "{1440,60}", agent = "{}") =>
      channels === null
        ? db`insert into app.event_types (owner_user_id, slug, name, location_type, scheduling_mode, reminder_offsets_min, agent_reminder_channels)
             values (${u.id}, ${slug}, ${slug}, 'teams', 'individual', ${offsets}::int[], ${agent}::text[])`
        : db`insert into app.event_types (owner_user_id, slug, name, location_type, scheduling_mode, reminder_offsets_min, agent_reminder_channels, merchant_reminder_channels)
             values (${u.id}, ${slug}, ${slug}, 'teams', 'individual', ${offsets}::int[], ${agent}::text[], ${channels}::text[])`;
    await page("a-default", null);
    await page("b-email", "{email}", "{10080,60,15}", "{email,slack}");
    await page("c-email-sms", "{email,sms}");
    await page("d-sms-email", "{sms,email}", "{120}");
    await page("e-sms", "{sms}");
    await page("f-none", "{}", "{30}");
    // The default before this migration was email only.
    expect((await rows()).find((r) => r.slug === "a-default")!.merchant_reminder_channels).toEqual(["email"]);
    // Let updated_at of changed rows move.
    // The touch trigger would reset updated_at to now(), so it is bypassed for this setup step;
    // otherwise a fast run can see the same millisecond before and after the migration.
    await db.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update app.event_types set updated_at = now() - interval '1 day'`;
    });
    const before = await rows();

    await db.unsafe(migrationSql());
    const after = await rows();
    expect(after.map((r) => [r.slug, r.merchant_reminder_channels])).toEqual([
      ["a-default", ["email", "sms"]],
      ["b-email", ["email", "sms"]],
      ["c-email-sms", ["email", "sms"]],
      ["d-sms-email", ["sms", "email"]],
      ["e-sms", ["sms"]],
      ["f-none", ["sms"]],
    ]);
    // Reminder times and agent reminders are unchanged; texts go at the email reminder times.
    expect(after.map((r) => [r.slug, r.reminder_offsets_min, r.agent_reminder_channels])).toEqual(before.map((r) => [r.slug, r.reminder_offsets_min, r.agent_reminder_channels]));
    // Rows that already had sms are not touched.
    for (const slug of ["c-email-sms", "d-sms-email", "e-sms"]) {
      expect(after.find((r) => r.slug === slug)!.updated_at.getTime()).toBe(before.find((r) => r.slug === slug)!.updated_at.getTime());
    }
    for (const slug of ["a-default", "b-email", "f-none"]) {
      expect(after.find((r) => r.slug === slug)!.updated_at.getTime()).toBeGreaterThan(before.find((r) => r.slug === slug)!.updated_at.getTime());
    }

    // New rows get email and sms.
    const [fresh] = await db<{ merchant_reminder_channels: string[] }[]>`
      insert into app.event_types (owner_user_id, slug, name, location_type, scheduling_mode)
      values (${u.id}, 'g-new', 'g-new', 'teams', 'individual') returning merchant_reminder_channels
    `;
    expect(fresh.merchant_reminder_channels).toEqual(["email", "sms"]);
    await db`delete from app.event_types where slug = 'g-new'`;

    // One summary audit entry, written by the system, with counts only.
    const entries = await audit();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      actor_user_id: null,
      action: "event_type.update_reminders_bulk",
      entity_type: "event_type",
      entity_id: null,
      before: { merchantReminderChannelsDefault: ["email"] },
      after: { merchantReminderChannelsDefault: ["email", "sms"], added: "sms", pagesUpdated: 3, migration: MIGRATION.replace(/\.sql$/, "") },
      via: "system",
    });
    expect(JSON.stringify(entries[0])).not.toMatch(/owner@|Page Owner|page-owner/);

    // A second run changes nothing and writes no audit entry.
    const settled = await rows();
    await db.unsafe(migrationSql());
    expect(await rows()).toEqual(settled);
    expect(await audit()).toHaveLength(1);
  });
});
