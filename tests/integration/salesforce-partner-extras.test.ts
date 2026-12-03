import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { OutgoingEmail } from "@/server/email/send";
import type { SfLeadMode } from "@/server/salesforce/settings";

/**
 * Per-page partner extras (docs/partner-extras.md): settings, validation, audit, bulk,
 * variant inheritance, the lead outcome that enqueues partner_email jobs, the partner email
 * handler and the Skipped Converted option. n8n is replaced by an injected fetch and email
 * is captured with setEmailTransport.
 */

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
  requireAdmin: async () => current.user,
  requireCapability: async () => current.user,
}));

const { saveSfSettingsAction } = await import("@/app/(app)/admin/_actions/salesforce");
const { toggleOverrideAction } = await import("@/app/(app)/event-types/_actions");
const { applySfSettingsBulk, previewSfSettingsBulk, saveSfSettings, SfSettingsValidationError } = await import("@/server/salesforce/admin");
const { getEffectiveSfSettings } = await import("@/server/salesforce/settings");
const { retrySfLeadJob } = await import("@/server/salesforce/admin");
const { createSalesforceHandlers } = await import("@/server/salesforce/jobs");
const { runJobs } = await import("@/server/jobs/worker");
const { createBooking } = await import("@/server/booking/create");
const { cancelByInvitee, rescheduleByInvitee } = await import("@/server/booking/manage");
const { handlePartnerEmail, partnerStartEt } = await import("@/server/email/partner-jobs");
const { emailHandlers } = await import("@/server/email/jobs");
const { setEmailTransport } = await import("@/server/email/send");
type SfSettingsInput = import("@/server/salesforce/admin").SfSettingsInput;

const ISO = "001Hp00002abcdeIAA";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(20);
});
afterAll(async () => {
  await sql.end();
});
const sent: OutgoingEmail[] = [];
beforeEach(async () => {
  await truncateAll(sql);
  current.user = null;
  sent.length = 0;
  setEmailTransport(async (e) => {
    sent.push(e);
    return { id: "re_partner", skipped: false };
  });
});
afterEach(() => setEmailTransport(null));

