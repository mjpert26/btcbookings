import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { runJobs } from "@/server/jobs/worker";
import { createSalesforceHandlers, enqueueSfLeadIfEnabled } from "@/server/salesforce/jobs";
import {
  applySfSettingsBulk,
  ForbiddenError,
  previewSfSettingsBulk,
  requeueSfLeadJobs,
  SF_REQUEUE_SPACING_SECONDS,
  SfSettingsValidationError,
  type SfBulkTarget,
  type SfSettingsInput,
} from "@/server/salesforce/admin";

const ISO = "001Hp00002abcdeIAA";
const OTHER_ISO = "001Hp00002zzzzzIAA";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const template: SfSettingsInput = {
  createSfLead: true,
  leadMode: "update_only",
  isoAccountId: ISO,
  fieldMapping: { invitee_phone: "MobilePhone" },
  staticValues: { LeadSource: "BTC Scheduler" },
  campaignId: null,
  ownerMode: "assigned_host",
  ownerFixedId: null,
  createTask: true,
  createNote: true,
  setMeetingBookedFields: true,
};

async function personalPage(ownerId: string, slug: string, over: { language?: string; parentId?: string; overrides?: string[] } = {}) {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name, language, parent_event_type_id, overrides)
    values (${ownerId}, ${slug}, ${slug}, ${over.language ?? "en"}, ${over.parentId ?? null}, ${over.overrides ?? []})
    returning id`;
  return et.id;
}

async function teamPage(teamId: string, slug: string, over: { language?: string; parentId?: string } = {}) {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (team_id, slug, name, language, parent_event_type_id, scheduling_mode)
    values (${teamId}, ${slug}, ${slug}, ${over.language ?? "en"}, ${over.parentId ?? null}, 'round_robin')
    returning id`;
  return et.id;
}

async function settingsRow(eventTypeId: string, over: { createSfLead?: boolean; leadMode?: string; iso?: string } = {}) {
  await sql`
    insert into app.event_type_sf_settings (event_type_id, create_sf_lead, lead_mode, static_values)
    values (${eventTypeId}, ${over.createSfLead ?? false}, ${over.leadMode ?? "match_or_create"}::app.sf_lead_mode,
            ${sql.json(over.iso ? { csbs__ISO__c: over.iso } : {})})`;
}

