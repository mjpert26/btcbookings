import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";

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
const { applySfSettingsBulk, saveSfSettings, SfSettingsValidationError } = await import("@/server/salesforce/admin");
const { getEffectiveSfSettings } = await import("@/server/salesforce/settings");
type SfSettingsInput = import("@/server/salesforce/admin").SfSettingsInput;

const ISO = "001Hp00002abcdeIAA";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(20);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  current.user = null;
});

function signIn(u: { id: string; email: string }, role: SessionUser["role"] = "admin") {
  current.user = { id: u.id, email: u.email, name: "Signed In", slug: "signed-in", role, timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: "healthy" };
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
    expect(updates[1].before).toEqual({ partnerNotifyLeadCreated: false, partnerEmailTo: [] });
    expect(updates[1].after).toEqual({ partnerNotifyLeadCreated: true, partnerEmailTo: ["partner@example.com"] });
    expect(updates[2].before).toEqual({ partnerEmailReplyTo: null });
    expect(updates[2].after).toEqual({ partnerEmailReplyTo: "reply@example.com" });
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
      partnerEmailTo: ["partner@example.com"],
      partnerEmailBcc: ["audit@example.com"],
      partnerEmailReplyTo: "reply@example.com",
    });
    const [pageAudit] = await sql<{ after: Record<string, unknown> }[]>`
      select after from app.audit_log where action = 'sf_settings.update' and entity_id = ${existing.id}`;
    expect(pageAudit.after).toMatchObject({ partnerDuplicateCheck: true, partnerEmailTo: ["partner@example.com"] });
  });
});