function signIn(u: { id: string; email: string }, role: SessionUser["role"] = "admin") {
  current.user = { id: u.id, email: u.email, name: "Signed In", slug: "signed-in", role, timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: "healthy", impersonator: null };
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const base: SfSettingsInput = {
  createSfLead: true,
  leadMode: "match_or_create",
  isoAccountId: ISO,
  fieldMapping: {},
  staticValues: {},
  campaignId: null,
  ownerMode: "assigned_host",
  ownerFixedId: null,
};

async function rawRow(eventTypeId: string) {
  const [row] = await sql<
    {
      log_skipped_converted: boolean;
      partner_notify_lead_created: boolean;
      partner_duplicate_check: boolean;
      partner_email_to: string[];
      partner_email_bcc: string[];
      partner_email_reply_to: string | null;
    }[]
  >`
    select log_skipped_converted, partner_notify_lead_created, partner_duplicate_check,
           partner_email_to, partner_email_bcc, partner_email_reply_to
    from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
  return row;
}

describe("partner extras settings", () => {
  it("defaults to off and empty on a new row", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead) values (${ev.id}, true)`;
    expect(await rawRow(ev.id)).toEqual({
      log_skipped_converted: false,
      partner_notify_lead_created: false,
      partner_duplicate_check: false,
      partner_email_to: [],
      partner_email_bcc: [],
      partner_email_reply_to: null,
    });
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeEvent(sql, { userId: host.id });
    const view = await saveSfSettings(admin, other.id, base);
    expect(view.own).toMatchObject({
      logSkippedConverted: false,
      partnerNotifyLeadCreated: false,
      partnerDuplicateCheck: false,
      partnerEmailTo: [],
      partnerEmailBcc: [],
      partnerEmailReplyTo: null,
    });
  });

  it("saves the options and recipients lowercased and deduplicated, without To addresses in BCC", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const view = await saveSfSettings(admin, ev.id, {
      ...base,
      logSkippedConverted: true,
      partnerNotifyLeadCreated: true,
      partnerDuplicateCheck: true,
      partnerEmailTo: [" Partner@Example.com ", "partner@example.com", "ops@example.com"],
      partnerEmailBcc: ["OPS@example.com", "audit@example.com", "audit@example.com"],
      partnerEmailReplyTo: " Support@BigThinkCapital.com ",
    });
    expect(view.effective).toMatchObject({
      logSkippedConverted: true,
      partnerNotifyLeadCreated: true,
      partnerDuplicateCheck: true,
      partnerEmailTo: ["partner@example.com", "ops@example.com"],
      partnerEmailBcc: ["audit@example.com"],
      partnerEmailReplyTo: "support@bigthinkcapital.com",
    });
    expect(await rawRow(ev.id)).toEqual({
      log_skipped_converted: true,
      partner_notify_lead_created: true,
      partner_duplicate_check: true,
      partner_email_to: ["partner@example.com", "ops@example.com"],
      partner_email_bcc: ["audit@example.com"],
      partner_email_reply_to: "support@bigthinkcapital.com",
    });
    const effective = await getEffectiveSfSettings(ev.id);
    expect(effective.settings).toMatchObject({ partner_notify_lead_created: true, partner_email_to: ["partner@example.com", "ops@example.com"] });

    // A save without the partner fields turns them off again.
    const off = await saveSfSettings(admin, ev.id, base);
    expect(off.own).toMatchObject({ partnerNotifyLeadCreated: false, partnerEmailTo: [], partnerEmailReplyTo: null });
  });

  it("validates recipients and the ISO requirement", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const save = (over: Partial<SfSettingsInput>) => saveSfSettings(admin, ev.id, { ...base, ...over });
    const six = ["a", "b", "c", "d", "e", "f"].map((x) => `${x}@example.com`);

    await expect(save({ partnerNotifyLeadCreated: true })).rejects.toThrow("partnerEmailTo: add at least one recipient");
    await expect(save({ partnerDuplicateCheck: true, partnerEmailTo: [] })).rejects.toBeInstanceOf(SfSettingsValidationError);
    await expect(save({ partnerEmailTo: six })).rejects.toThrow(/partnerEmailTo/);
    await expect(save({ partnerEmailTo: ["a@example.com"], partnerEmailBcc: six.slice(0, 4) })).rejects.toThrow(/partnerEmailBcc/);
    await expect(save({ partnerEmailTo: ["not an address"] })).rejects.toThrow(/partnerEmailTo/);
    await expect(save({ partnerEmailReplyTo: "nobody" })).rejects.toThrow(/partnerEmailReplyTo/);
    await expect(save({ logSkippedConverted: true, isoAccountId: null })).rejects.toThrow("logSkippedConverted: set the Lead source (ISO) first");
    // Recipients without an option are allowed, and the log option may be stored in create mode.
    await expect(save({ partnerEmailTo: ["a@example.com"] })).resolves.toBeTruthy();
    await expect(save({ leadMode: "create", logSkippedConverted: true })).resolves.toBeTruthy();
    expect(await rawRow(ev.id)).toMatchObject({ log_skipped_converted: true, partner_email_to: [] });
    // The log is not used in create mode, so the ISO is not required there either.
    await expect(save({ leadMode: "create", logSkippedConverted: true, isoAccountId: null })).resolves.toBeTruthy();
    expect(await rawRow(ev.id)).toMatchObject({ log_skipped_converted: true });
    await expect(save({ leadMode: "update_only", logSkippedConverted: true, isoAccountId: null })).rejects.toThrow("logSkippedConverted");
  });

  it("records only the changed partner fields in the sf_settings.update audit entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    await saveSfSettings(admin, ev.id, base);
    await saveSfSettings(admin, ev.id, { ...base, partnerNotifyLeadCreated: true, partnerEmailTo: ["partner@example.com"] });
    await saveSfSettings(admin, ev.id, { ...base, partnerNotifyLeadCreated: true, partnerEmailTo: ["partner@example.com"], partnerEmailReplyTo: "reply@example.com" });
    const updates = await sql<{ before: Record<string, unknown>; after: Record<string, unknown> }[]>`
      select before, after from app.audit_log where action = 'sf_settings.update' and entity_id = ${ev.id} order by created_at, id`;
    expect(updates).toHaveLength(3);
    // The first save creates the row; the reply-to was null before and after, so it is not listed.
    expect(updates[0].after).toMatchObject({ logSkippedConverted: false, partnerEmailTo: [] });
    expect(updates[0].after).not.toHaveProperty("partnerEmailReplyTo");
    // Partner addresses are masked: managers can read the audit log, the settings are admin-only.
    expect(updates[1].before).toEqual({ partnerNotifyLeadCreated: false, partnerEmailTo: [] });
    expect(updates[1].after).toEqual({ partnerNotifyLeadCreated: true, partnerEmailTo: ["p***@example.com"] });
    expect(updates[2].before).toEqual({ partnerEmailReplyTo: null });
    expect(updates[2].after).toEqual({ partnerEmailReplyTo: "r***@example.com" });
    // A change to an address with the same mask is still recorded.
    await saveSfSettings(admin, ev.id, { ...base, partnerNotifyLeadCreated: true, partnerEmailTo: ["pat@example.com"], partnerEmailReplyTo: "reply@example.com" });
    const [last] = await sql<{ before: Record<string, unknown>; after: Record<string, unknown> }[]>`
      select before, after from app.audit_log where action = 'sf_settings.update' and entity_id = ${ev.id} order by created_at desc, id desc limit 1`;
    expect(last).toEqual({ before: { partnerEmailTo: ["p***@example.com"] }, after: { partnerEmailTo: ["p***@example.com"] } });
    const [raw] = await sql<{ n: number }[]>`
      select count(*)::int as n from app.audit_log where after::text ~ '(partner|pat|reply)@example' or before::text ~ '(partner|pat|reply)@example'`;
    expect(raw.n).toBe(0);
  });

  it("lets a variant inherit the parent's partner settings, and an override copies all six columns", async () => {
    const admin = await makeUser(sql, { role: "admin", email: "admin-px@bigthinkcapital.com" });
    const host = await makeHost(sql);
    const parent = await makeEvent(sql, { userId: host.id }, { slug: "consult" });
    const child = await makeEvent(sql, { userId: host.id }, { slug: "consult", language: "es", parentId: parent.id });
    const partner = {
      logSkippedConverted: true,
      partnerNotifyLeadCreated: true,
      partnerDuplicateCheck: true,
      partnerEmailTo: ["partner@example.com", "ops@example.com"],
      partnerEmailBcc: ["audit@example.com"],
      partnerEmailReplyTo: "reply@example.com",
    };
    await saveSfSettings(admin, parent.id, { ...base, ...partner });
    const inherited = await getEffectiveSfSettings(child.id);
    expect(inherited.provenance).toBe("inherited");
    expect(inherited.settings).toMatchObject({
      log_skipped_converted: true,
      partner_notify_lead_created: true,
      partner_duplicate_check: true,
      partner_email_to: ["partner@example.com", "ops@example.com"],
      partner_email_bcc: ["audit@example.com"],
      partner_email_reply_to: "reply@example.com",
    });

    signIn(admin);
    const res = await toggleOverrideAction(child.id, { status: "idle" } as never, form({ group: "sf_settings", override: "1" }));
    expect(res.status).toBe("success");
    expect(await rawRow(child.id)).toEqual(await rawRow(parent.id));
    expect((await getEffectiveSfSettings(child.id)).provenance).toBe("own");
  });

  it("rejects rows that break the recipient rules at the database level", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const insert = (cols: { to?: string[]; bcc?: string[]; replyTo?: string | null; notify?: boolean; dup?: boolean }) =>
      sql`
        insert into app.event_type_sf_settings (event_type_id, partner_email_to, partner_email_bcc, partner_email_reply_to,
                                                partner_notify_lead_created, partner_duplicate_check)
        values (${ev.id}, ${cols.to ?? []}::text[], ${cols.bcc ?? []}::text[], ${cols.replyTo ?? null}, ${cols.notify ?? false}, ${cols.dup ?? false})`;
    const six = ["a", "b", "c", "d", "e", "f"].map((x) => `${x}@example.com`);
    for (const bad of [
      { to: six },
      { to: ["Partner@example.com"] },
      { to: ["not-an-address"] },
      { bcc: ["a@example.com", "b@example.com", "c@example.com", "d@example.com"] },
      { replyTo: "Reply@Example.com" },
      { notify: true },
      { dup: true },
    ]) {
      await expect(insert(bad), JSON.stringify(bad)).rejects.toMatchObject({ code: "23514" });
    }
    await insert({ to: ["partner@example.com"], notify: true, dup: true });
    expect(await rawRow(ev.id)).toMatchObject({ partner_email_to: ["partner@example.com"] });
  });
});