/**
 * Two reps (ana with two pages, ben with one), team rgrowth (one page and an inheriting
 * Spanish variant) and team klend (one page with settings). ana's "intro" page has settings.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin" });
  const ana = await makeUser(sql, { name: "Ana" });
  const ben = await makeUser(sql, { name: "Ben" });
  await sql`update app.users set slug = 'ana' where id = ${ana.id}`;
  await sql`update app.users set slug = 'ben' where id = ${ben.id}`;
  const [rg] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Renaissance Growth', 'rgrowth') returning id`;
  const [kl] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Klendify', 'klend') returning id`;
  const anaIntro = await personalPage(ana.id, "intro");
  const anaConsult = await personalPage(ana.id, "consult");
  const benConsult = await personalPage(ben.id, "consult");
  const rgIntro = await teamPage(rg.id, "financing-intro-call-rg");
  const rgIntroEs = await teamPage(rg.id, "financing-intro-call-rg", { language: "es", parentId: rgIntro });
  const klIntro = await teamPage(kl.id, "intro");
  await settingsRow(anaIntro, { createSfLead: true, leadMode: "create", iso: OTHER_ISO });
  await settingsRow(klIntro, { createSfLead: false });
  return { admin, ana, ben, rg: rg.id, kl: kl.id, anaIntro, anaConsult, benConsult, rgIntro, rgIntroEs, klIntro };
}

async function row(eventTypeId: string) {
  const [r] = await sql<{ create_sf_lead: boolean; lead_mode: string; static_values: Record<string, unknown>; field_mapping: Record<string, string>; owner_mode: string; create_task: boolean; updated_by: string | null }[]>`
    select create_sf_lead, lead_mode::text as lead_mode, static_values, field_mapping, owner_mode::text as owner_mode, create_task, updated_by
    from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
  return r ?? null;
}

async function previewIds(actor: { id: string }, target: SfBulkTarget) {
  const p = await previewSfSettingsBulk(actor, target);
  return p.pages.map((x) => x.eventTypeId).sort();
}

describe("bulk Salesforce settings: selection", () => {
  it("selects pages without settings and lists inheriting variants separately", async () => {
    const w = await world();
    const preview = await previewSfSettingsBulk(w.admin, { kind: "without_settings" });
    expect(preview.pages.map((p) => p.eventTypeId).sort()).toEqual([w.anaConsult, w.benConsult, w.rgIntro].sort());
    expect(preview.pages.every((p) => !p.hasSettings)).toBe(true);
    expect(preview.inheriting.map((v) => v.eventTypeId)).toEqual([w.rgIntroEs]);
    expect(preview.inheriting[0].path).toBe("/t/rgrowth/financing-intro-call-rg/es");
    const rg = preview.pages.find((p) => p.eventTypeId === w.rgIntro)!;
    expect(rg).toMatchObject({ path: "/t/rgrowth/financing-intro-call-rg", owner: "Team: Renaissance Growth", isVariant: false });
  });

  it("selects personal and team pages, optionally for one owner or team", async () => {
    const w = await world();
    expect(await previewIds(w.admin, { kind: "personal" })).toEqual([w.anaIntro, w.anaConsult, w.benConsult].sort());
    expect(await previewIds(w.admin, { kind: "personal", ownerUserId: w.ana.id })).toEqual([w.anaIntro, w.anaConsult].sort());
    expect(await previewIds(w.admin, { kind: "team" })).toEqual([w.rgIntro, w.klIntro].sort());
    expect(await previewIds(w.admin, { kind: "team", teamId: w.kl })).toEqual([w.klIntro]);
    const kl = await previewSfSettingsBulk(w.admin, { kind: "team", teamId: w.kl });
    expect(kl.pages[0]).toMatchObject({ hasSettings: true, createSfLead: false, leadMode: "match_or_create" });
  });

  it("selects an explicit list of links and ids and reports entries that match nothing", async () => {
    const w = await world();
    const preview = await previewSfSettingsBulk(w.admin, {
      kind: "list",
      pages: [
        "https://book.bigthinkcapital.com/t/rgrowth/financing-intro-call-rg?utm=x",
        "book.bigthinkcapital.com/ben/consult",
        `/admin/event-types/${w.anaConsult}/salesforce`,
        "/t/rgrowth/financing-intro-call-rg/es",
        "/ana/missing",
        "not a page",
      ],
    });
    expect(preview.pages.map((p) => p.eventTypeId).sort()).toEqual([w.rgIntro, w.benConsult, w.anaConsult].sort());
    expect(preview.inheriting.map((v) => v.eventTypeId)).toEqual([w.rgIntroEs]);
    expect(preview.unmatched).toEqual(["/ana/missing", "not a page"]);
  });

  it("includes a variant that overrides its parent's settings", async () => {
    const w = await world();
    const anaEs = await personalPage(w.ana.id, "consult", { language: "es", parentId: w.anaConsult, overrides: ["sf_settings"] });
    const preview = await previewSfSettingsBulk(w.admin, { kind: "personal", ownerUserId: w.ana.id });
    expect(preview.pages.map((p) => p.eventTypeId)).toContain(anaEs);
    expect(preview.pages.find((p) => p.eventTypeId === anaEs)).toMatchObject({ isVariant: true, path: "/ana/consult/es", hasSettings: false });
    expect(preview.inheriting).toHaveLength(0);
  });
});

describe("bulk Salesforce settings: apply", () => {
  it("creates settings only where none exist unless Replace existing settings is ticked", async () => {
    const w = await world();
    const target: SfBulkTarget = { kind: "personal" };
    const ids = await previewIds(w.admin, target);
    const before = await row(w.anaIntro);

    const res = await applySfSettingsBulk(w.admin, { target, template, replaceExisting: false, eventTypeIds: ids });
    expect(res.created.sort()).toEqual([w.anaConsult, w.benConsult].sort());
    expect(res.replaced).toEqual([]);
    expect(res.keptExisting).toEqual([w.anaIntro]);
    expect(res.notInTarget).toEqual([]);

    // The existing row is untouched.
    expect(await row(w.anaIntro)).toEqual(before);
    expect(await row(w.anaConsult)).toMatchObject({
      create_sf_lead: true,
      lead_mode: "update_only",
      static_values: { csbs__ISO__c: ISO, LeadSource: "BTC Scheduler" },
      field_mapping: { invitee_phone: "MobilePhone" },
      owner_mode: "assigned_host",
      create_task: true,
      updated_by: w.admin.id,
    });
    // Pages outside the target are untouched.
    expect(await row(w.rgIntro)).toBeNull();

    const replaced = await applySfSettingsBulk(w.admin, { target, template, replaceExisting: true, eventTypeIds: ids });
    expect(replaced.created).toEqual([]);
    expect(replaced.replaced.sort()).toEqual(ids);
    expect(await row(w.anaIntro)).toMatchObject({ create_sf_lead: true, lead_mode: "update_only", static_values: { csbs__ISO__c: ISO, LeadSource: "BTC Scheduler" } });
  });

  it("writes the same audit entries as a page save, plus one summary with the page ids", async () => {
    const w = await world();
    const target: SfBulkTarget = { kind: "personal", ownerUserId: w.ana.id };
    const ids = await previewIds(w.admin, target);
    await applySfSettingsBulk(w.admin, { target, template, replaceExisting: false, eventTypeIds: ids });

    const consult = await sql`select action, before, after from app.audit_log where entity_id = ${w.anaConsult} order by action`;
    expect(consult.map((a) => a.action)).toEqual(["sf_settings.toggle", "sf_settings.update"]);
    expect(consult[0]).toMatchObject({ before: { createSfLead: false }, after: { createSfLead: true } });
    expect(consult[1].before).toMatchObject({ hasOwnSettings: false, provenance: "none" });
    expect(consult[1].after).toMatchObject({ hasOwnSettings: true, provenance: "own", leadMode: "update_only", isoAccountId: ISO });
    // Kept pages get no entries.
    expect(await sql`select 1 from app.audit_log where entity_id = ${w.anaIntro}`).toHaveLength(0);

    const [summary] = await sql`select actor_user_id, entity_type, entity_id, after from app.audit_log where action = 'sf_settings.bulk_apply'`;
    expect(summary).toMatchObject({ actor_user_id: w.admin.id, entity_type: "event_type_sf_settings", entity_id: null });
    expect(summary.after).toMatchObject({
      target: { kind: "personal", ownerUserId: w.ana.id },
      replaceExisting: false,
      created: [w.anaConsult],
      replaced: [],
      keptExisting: [w.anaIntro],
      template: { createSfLead: true, leadMode: "update_only", isoAccountId: ISO, ownerMode: "assigned_host" },
    });

    // Replacing records the overwritten values in the page's update entry.
    await applySfSettingsBulk(w.admin, { target, template, replaceExisting: true, eventTypeIds: ids });
    const [update] = await sql`select before, after from app.audit_log where entity_id = ${w.anaIntro} and action = 'sf_settings.update'`;
    expect(update.before).toMatchObject({ leadMode: "create", isoAccountId: OTHER_ISO });
    expect(update.after).toMatchObject({ leadMode: "update_only", isoAccountId: ISO });
    // anaIntro was already on, so its toggle is unchanged; anaConsult had nothing left to change.
    expect(await sql`select 1 from app.audit_log where entity_id = ${w.anaIntro} and action = 'sf_settings.toggle'`).toHaveLength(0);
    expect(await sql`select 1 from app.audit_log where action = 'sf_settings.update' and entity_id = ${w.anaConsult}`).toHaveLength(1);
    expect(await sql`select 1 from app.audit_log where action = 'sf_settings.bulk_apply'`).toHaveLength(2);
  });

  it("keeps a page's question mappings when replacing its settings", async () => {
    const w = await world();
    // Set on the page itself: questions differ per page, so the bulk template cannot carry them.
    await sql`
      update app.event_type_sf_settings
      set field_mapping = ${sql.json({ "q:what_is_your_phone_number": "Phone", "q:business_name": "Company", "q:budget": "LeadSource", invitee_name: "Title" })}
      where event_type_id = ${w.anaIntro}`;
    const target: SfBulkTarget = { kind: "list", pages: [w.anaIntro] };
    const preview = await previewSfSettingsBulk(w.admin, target);
    expect(preview.pages[0]).toMatchObject({ eventTypeId: w.anaIntro, hasSettings: true, questionMappings: 3 });

    const res = await applySfSettingsBulk(w.admin, {
      target,
      // invitee_phone -> Phone collides with the page's phone question, which wins. The static
      // LeadSource wins over the page's question mapping to the same field.
      template: { ...template, fieldMapping: { invitee_phone: "Phone", invitee_email: "Email" } },
      replaceExisting: true,
      eventTypeIds: [w.anaIntro],
    });
    expect(res.replaced).toEqual([w.anaIntro]);
    expect((await row(w.anaIntro))!.field_mapping).toEqual({
      "q:what_is_your_phone_number": "Phone",
      "q:business_name": "Company",
      invitee_email: "Email",
    });
    const [update] = await sql`select before, after from app.audit_log where entity_id = ${w.anaIntro} and action = 'sf_settings.update'`;
    expect(update.after.fieldMapping).toEqual({ "q:what_is_your_phone_number": "Phone", "q:business_name": "Company", invitee_email: "Email" });
  });

  it("changes only the confirmed pages that still match the target", async () => {
    const w = await world();
    const target: SfBulkTarget = { kind: "without_settings" };
    const ids = await previewIds(w.admin, target);
    // After the preview: a new page appears, and one previewed page gets settings elsewhere.
    const late = await personalPage(w.ben.id, "late");
    await settingsRow(w.benConsult, { createSfLead: false });

    const res = await applySfSettingsBulk(w.admin, { target, template, replaceExisting: true, eventTypeIds: ids });
    expect(res.created.sort()).toEqual([w.anaConsult, w.rgIntro].sort());
    expect(res.notInTarget).toEqual([w.benConsult]);
    expect(await row(late)).toBeNull();
    expect(await row(w.benConsult)).toMatchObject({ create_sf_lead: false, lead_mode: "match_or_create" });
  });

  it("never changes an inheriting variant, even when listed", async () => {
    const w = await world();
    const target: SfBulkTarget = { kind: "list", pages: [w.rgIntroEs, w.rgIntro] };
    const res = await applySfSettingsBulk(w.admin, { target, template, replaceExisting: true, eventTypeIds: [w.rgIntroEs, w.rgIntro] });
    expect(res.created).toEqual([w.rgIntro]);
    expect(res.notInTarget).toEqual([w.rgIntroEs]);
    expect(await row(w.rgIntroEs)).toBeNull();
    const [es] = await sql`select overrides from app.event_types where id = ${w.rgIntroEs}`;
    expect(es.overrides).toEqual([]);
  });

  it("validates the template like a page save and writes nothing on error", async () => {
    const w = await world();
    const target: SfBulkTarget = { kind: "without_settings" };
    const ids = await previewIds(w.admin, target);
    const attempts: SfSettingsInput[] = [
      { ...template, isoAccountId: "005Hp00000AbCdE" },
      { ...template, ownerMode: "fixed", ownerFixedId: null },
      { ...template, staticValues: { csbs__ISO__c: ISO } },
      { ...template, fieldMapping: { "q:company": "Company" } },
      { ...template, fieldMapping: { invitee_email: "OwnerId" } },
    ];
    for (const t of attempts) {
      await expect(applySfSettingsBulk(w.admin, { target, template: t, replaceExisting: false, eventTypeIds: ids })).rejects.toBeInstanceOf(SfSettingsValidationError);
    }
    expect(await sql`select 1 from app.event_type_sf_settings`).toHaveLength(2);
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });

  it("denies managers and agents", async () => {
    const w = await world();
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql, { role: "user" });
    const target: SfBulkTarget = { kind: "without_settings" };
    for (const actor of [manager, agent]) {
      await expect(previewSfSettingsBulk(actor, target)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(applySfSettingsBulk(actor, { target, template, replaceExisting: true, eventTypeIds: [w.anaConsult] })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(requeueSfLeadJobs(actor)).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(await row(w.anaConsult)).toBeNull();
    expect(await sql`select 1 from app.audit_log`).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Lead jobs: 401 classification and re-queue
// ---------------------------------------------------------------------------

function mockFetch(responses: Array<{ status: number; body?: unknown }>) {
  let i = 0;
  return (async () => {
    const r = responses[Math.min(i++, responses.length - 1)];
    return new Response(typeof r.body === "string" ? r.body : JSON.stringify(r.body ?? ""), { status: r.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

let slot = 0;
async function leadBooking(eventTypeId: string, hostId: string, over: { rescheduledFrom?: string } = {}) {
  // One hour apart, so the host's bookings never overlap.
  const start = new Date(Date.UTC(2026, 11, 15, 0, 0) + slot++ * 3_600_000);
  const end = new Date(start.getTime() + 30 * 60_000);
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone,
                              location_type, manage_token_hash, rescheduled_from_id)
    values (${eventTypeId}, 'confirmed', ${start}, ${end}, 'Ana Ruiz',
            'ana@example.com', 'America/New_York', 'teams', ${"h" + Math.random()}, ${over.rescheduledFrom ?? null})
    returning id`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range)
    values (${b.id}, ${hostId}, 'primary', tstzrange(${start}, ${end}))`;
  return b.id;
}

async function leadJob(bookingId: string, eventTypeId: string) {
  return (await sql.begin((tx) => enqueueSfLeadIfEnabled(tx, bookingId, eventTypeId)))!;
}

async function job(id: string) {
  const [j] = await sql<{ status: string; attempts: number; max_attempts: number; run_at: Date; last_error: string | null }[]>`
    select status, attempts, max_attempts, run_at, last_error from app.jobs where id = ${id}`;
  return j;
}

async function leadStatus(bookingId: string) {
  const [b] = await sql<{ sf_lead_status: string | null }[]>`select sf_lead_status from app.bookings where id = ${bookingId}`;
  return b.sf_lead_status;
}

async function leadPage() {
  const host = await makeUser(sql, { name: "Rep" });
  const eventTypeId = await personalPage(host.id, "consult");
  await sql`
    insert into app.event_type_sf_settings (event_type_id, create_sf_lead, lead_mode)
    values (${eventTypeId}, true, 'match_or_create')`;
  return { host, eventTypeId };
}

describe("lead job retries", () => {
  it("retries a 401 with a retryable:false contract body instead of failing permanently", async () => {
    const p = await leadPage();
    const bookingId = await leadBooking(p.eventTypeId, p.host.id);
    const jobId = await leadJob(bookingId, p.eventTypeId);
    expect((await job(jobId)).max_attempts).toBe(8);
    const unauthorized = { status: 401, body: { status: "error", leadId: null, error: "unauthorized", retryable: false, problems: [] } };
    const handlers = createSalesforceHandlers({ fetch: mockFetch([unauthorized]) });

    const started = Date.now();
    const report = await runJobs(handlers, { sql });
    expect(report.retried).toBe(1);
    let j = await job(jobId);
    expect(j.status).toBe("failed");
    expect(j.last_error).toMatch(/HTTP 401/);
    // First delay of the lead schedule: one minute plus up to 10% jitter.
    expect(j.run_at.getTime() - started).toBeGreaterThanOrEqual(59_000);
    expect(j.run_at.getTime() - started).toBeLessThan(75_000);
    expect(await leadStatus(bookingId)).toBe("pending");

    // The second failure waits five minutes.
    await sql`update app.jobs set run_at = now() - interval '1 second' where id = ${jobId}`;
    const again = Date.now();
    await runJobs(handlers, { sql });
    j = await job(jobId);
    expect(j).toMatchObject({ status: "failed", attempts: 2 });
    expect(j.run_at.getTime() - again).toBeGreaterThanOrEqual(299_000);

    // Only the final attempt ends the job and marks the lead failed.
    await sql`update app.jobs set run_at = now() - interval '1 second', attempts = max_attempts - 1 where id = ${jobId}`;
    expect((await runJobs(handlers, { sql })).dead).toBe(1);
    expect(await leadStatus(bookingId)).toBe("failed");
  });

  it("still treats other retryable:false errors as permanent", async () => {
    const p = await leadPage();
    const bookingId = await leadBooking(p.eventTypeId, p.host.id);
    const jobId = await leadJob(bookingId, p.eventTypeId);
    const handlers = createSalesforceHandlers({ fetch: mockFetch([{ status: 422, body: { status: "error", error: "invalid JSON body", retryable: false } }]) });
    expect((await runJobs(handlers, { sql })).dead).toBe(1);
    expect((await job(jobId)).status).toBe("dead");
  });
});

describe("re-queue failed lead jobs", () => {
  async function failedJobs() {
    const p = await leadPage();
    const b1 = await leadBooking(p.eventTypeId, p.host.id);
    const b2 = await leadBooking(p.eventTypeId, p.host.id);
    const b3 = await leadBooking(p.eventTypeId, p.host.id);
    const b4 = await leadBooking(p.eventTypeId, p.host.id);
    const [j1, j2, j3, j4] = [await leadJob(b1, p.eventTypeId), await leadJob(b2, p.eventTypeId), await leadJob(b3, p.eventTypeId), await leadJob(b4, p.eventTypeId)];
    await sql`update app.jobs set status = 'dead', attempts = 8, last_error = 'n8n returned HTTP 401' where id in (${j1}, ${j2})`;
    await sql`update app.jobs set status = 'failed', attempts = 3, run_at = now() + interval '2 hours' where id = ${j3}`;
    await sql`update app.jobs set status = 'succeeded', attempts = 1 where id = ${j4}`;
    await sql`update app.bookings set sf_lead_status = 'failed' where id in (${b1}, ${b2})`;
    return { p, b1, b2, b3, b4, j1, j2, j3, j4 };
  }

  it("re-queues every failed or dead job with a new budget and audits each one", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await failedJobs();
    const res = await requeueSfLeadJobs(admin);
    expect(res.requeued.map((r) => r.id).sort()).toEqual([f.j1, f.j2, f.j3].sort());
    expect(res.skipped).toEqual([]);
    expect(res.more).toBe(false);

    for (const id of [f.j1, f.j2]) expect(await job(id)).toMatchObject({ status: "pending", attempts: 8, max_attempts: 16 });
    const j3 = await job(f.j3);
    expect(j3).toMatchObject({ status: "pending", attempts: 3, max_attempts: 11 });
    // The re-queued jobs are spread out in creation order, so other outbox work (confirmation
    // emails, calendar writes), which the worker claims in run_at order, is not held up.
    const runAts = await Promise.all([f.j1, f.j2, f.j3].map(async (id) => (await job(id)).run_at.getTime()));
    expect(runAts[0]).toBeLessThanOrEqual(Date.now() + 1000);
    expect(runAts[1] - runAts[0]).toBe(SF_REQUEUE_SPACING_SECONDS * 1000);
    expect(runAts[2] - runAts[1]).toBe(SF_REQUEUE_SPACING_SECONDS * 1000);
    expect((await job(f.j4)).status).toBe("succeeded");
    expect(await leadStatus(f.b1)).toBe("pending");

    const retries = await sql`select entity_id, before, after from app.audit_log where action = 'sf_lead_job.retry' order by entity_id`;
    expect(retries.map((r) => r.entity_id).sort()).toEqual([f.j1, f.j2, f.j3].sort());
    expect(retries.find((r) => r.entity_id === f.j1)).toMatchObject({ before: { status: "dead", maxAttempts: 8 }, after: { status: "pending", maxAttempts: 16 } });
    const [bulk] = await sql`select actor_user_id, after from app.audit_log where action = 'sf_lead_job.retry_bulk'`;
    expect(bulk.actor_user_id).toBe(admin.id);
    expect(bulk.after.bookingId).toBeNull();
    expect([...bulk.after.requeuedJobIds].sort()).toEqual([f.j1, f.j2, f.j3].sort());

    // Nothing left to re-queue: no entries are written.
    expect(await requeueSfLeadJobs(admin)).toEqual({ requeued: [], skipped: [], more: false });
    expect(await sql`select 1 from app.audit_log where action = 'sf_lead_job.retry_bulk'`).toHaveLength(1);
  });

  it("re-queues only the jobs of one booking", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await failedJobs();
    const res = await requeueSfLeadJobs(admin, { bookingId: f.b2 });
    expect(res.requeued).toEqual([{ id: f.j2, bookingId: f.b2 }]);
    expect((await job(f.j1)).status).toBe("dead");
    expect((await job(f.j2)).status).toBe("pending");
    const [bulk] = await sql`select after from app.audit_log where action = 'sf_lead_job.retry_bulk'`;
    expect(bulk.after).toMatchObject({ bookingId: f.b2, requeuedJobIds: [f.j2] });
  });

  it("skips the job of a rescheduled booking without stopping the others", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await failedJobs();
    // b1 was rescheduled to b5, whose own job owns the lead now.
    await sql`update app.bookings set status = 'rescheduled' where id = ${f.b1}`;
    const b5 = await leadBooking(f.p.eventTypeId, f.p.host.id, { rescheduledFrom: f.b1 });
    await leadJob(b5, f.p.eventTypeId);

    const res = await requeueSfLeadJobs(admin);
    expect(res.skipped).toEqual([{ id: f.j1, reason: "rescheduled" }]);
    expect(res.requeued.map((r) => r.id).sort()).toEqual([f.j2, f.j3].sort());
    expect((await job(f.j1)).status).toBe("dead");
    expect((await job(f.j2)).status).toBe("pending");
  });
});
