import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeIndividualEventType } from "../helpers/booking-fixtures";
import { ownerSyncSwitch } from "../helpers/owner-sync-fixtures";
import { serviceTx, type Sql } from "@/server/db/client";
import { applySfSettingsBulk, ForbiddenError, saveSfSettings, type SfSettingsInput } from "@/server/salesforce/admin";
import { ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";

/**
 * The per-page setting "Change the Salesforce Lead owner when the host changes"
 * (sync_owner_on_host_change, spec 3.7) in the page and bulk Salesforce settings.
 */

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

const base: SfSettingsInput = { createSfLead: true, ownerMode: "assigned_host" };

async function stored(eventTypeId: string): Promise<boolean | null> {
  const [r] = await sql<{ v: boolean }[]>`select sync_owner_on_host_change as v from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
  return r ? r.v : null;
}

async function settingsAudit(eventTypeId: string) {
  return sql<{ before: Record<string, unknown>; after: Record<string, unknown> }[]>`
    select before, after from app.audit_log where action = 'sf_settings.update' and entity_id = ${eventTypeId} order by created_at, id
  `;
}

async function page() {
  const admin = await makeUser(sql, { role: "admin" });
  const host = await makeUser(sql);
  const eventTypeId = await makeIndividualEventType(sql, host.id);
  return { admin, host, eventTypeId };
}

describe("saveSfSettings: sync_owner_on_host_change", () => {
  it("turns the setting on and off with the settings audit diff", async () => {
    const { admin, eventTypeId } = await page();
    const view = await saveSfSettings(admin, eventTypeId, { ...base, syncOwnerOnHostChange: true });
    expect(view.own?.syncOwnerOnHostChange).toBe(true);
    expect(view.effective?.syncOwnerOnHostChange).toBe(true);
    expect(await stored(eventTypeId)).toBe(true);

    await saveSfSettings(admin, eventTypeId, { ...base, syncOwnerOnHostChange: false });
    expect(await stored(eventTypeId)).toBe(false);
    const audit = await settingsAudit(eventTypeId);
    expect(audit[0].after).toMatchObject({ syncOwnerOnHostChange: true });
    expect(audit[1]).toEqual({ before: { syncOwnerOnHostChange: true }, after: { syncOwnerOnHostChange: false } });
  });

  it("saves it as off when the Lead owner is not the assigned host", async () => {
    const { admin, eventTypeId } = await page();
    await saveSfSettings(admin, eventTypeId, { ...base, syncOwnerOnHostChange: true });
    const view = await saveSfSettings(admin, eventTypeId, { ...base, ownerMode: "fixed", ownerFixedId: "005Vy00000TpHNtIAN", syncOwnerOnHostChange: true });
    expect(view.own?.syncOwnerOnHostChange).toBe(false);
    expect(await stored(eventTypeId)).toBe(false);
    await saveSfSettings(admin, eventTypeId, { ...base, ownerMode: "assignment_rules", syncOwnerOnHostChange: true });
    expect(await stored(eventTypeId)).toBe(false);
  });

  it("keeps the stored value when a save leaves the field out, and starts off for a new page", async () => {
    const { admin, eventTypeId } = await page();
    await saveSfSettings(admin, eventTypeId, base);
    expect(await stored(eventTypeId)).toBe(false);
    await saveSfSettings(admin, eventTypeId, { ...base, syncOwnerOnHostChange: true });
    await saveSfSettings(admin, eventTypeId, { ...base, createTask: true });
    expect(await stored(eventTypeId)).toBe(true);
    // Leaving assigned_host clears it even when the field is left out.
    await saveSfSettings(admin, eventTypeId, { ...base, ownerMode: "assignment_rules" });
    expect(await stored(eventTypeId)).toBe(false);
  });

  it("is for admins only", async () => {
    const { host, eventTypeId } = await page();
    const manager = await makeUser(sql, { role: "manager" });
    for (const actor of [host, manager]) {
      await expect(saveSfSettings(actor, eventTypeId, { ...base, syncOwnerOnHostChange: true })).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(await stored(eventTypeId)).toBeNull();
  });

  it("decides whether a swap queues an owner sync", async () => {
    const { admin, eventTypeId } = await page();
    await ownerSyncSwitch(sql, "on");
    const plan = () => serviceTx((tx) => ownerSyncPlan(tx, { eventTypeId, primaryChanged: true, imported: false }));
    await saveSfSettings(admin, eventTypeId, base);
    expect(await plan()).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    await saveSfSettings(admin, eventTypeId, { ...base, syncOwnerOnHostChange: true });
    expect(await plan()).toEqual({ status: "queued", reason: null });
  });
});

describe("applySfSettingsBulk: sync_owner_on_host_change", () => {
  it("applies the template's value to new and replaced pages", async () => {
    const { admin, host, eventTypeId: existing } = await page();
    const fresh = await makeIndividualEventType(sql, host.id);
    await saveSfSettings(admin, existing, base);
    const target = { kind: "list" as const, pages: [existing, fresh] };
    const ids = [existing, fresh];

    const kept = await applySfSettingsBulk(admin, { target, template: { ...base, syncOwnerOnHostChange: true }, replaceExisting: false, eventTypeIds: ids });
    expect(kept.created).toEqual([fresh]);
    expect(await stored(fresh)).toBe(true);
    expect(await stored(existing)).toBe(false);

    await applySfSettingsBulk(admin, { target, template: { ...base, syncOwnerOnHostChange: true }, replaceExisting: true, eventTypeIds: ids });
    expect(await stored(existing)).toBe(true);
    const [bulk] = await sql<{ after: { template: Record<string, unknown> } }[]>`
      select after from app.audit_log where action = 'sf_settings.bulk_apply' order by created_at desc, id limit 1
    `;
    expect(bulk.after.template).toMatchObject({ syncOwnerOnHostChange: true });

    // A template whose owner is not the assigned host turns it off.
    await applySfSettingsBulk(admin, {
      target,
      template: { ...base, ownerMode: "assignment_rules", syncOwnerOnHostChange: true },
      replaceExisting: true,
      eventTypeIds: ids,
    });
    expect(await stored(existing)).toBe(false);
    expect(await stored(fresh)).toBe(false);
    expect((await settingsAudit(existing)).at(-1)?.after).toMatchObject({ syncOwnerOnHostChange: false });
  });
});