describe("partner extras admin action", () => {
  function settingsForm(over: Record<string, string> = {}): FormData {
    return form({
      createSfLead: "on",
      leadMode: "match_or_create",
      isoAccountId: ISO,
      campaignId: "",
      ownerMode: "assigned_host",
      ownerFixedId: "",
      fieldMapping: "[]",
      staticValues: "[]",
      createTask: "off",
      createNote: "off",
      setMeetingBookedFields: "off",
      logSkippedConverted: "off",
      partnerNotifyLeadCreated: "off",
      partnerDuplicateCheck: "off",
      partnerEmailTo: "",
      partnerEmailBcc: "",
      partnerEmailReplyTo: "",
      ...over,
    });
  }

  it("parses the recipient fields and reports errors on the fields", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    signIn(admin);
    const save = (over: Record<string, string>) => saveSfSettingsAction(ev.id, { status: "idle" } as never, settingsForm(over));

    let res = await save({ partnerNotifyLeadCreated: "on" });
    expect(res).toMatchObject({ status: "error", fieldErrors: { partnerEmailTo: "Add at least one partner recipient." } });
    res = await save({ partnerEmailTo: "ok@example.com\nnot-an-address" });
    expect(res).toMatchObject({ status: "error", fieldErrors: { partnerEmailTo: "Enter valid email addresses, one per line." } });
    res = await save({ partnerEmailTo: "ok@example.com", partnerEmailBcc: "a@example.com, b@example.com; c@example.com d@example.com" });
    expect(res).toMatchObject({ status: "error", fieldErrors: { partnerEmailBcc: "Enter at most 3 BCC addresses." } });
    res = await save({ partnerEmailReplyTo: "nobody" });
    expect(res).toMatchObject({ status: "error", fieldErrors: { partnerEmailReplyTo: "Enter a valid email address." } });
    res = await save({ logSkippedConverted: "on", isoAccountId: "" });
    expect(res).toMatchObject({ status: "error", fieldErrors: { logSkippedConverted: "Set the Lead source (ISO) first. The log row records it." } });
    // In create mode the switch is disabled but still posts its stored value; the log is not
    // used there, so clearing the ISO must not block the save.
    res = await save({ leadMode: "create", logSkippedConverted: "on", isoAccountId: "" });
    expect(res.status).toBe("success");

    res = await save({
      partnerNotifyLeadCreated: "on",
      partnerDuplicateCheck: "on",
      logSkippedConverted: "on",
      partnerEmailTo: "Partner@Example.com\n\nops@example.com, partner@example.com",
      partnerEmailBcc: "audit@example.com, ops@example.com",
      partnerEmailReplyTo: "Reply@Example.com",
    });
    expect(res.status).toBe("success");
    expect(await rawRow(ev.id)).toEqual({
      log_skipped_converted: true,
      partner_notify_lead_created: true,
      partner_duplicate_check: true,
      partner_email_to: ["partner@example.com", "ops@example.com"],
      partner_email_bcc: ["audit@example.com"],
      partner_email_reply_to: "reply@example.com",
    });
  });
});

describe("partner extras in bulk", () => {
  it("creates and replaces pages with the partner fields and records them in the template", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const fresh = await makeEvent(sql, { userId: host.id });
    const existing = await makeEvent(sql, { userId: host.id });
    const kept = await makeEvent(sql, { userId: host.id });
    await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead) values (${existing.id}, true), (${kept.id}, true)`;
    const template: SfSettingsInput = {
      ...base,
      logSkippedConverted: true,
      partnerDuplicateCheck: true,
      partnerEmailTo: ["Partner@Example.com"],
      partnerEmailBcc: ["audit@example.com"],
      partnerEmailReplyTo: "reply@example.com",
    };
    const expected = {
      log_skipped_converted: true,
      partner_notify_lead_created: false,
      partner_duplicate_check: true,
      partner_email_to: ["partner@example.com"],
      partner_email_bcc: ["audit@example.com"],
      partner_email_reply_to: "reply@example.com",
    };

    // The ISO rule applies to the template too.
    await expect(
      applySfSettingsBulk(admin, { target: { kind: "list", pages: [fresh.id] }, template: { ...template, isoAccountId: null }, replaceExisting: false, eventTypeIds: [fresh.id] }),
    ).rejects.toThrow(/logSkippedConverted/);

    const keptRes = await applySfSettingsBulk(admin, {
      target: { kind: "list", pages: [fresh.id, kept.id] },
      template,
      replaceExisting: false,
      eventTypeIds: [fresh.id, kept.id],
    });
    expect(keptRes).toMatchObject({ created: [fresh.id], replaced: [], keptExisting: [kept.id] });
    expect(await rawRow(fresh.id)).toEqual(expected);
    expect(await rawRow(kept.id)).toMatchObject({ partner_duplicate_check: false, partner_email_to: [] });

    const replaced = await applySfSettingsBulk(admin, {
      target: { kind: "list", pages: [existing.id] },
      template,
      replaceExisting: true,
      eventTypeIds: [existing.id],
    });
    expect(replaced).toMatchObject({ created: [], replaced: [existing.id] });
    expect(await rawRow(existing.id)).toEqual(expected);

    const [bulk] = await sql<{ after: { template: Record<string, unknown> } }[]>`
      select after from app.audit_log where action = 'sf_settings.bulk_apply' order by created_at desc limit 1`;
    expect(bulk.after.template).toMatchObject({
      logSkippedConverted: true,
      partnerNotifyLeadCreated: false,
      partnerDuplicateCheck: true,
      partnerEmailTo: ["p***@example.com"],
      partnerEmailBcc: ["a***@example.com"],
      partnerEmailReplyTo: "r***@example.com",
    });
    const [pageAudit] = await sql<{ after: Record<string, unknown> }[]>`
      select after from app.audit_log where action = 'sf_settings.update' and entity_id = ${existing.id}`;
    expect(pageAudit.after).toMatchObject({ partnerDuplicateCheck: true, partnerEmailTo: ["p***@example.com"] });
  });

  it("keeps each page's partner extras on replace unless the template turns them on, and previews them", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const plain = await makeEvent(sql, { userId: host.id });
    await saveSfSettings(admin, ev.id, {
      ...base,
      logSkippedConverted: true,
      partnerNotifyLeadCreated: true,
      partnerDuplicateCheck: true,
      partnerEmailTo: ["partner.inbox@example.com"],
      partnerEmailBcc: ["audit@example.com"],
      partnerEmailReplyTo: "reply@example.com",
    });
    await saveSfSettings(admin, plain.id, base);
    const own = {
      log_skipped_converted: true,
      partner_notify_lead_created: true,
      partner_duplicate_check: true,
      partner_email_to: ["partner.inbox@example.com"],
      partner_email_bcc: ["audit@example.com"],
      partner_email_reply_to: "reply@example.com",
    };
    const target = { kind: "list" as const, pages: [ev.id, plain.id] };
    const replace = (template: SfSettingsInput) => applySfSettingsBulk(admin, { target, template, replaceExisting: true, eventTypeIds: [ev.id, plain.id] });

    // The preview shows each page's partner extras.
    const preview = await previewSfSettingsBulk(admin, target);
    const byId = new Map(preview.pages.map((p) => [p.eventTypeId, p]));
    expect(byId.get(ev.id)?.partnerExtras).toEqual({ logSkippedConverted: true, partnerNotifyLeadCreated: true, partnerDuplicateCheck: true });
    expect(byId.get(plain.id)?.partnerExtras).toEqual({ logSkippedConverted: false, partnerNotifyLeadCreated: false, partnerDuplicateCheck: false });

    // A template that only changes the campaign keeps the page's partner extras and recipients.
    const res = await replace({ ...base, campaignId: "701Hp000001AbCdIAK" });
    expect(res).toMatchObject({ replaced: expect.arrayContaining([ev.id, plain.id]), keptPartnerExtras: [ev.id] });
    expect(await rawRow(ev.id)).toEqual(own);
    const [row] = await sql<{ campaign_id: string }[]>`select campaign_id from app.event_type_sf_settings where event_type_id = ${ev.id}`;
    expect(row.campaign_id).toBe("701Hp000001AbCdIAK");
    const [bulk] = await sql<{ after: Record<string, unknown> }[]>`
      select after from app.audit_log where action = 'sf_settings.bulk_apply' order by created_at desc limit 1`;
    expect(bulk.after).toMatchObject({ keptPartnerExtras: [ev.id] });

    // A template that turns on a partner email replaces the page's email settings and recipients
    // as a group; the log the template leaves off is kept.
    await replace({ ...base, partnerNotifyLeadCreated: true, partnerEmailTo: ["new.partner@example.com"] });
    expect(await rawRow(ev.id)).toEqual({
      log_skipped_converted: true,
      partner_notify_lead_created: true,
      partner_duplicate_check: false,
      partner_email_to: ["new.partner@example.com"],
      partner_email_bcc: [],
      partner_email_reply_to: null,
    });
    expect(await rawRow(plain.id)).toMatchObject({ log_skipped_converted: false, partner_notify_lead_created: true, partner_email_to: ["new.partner@example.com"] });

    // A kept log still needs the ISO, unless the page ends up in create mode.
    await expect(replace({ ...base, isoAccountId: null })).rejects.toThrow(/isoAccountId: .*Skipped Converted/);
    expect(await rawRow(ev.id)).toMatchObject({ log_skipped_converted: true });
    // Both pages now have partner extras of their own, and both keep them.
    const created = await replace({ ...base, isoAccountId: null, leadMode: "create" });
    expect([...created.keptPartnerExtras].sort()).toEqual([ev.id, plain.id].sort());
  });
});

// ---------------------------------------------------------------------------
// Lead outcome, enqueue and the partner email job
// ---------------------------------------------------------------------------

const LEAD = "00QHp00000AbCdEIAA";
const LEAD2 = "00QHp00000ZyXwVIAA";
const OPP = "006Hp00000AbCdEIAA";

type Call = { url: string; body: Record<string, unknown> };
type Reply = { status: number; body?: unknown };

function mockFetch(responses: Reply[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    const r = responses[Math.min(i++, responses.length - 1)];
    return new Response(JSON.stringify(r.body ?? ""), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, calls };
}

const runSf = (http: ReturnType<typeof mockFetch>) => runJobs(createSalesforceHandlers({ fetch: http.fn }), { sql });
const reply = (body: Record<string, unknown>): Reply => ({ status: 200, body });

type PageOpts = {
  mode?: SfLeadMode;
  notify?: boolean;
  dup?: boolean;
  log?: boolean;
  to?: string[];
  bcc?: string[];
  replyTo?: string | null;
};

/** A team page with Salesforce on, a company question mapped to Lead.Company and the given partner extras. */
async function page(o: PageOpts = {}) {
  const host = await makeHost(sql, { name: "Rep One" });
  const team = await makeTeam(sql, [host.id], { name: "Pono Capital Group" });
  const ev = await makeEvent(sql, { teamId: team.id }, { name: "Consult" });
  const to = o.to ?? (o.notify || o.dup ? ["partner@example.com"] : []);
  await sql`
    insert into app.event_type_sf_settings
      (event_type_id, create_sf_lead, lead_mode, static_values, field_mapping, log_skipped_converted,
       partner_notify_lead_created, partner_duplicate_check, partner_email_to, partner_email_bcc, partner_email_reply_to)
    values (${ev.id}, true, ${o.mode ?? "match_or_create"}, ${sql.json({ csbs__ISO__c: ISO })}, ${sql.json({ "q:biz": "Company" })},
            ${o.log ?? false}, ${o.notify ?? false}, ${o.dup ?? false}, ${to}::text[], ${o.bcc ?? []}::text[], ${o.replyTo ?? null})`;
  await sql`
    insert into app.event_type_questions (event_type_id, key, type, label, position)
    values (${ev.id}, 'biz', 'text', ${sql.json({ en: "Business name", es: "Nombre del negocio" })}, 1)`;
  return { host, ev, ref: { kind: "team" as const, slug: team.slug } };
}

let slot = 0;
async function book(p: Awaited<ReturnType<typeof page>>, email = "Ana@Example.com") {
  slot++;
  return createBooking({
    owner: p.ref,
    eventSlug: p.ev.slug,
    language: "en",
    start: futureSlot(2 + Math.floor(slot / 6), 13 + (slot % 6)),
    durationMin: 30,
    name: "Ana Ruiz",
    email,
    phone: "+13055550100",
    timezone: "America/New_York",
    answers: { biz: "Ruiz Bakery" },
  });
}

type JobRowT = { id: string; booking_id: string; payload: Record<string, unknown>; status: string; idempotency_key: string; result: Record<string, unknown> | null };
const partnerJobs = () =>
  sql<JobRowT[]>`select id, booking_id, payload, status, idempotency_key, result from app.jobs where kind = 'partner_email' order by created_at, id`;
const sfJob = async (bookingId: string) =>
  (await sql<JobRowT[]>`select id, booking_id, payload, status, idempotency_key, result from app.jobs where kind = 'sf_lead_create' and booking_id = ${bookingId}`)[0];
const leadStatus = async (bookingId: string) =>
  (await sql<{ sf_lead_status: string | null; sf_lead_id: string | null }[]>`select sf_lead_status, sf_lead_id from app.bookings where id = ${bookingId}`)[0];
const ctx = { log: () => {} };

describe("Meeting Booked email (partner_notify_lead_created)", () => {
  it("enqueues one partner_lead_created job when n8n created the Lead", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    const http = mockFetch([reply({ status: "created", leadId: LEAD })]);
    expect((await runSf(http)).succeeded).toBe(1);
    expect(http.calls[0].body.options).toMatchObject({ partnerDuplicateCheck: false, logSkippedConverted: false });
    const jobs = await partnerJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      booking_id: r.bookingId,
      payload: { bookingId: r.bookingId, template: "partner_lead_created" },
      idempotency_key: `partner_email:${r.bookingId}:lead_created`,
      status: "pending",
    });
    const job = await sfJob(r.bookingId);
    expect(job.result).toMatchObject({ status: "created", partnerEmails: [{ family: "lead_created", template: "partner_lead_created", jobId: jobs[0].id }] });
    expect(job.result).not.toHaveProperty("partnerCheck");
    expect(await leadStatus(r.bookingId)).toEqual({ sf_lead_status: "created", sf_lead_id: LEAD });
  });

  it("also sends for existing (a replayed created)", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    await runSf(mockFetch([reply({ status: "existing", leadId: LEAD })]));
    expect((await partnerJobs()).map((j) => j.payload)).toEqual([{ bookingId: r.bookingId, template: "partner_lead_created" }]);
  });

  it("sends nothing when an existing Lead was updated or the booking was skipped", async () => {
    const p = await page({ notify: true });
    const a = await book(p);
    await runSf(mockFetch([reply({ status: "updated", leadId: LEAD })]));
    const b = await book(p, "other@example.com");
    await runSf(mockFetch([reply({ status: "skipped", leadId: null, reason: "converted_lead", matchedConvertedId: LEAD2 })]));
    expect(await partnerJobs()).toHaveLength(0);
    expect((await sfJob(a.bookingId)).result).toMatchObject({ status: "updated", partnerEmails: [{ family: "lead_created", skipped: "no_new_lead" }] });
    expect((await sfJob(b.bookingId)).result).toMatchObject({ status: "skipped", partnerEmails: [{ family: "lead_created", skipped: "no_new_lead" }] });
  });

  it("sends nothing for a reschedule job", async () => {
    const p = await page({ notify: true, dup: true });
    const r1 = await book(p);
    await runSf(mockFetch([reply({ status: "created", leadId: LEAD })]));
    expect(await partnerJobs()).toHaveLength(1);
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(9, 16) });
    const http = mockFetch([reply({ status: "created", leadId: LEAD, partnerCheck: { kind: "opp_recent", recordType: "opportunity", recordId: OPP, noteDays: 1 } })]);
    await runSf(http);
    expect(http.calls[0].body).toMatchObject({ bookingId: r2.bookingId, isReschedule: true, options: { partnerDuplicateCheck: false } });
    expect((await partnerJobs()).map((j) => j.booking_id)).toEqual([r1.bookingId]);
    expect((await sfJob(r2.bookingId)).result).toMatchObject({
      partnerEmails: [
        { family: "lead_created", skipped: "reschedule" },
        { family: "duplicate", skipped: "reschedule" },
      ],
    });
  });

  it("sends nothing for a booking cancelled before the job ran", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    await cancelByInvitee(r.token, undefined);
    const http = mockFetch([reply({ status: "created", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls).toHaveLength(0);
    expect(await partnerJobs()).toHaveLength(0);
  });

  it("sends nothing for a booking cancelled while n8n was working", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    const fn = (async () => {
      await cancelByInvitee(r.token, undefined);
      return new Response(JSON.stringify({ status: "created", leadId: LEAD }), { status: 200 });
    }) as typeof fetch;
    await runJobs(createSalesforceHandlers({ fetch: fn }), { sql });
    expect(await partnerJobs()).toHaveLength(0);
    expect((await sfJob(r.bookingId)).result).toMatchObject({ partnerEmails: [{ family: "lead_created", skipped: "booking_cancelled" }] });
  });

  it("sends nothing when the booking was rescheduled and the new booking cancelled while n8n was working", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    const fn = (async () => {
      const r2 = await rescheduleByInvitee(r.token, { start: futureSlot(9, 16) });
      await cancelByInvitee(r2.token, undefined);
      return new Response(JSON.stringify({ status: "created", leadId: LEAD }), { status: 200 });
    }) as typeof fetch;
    await runJobs(createSalesforceHandlers({ fetch: fn }), { sql, kinds: ["sf_lead_create"] });
    expect(await partnerJobs()).toHaveLength(0);
    expect((await sfJob(r.bookingId)).result).toMatchObject({ status: "created", partnerEmails: [{ family: "lead_created", skipped: "booking_cancelled" }] });
  });

  it("still sends when the booking was rescheduled while n8n was working and the new booking is live", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    const fn = (async () => {
      await rescheduleByInvitee(r.token, { start: futureSlot(9, 16) });
      return new Response(JSON.stringify({ status: "created", leadId: LEAD }), { status: 200 });
    }) as typeof fetch;
    await runJobs(createSalesforceHandlers({ fetch: fn }), { sql, kinds: ["sf_lead_create"] });
    expect((await partnerJobs()).map((j) => [j.booking_id, j.payload.template])).toEqual([[r.bookingId, "partner_lead_created"]]);
  });

  it("sends nothing for an imported booking", async () => {
    const p = await page({ notify: true });
    const r = await book(p);
    await sql`update app.bookings set import_source = 'calendly', import_ref = 'x' where id = ${r.bookingId}`;
    const http = mockFetch([reply({ status: "created", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls).toHaveLength(0);
    // The jobs_skip_imported_bookings trigger also drops partner_email jobs for imported bookings.
    await sql`
      insert into app.jobs (kind, payload, idempotency_key, booking_id)
      values ('partner_email', ${sql.json({ bookingId: r.bookingId, template: "partner_lead_created" })}, ${"partner_email:" + r.bookingId + ":lead_created"}, ${r.bookingId})`;
    expect(await partnerJobs()).toHaveLength(0);
  });

  it("sends nothing for a superseded job; the new booking's job that takes over sends once", async () => {
    const p = await page({ notify: true });
    const r1 = await book(p);
    const j1 = await sfJob(r1.bookingId);
    await sql`update app.jobs set status = 'running', attempts = 1, locked_until = now() + interval '5 minutes' where id = ${j1.id}`;
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(9, 16) });
    await sql`update app.jobs set status = 'failed', locked_until = null, run_at = now() + interval '1 hour' where id = ${j1.id}`;
    const http = mockFetch([reply({ status: "created", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls.map((c) => c.body.bookingId)).toEqual([r2.bookingId]);
    expect(await sfJob(r1.bookingId)).toMatchObject({ status: "succeeded", result: { skipped: "superseded_by_reschedule" } });
    expect((await partnerJobs()).map((j) => j.booking_id)).toEqual([r2.bookingId]);
  });

  it("keeps one email job when a dead duplicate job is retried and n8n replays the outcome", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const p = await page({ notify: true, dup: true });
    const r = await book(p);
    const dup = reply({
      status: "duplicate",
      leadId: null,
      matchedRecordId: OPP,
      error: "Duplicate",
      partnerCheck: { kind: "opp_recent", recordType: "opportunity", recordId: OPP, noteDays: 2 },
    });
    await runSf(mockFetch([dup]));
    const job = await sfJob(r.bookingId);
    expect(job.status).toBe("dead");
    expect((await partnerJobs()).map((j) => j.payload.template)).toEqual(["partner_duplicate_opp_recent"]);
    await retrySfLeadJob(admin, job.id);
    await runSf(mockFetch([dup]));
    expect((await sfJob(r.bookingId)).status).toBe("dead");
    expect(await partnerJobs()).toHaveLength(1);
  });
});

describe("duplicate notices (partner_duplicate_check)", () => {
  const lead = (kind: "lead_recent" | "lead_stale", recordId = LEAD) => ({ kind, recordType: "lead", recordId, noteDays: kind === "lead_recent" ? 2 : 21, matchedBy: "email" });
  const opp = (kind: "opp_recent" | "opp_stale") => ({ kind, recordType: "opportunity", recordId: OPP, noteDays: kind === "opp_recent" ? 3 : 30, matchedBy: null });

  async function outcome(body: Record<string, unknown>) {
    const p = await page({ dup: true });
    const r = await book(p);
    const http = mockFetch([reply(body)]);
    await runSf(http);
    const jobs = (await partnerJobs()).filter((j) => j.booking_id === r.bookingId);
    return { r, http, jobs, sf: await sfJob(r.bookingId) };
  }

  it("asks n8n for the check and maps each response to the right notice", async () => {
    const stale = await outcome({ status: "updated", leadId: LEAD, partnerCheck: lead("lead_stale") });
    expect(stale.http.calls[0].body.options).toMatchObject({ partnerDuplicateCheck: true });
    expect(stale.jobs.map((j) => [j.payload.template, j.idempotency_key])).toEqual([["partner_duplicate_lead_stale", `partner_email:${stale.r.bookingId}:duplicate`]]);
    expect(stale.sf.result).toMatchObject({
      partnerCheck: { kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 21, matchedBy: "email" },
      partnerEmails: [{ family: "duplicate", template: "partner_duplicate_lead_stale" }],
    });

    const recent = await outcome({ status: "updated", leadId: LEAD, partnerCheck: lead("lead_recent") });
    expect(recent.jobs.map((j) => j.payload.template)).toEqual(["partner_duplicate_lead_recent"]);

    const other = await outcome({ status: "updated", leadId: LEAD, partnerCheck: lead("lead_recent", LEAD2) });
    expect(other.jobs).toHaveLength(0);
    expect(other.sf.result).toMatchObject({ partnerEmails: [{ family: "duplicate", skipped: "reattributed" }] });

    const skipped = await outcome({ status: "skipped", leadId: null, reason: "converted_lead", matchedConvertedId: LEAD2, partnerCheck: lead("lead_stale") });
    expect(skipped.jobs).toHaveLength(0);
    expect(skipped.sf.result).toMatchObject({ partnerEmails: [{ family: "duplicate", skipped: "not_attributed" }] });

    const created = await outcome({ status: "created", leadId: LEAD, partnerCheck: opp("opp_stale") });
    expect(created.jobs.map((j) => j.payload.template)).toEqual(["partner_duplicate_opp_stale"]);
  });

  it("enqueues the notice for a duplicate although the lead job is dead", async () => {
    const d = await outcome({ status: "duplicate", leadId: null, matchedRecordId: OPP, error: "Duplicate rule", partnerCheck: opp("opp_recent") });
    expect(d.sf.status).toBe("dead");
    expect(d.sf.result).toMatchObject({ status: "duplicate", partnerEmails: [{ family: "duplicate", template: "partner_duplicate_opp_recent" }] });
    expect(d.jobs.map((j) => [j.payload.template, j.status])).toEqual([["partner_duplicate_opp_recent", "pending"]]);
    expect(await leadStatus(d.r.bookingId)).toMatchObject({ sf_lead_status: "duplicate" });
  });

  it("sends nothing without a partnerCheck, on a retryable error or for a malformed partnerCheck", async () => {
    const none = await outcome({ status: "updated", leadId: LEAD });
    expect(none.jobs).toHaveLength(0);
    expect(none.sf.result).toMatchObject({ partnerEmails: [{ family: "duplicate", skipped: "no_partner_check" }] });

    const err = await outcome({ status: "error", leadId: null, error: "Partner duplicate check failed: HTTP_503", retryable: true, problems: [], partnerCheck: null });
    expect(err.jobs).toHaveLength(0);
    expect(err.sf.status).toBe("failed");
    expect(await leadStatus(err.r.bookingId)).toMatchObject({ sf_lead_status: "pending" });

    const bad = await outcome({ status: "updated", leadId: LEAD, partnerCheck: { kind: "maybe", recordId: 42 } });
    expect(bad.sf.status).toBe("succeeded");
    expect(await leadStatus(bad.r.bookingId)).toEqual({ sf_lead_status: "updated", sf_lead_id: LEAD });
    expect(bad.jobs).toHaveLength(0);
    expect(bad.sf.result).not.toHaveProperty("partnerCheck");
    expect(bad.sf.result).toMatchObject({ partnerEmails: [{ family: "duplicate", skipped: "no_partner_check" }] });
  });
});

describe("recent Lead protection on reschedules (D9)", () => {
  const recent = (recordId = LEAD) => ({ kind: "lead_recent", recordType: "lead", recordId, noteDays: 1, matchedBy: "email" });

  /** A first booking answered with `first`, then a reschedule; returns the reschedule's n8n request. */
  async function rescheduleAfter(first: Record<string, unknown>) {
    const p = await page({ dup: true });
    const r1 = await book(p);
    await runSf(mockFetch([reply(first)]));
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(9, 16) });
    const http = mockFetch([reply({ status: "updated", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls).toHaveLength(1);
    return { p, r1, r2, body: http.calls[0].body as { isReschedule: boolean; options: Record<string, unknown> } };
  }

  it("asks n8n to keep the owner and ISO of the Lead the first booking's check protected", async () => {
    const { r1, r2, body } = await rescheduleAfter({ status: "updated", leadId: LEAD, partnerCheck: recent() });
    expect((await partnerJobs()).map((j) => [j.booking_id, j.payload.template])).toEqual([[r1.bookingId, "partner_duplicate_lead_recent"]]);
    expect(body).toMatchObject({ isReschedule: true, options: { partnerDuplicateCheck: false, partnerProtectLeadId: LEAD } });
    expect((await sfJob(r2.bookingId)).result).toMatchObject({ status: "updated", isReschedule: true, partnerProtectLeadId: LEAD });
    // The attempt log records a flag, not the Id.
    const [attempt] = await sql<{ request_summary: { options: Record<string, unknown> } }[]>`
      select a.request_summary from app.job_attempts a join app.jobs j on j.id = a.job_id where j.booking_id = ${r2.bookingId}`;
    expect(attempt.request_summary.options).toMatchObject({ partnerProtectLeadId: true });

    // A second reschedule still protects it.
    const r3 = await rescheduleByInvitee(r2.token, { start: futureSlot(10, 15) });
    const http = mockFetch([reply({ status: "updated", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls[0].body).toMatchObject({ bookingId: r3.bookingId, options: { partnerProtectLeadId: LEAD } });
    // No partner email for either reschedule.
    expect(await partnerJobs()).toHaveLength(1);
  });

  it("keeps the protection after the duplicate check is turned off", async () => {
    const p = await page({ dup: true });
    const r1 = await book(p);
    await runSf(mockFetch([reply({ status: "updated", leadId: LEAD, partnerCheck: recent() })]));
    await sql`update app.event_type_sf_settings set partner_duplicate_check = false where event_type_id = ${p.ev.id}`;
    await rescheduleByInvitee(r1.token, { start: futureSlot(9, 16) });
    const http = mockFetch([reply({ status: "updated", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls[0].body.options).toMatchObject({ partnerDuplicateCheck: false, partnerProtectLeadId: LEAD });
  });

  it("protects nothing when the first booking moved or created its Lead", async () => {
    for (const first of [
      { status: "updated", leadId: LEAD, partnerCheck: { ...recent(), kind: "lead_stale", noteDays: 21 } },
      { status: "updated", leadId: LEAD, partnerCheck: recent(LEAD2) },
      { status: "updated", leadId: LEAD },
      { status: "created", leadId: LEAD, partnerCheck: recent() },
    ]) {
      await truncateAll(sql);
      const { r2, body } = await rescheduleAfter(first);
      expect(body.options, JSON.stringify(first)).toMatchObject({ partnerProtectLeadId: null });
      expect((await sfJob(r2.bookingId)).result).not.toHaveProperty("partnerProtectLeadId");
    }
  });
});

describe("partner_email handler", () => {
  async function queued(o: PageOpts = {}) {
    const p = await page({ notify: true, to: ["partner@example.com", "ops@example.com"], bcc: ["audit@example.com"], replyTo: "reply@example.com", ...o });
    const r = await book(p);
    await runSf(mockFetch([reply({ status: "created", leadId: LEAD })]));
    const [job] = await partnerJobs();
    return { p, r, job };
  }

  it("sends one email to the page's recipients with BCC and Reply-To", async () => {
    const { r, job } = await queued();
    expect(await handlePartnerEmail(job, ctx)).toEqual({ result: { sent: true, providerId: "re_partner" } });
    expect(sent).toHaveLength(1);
    const email = sent[0];
    expect(email).toMatchObject({
      to: ["partner@example.com", "ops@example.com"],
      bcc: ["audit@example.com"],
      replyTo: "reply@example.com",
      subject: "Meeting Booked - Ana Ruiz (Ruiz Bakery)",
      tag: "partner_lead_created",
      idempotencyKey: `partner_email:partner_email:${r.bookingId}:lead_created`,
    });
    // Company from the page's mapping (q:biz -> Company), the host's name and the start in Eastern Time.
    const [b] = await sql<{ start_at: Date }[]>`select start_at from app.bookings where id = ${r.bookingId}`;
    expect(email.html).toContain(">Ruiz Bakery</td>");
    expect(email.html).toContain(">Rep One</td>");
    expect(email.html).toContain(`>${partnerStartEt(b.start_at)} ET</td>`);
    expect(email.text).toContain("Business: Ruiz Bakery\nMeeting With: Rep One");

    // The worker drains the job and records counts only, never addresses.
    sent.length = 0;
    expect((await runJobs(emailHandlers, { kinds: ["partner_email"], sql })).succeeded).toBe(1);
    expect(sent).toHaveLength(1);
    const [attempt] = await sql<{ request_summary: Record<string, unknown> }[]>`select request_summary from app.job_attempts where job_id = ${job.id}`;
    expect(attempt.request_summary).toEqual({ template: "partner_lead_created", recipients: 2, bcc: 1 });
  });

  it("uses the duplicate templates with the invitee's company and email", async () => {
    const p = await page({ dup: true });
    await book(p, "Ana.Ruiz@Example.com");
    await runSf(mockFetch([reply({ status: "updated", leadId: LEAD, partnerCheck: { kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 9 } })]));
    const [job] = await partnerJobs();
    await handlePartnerEmail(job, ctx);
    expect(sent[0]).toMatchObject({ to: ["partner@example.com"], bcc: [], subject: "Duplicate Lead Received - Lead Accepted", tag: "partner_duplicate_lead_stale" });
    expect(sent[0]).not.toHaveProperty("replyTo");
    expect(sent[0].html).toContain("<strong>Company:</strong> Ruiz Bakery");
    expect(sent[0].html).toContain("<strong>Email:</strong> ana.ruiz@example.com");
  });

  it("skips when the option was turned off, the recipients emptied or the booking cancelled", async () => {
    const off = await queued();
    await sql`update app.event_type_sf_settings set partner_notify_lead_created = false where event_type_id = ${off.p.ev.id}`;
    expect(await handlePartnerEmail(off.job, ctx)).toEqual({ result: { skipped: "partner_email_disabled" } });

    // The database requires recipients while an option is on. Without that check the handler
    // still refuses to send to nobody (checked in a transaction that is rolled back).
    await truncateAll(sql);
    const empty = await queued();
    const ROLLBACK = new Error("rollback");
    await expect(
      sql.begin(async (tx) => {
        await tx`alter table app.event_type_sf_settings drop constraint event_type_sf_settings_partner_recipients_required`;
        await tx`update app.event_type_sf_settings set partner_email_to = '{}' where event_type_id = ${empty.p.ev.id}`;
        expect(await handlePartnerEmail(empty.job, ctx, { sql: tx })).toEqual({ result: { skipped: "no_recipients" } });
        throw ROLLBACK;
      }),
    ).rejects.toBe(ROLLBACK);
    const [constraint] = await sql`select 1 from pg_constraint where conname = 'event_type_sf_settings_partner_recipients_required'`;
    expect(constraint).toBeTruthy();

    await truncateAll(sql);
    const cancelled = await queued();
    await cancelByInvitee(cancelled.r.token, undefined);
    expect(await handlePartnerEmail(cancelled.job, ctx)).toEqual({ result: { skipped: "booking_cancelled" } });
    expect(sent).toHaveLength(0);
  });

  it("follows a reschedule: the new time and host, or no email when the new booking was cancelled", async () => {
    const moved = await queued();
    const r2 = await rescheduleByInvitee(moved.r.token, { start: futureSlot(9, 16) });
    const [b1] = await sql<{ start_at: Date; status: string }[]>`select start_at, status from app.bookings where id = ${moved.r.bookingId}`;
    const [b2] = await sql<{ start_at: Date }[]>`select start_at from app.bookings where id = ${r2.bookingId}`;
    expect(b1.status).toBe("rescheduled");
    expect(await handlePartnerEmail(moved.job, ctx)).toEqual({ result: { sent: true, providerId: "re_partner" } });
    expect(sent[0].html).toContain(`>${partnerStartEt(b2.start_at)} ET</td>`);
    expect(sent[0].html).not.toContain(partnerStartEt(b1.start_at));
    expect(sent[0].text).toContain(`Date & Time: ${partnerStartEt(b2.start_at)} ET`);

    // Rescheduled twice, then the latest booking cancelled.
    sent.length = 0;
    const r3 = await rescheduleByInvitee(r2.token, { start: futureSlot(10, 15) });
    await cancelByInvitee(r3.token, undefined);
    expect(await handlePartnerEmail(moved.job, ctx)).toEqual({ result: { skipped: "booking_cancelled" } });
    expect(sent).toHaveLength(0);
  });

  it("rejects an invalid payload permanently", async () => {
    await expect(handlePartnerEmail({ id: "x", payload: { bookingId: "nope", template: "partner_lead_created" }, idempotency_key: null }, ctx)).rejects.toThrow(
      "Invalid partner_email payload",
    );
  });
});

describe("Skipped Converted log option", () => {
  it("asks n8n to log the skip and records the skip as before", async () => {
    const p = await page({ log: true });
    const r = await book(p);
    const http = mockFetch([
      reply({ status: "skipped", leadId: null, reason: "converted_lead", matchedConvertedId: LEAD2, problems: ["Lead Log (Skipped Converted) insert failed"] }),
    ]);
    expect((await runSf(http)).succeeded).toBe(1);
    expect(http.calls[0].body.options).toMatchObject({ logSkippedConverted: true, partnerDuplicateCheck: false });
    expect(await leadStatus(r.bookingId)).toEqual({ sf_lead_status: "skipped", sf_lead_id: null });
    const job = await sfJob(r.bookingId);
    expect(Object.keys(job.result!).sort()).toEqual(["leadId", "matchedConvertedId", "mode", "problems", "reason", "status"]);
    expect(job.result).toMatchObject({ status: "skipped", reason: "converted_lead", problems: ["Lead Log (Skipped Converted) insert failed"] });
  });

  it("never asks for the log in create mode", async () => {
    const p = await page({ log: true, mode: "create" });
    await book(p);
    const http = mockFetch([reply({ status: "created", leadId: LEAD })]);
    await runSf(http);
    expect(http.calls[0].body.options).toMatchObject({ logSkippedConverted: false });
  });
});
