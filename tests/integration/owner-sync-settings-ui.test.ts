import type React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeIndividualEventType } from "../helpers/booking-fixtures";
import { ownerSyncSwitch, sfSettings } from "../helpers/owner-sync-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";

/**
 * The per-page owner sync setting in Admin > Booking pages > page > Salesforce and the Owner sync
 * column of Admin > Lead routing (spec 3.7, and the hot-lead warning of 3.4).
 */

const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (req.token && name === "btc_session" ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));

const { renderToReadableStream } = await import("react-dom/server");
const { default: SettingsPage } = await import("@/app/(app)/admin/(admin-only)/event-types/[id]/salesforce/page");
const { default: LeadRoutingPage } = await import("@/app/(app)/admin/(admin-only)/salesforce/lead-routing/page");
const { saveSfSettingsAction } = await import("@/app/(app)/admin/_actions/salesforce");

const IDLE = { status: "idle" } as never;
const LABEL = "Change the Salesforce Lead owner when the host changes";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
  req.token = undefined;
});

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const fields = (over: Record<string, string> = {}) =>
  form({
    createSfLead: "on",
    leadMode: "match_or_create",
    isoAccountId: "",
    campaignId: "",
    ownerMode: "assigned_host",
    ownerFixedId: "",
    fieldMapping: "[]",
    staticValues: "[]",
    partnerEmailTo: "",
    partnerEmailBcc: "",
    partnerEmailReplyTo: "",
    ...over,
  });

async function stored(eventTypeId: string): Promise<boolean | null> {
  const [r] = await sql<{ v: boolean }[]>`select sync_owner_on_host_change as v from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
  return r ? r.v : null;
}

/** Renders a server component tree that has async children (N8nLeadNotice). */
async function render(el: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(el);
  await stream.allReady;
  return new Response(stream).text();
}

async function settingsPage(id: string): Promise<string> {
  return render(await SettingsPage({ params: Promise.resolve({ id }) }));
}

describe("page Salesforce settings: owner sync setting", () => {
  it("shows the setting only while the Lead owner is the assigned host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const eventTypeId = await makeIndividualEventType(sql, host.id);
    await sfSettings(sql, eventTypeId, { sync: true });
    await ownerSyncSwitch(sql, "on");
    await signIn(admin.id);

    const on = await settingsPage(eventTypeId);
    expect(on).toContain(LABEL);
    expect(on).toContain("When an admin or team admin changes the host of a meeting on this page, BTC Scheduler makes the new host the owner of the Salesforce Lead.");
    expect(on).toContain('name="syncOwnerOnHostChange" value="on"');
    expect(on).not.toContain("SF_LEAD_OWNER_SYNC");

    await sfSettings(sql, eventTypeId, { ownerMode: "fixed", sync: false });
    expect(await settingsPage(eventTypeId)).not.toContain(LABEL);
  });

  it("says when the global switch is off", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const eventTypeId = await makeIndividualEventType(sql, host.id);
    await sfSettings(sql, eventTypeId, { sync: true });
    await ownerSyncSwitch(sql, "off");
    await signIn(admin.id);
    expect(await settingsPage(eventTypeId)).toContain("Owner sync is turned off for every page (SF_LEAD_OWNER_SYNC in Admin &gt; Settings)");
  });

  it("saves the setting, and saves it as off when the owner is not the assigned host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const eventTypeId = await makeIndividualEventType(sql, host.id);
    await signIn(admin.id);

    expect(await saveSfSettingsAction(eventTypeId, IDLE, fields({ syncOwnerOnHostChange: "on" }))).toMatchObject({ status: "success" });
    expect(await stored(eventTypeId)).toBe(true);
    expect(await saveSfSettingsAction(eventTypeId, IDLE, fields({ syncOwnerOnHostChange: "off" }))).toMatchObject({ status: "success" });
    expect(await stored(eventTypeId)).toBe(false);
    await saveSfSettingsAction(eventTypeId, IDLE, fields({ syncOwnerOnHostChange: "on" }));
    // The form posts no value while the setting is hidden.
    await saveSfSettingsAction(eventTypeId, IDLE, fields({ ownerMode: "assignment_rules" }));
    expect(await stored(eventTypeId)).toBe(false);
    await saveSfSettingsAction(eventTypeId, IDLE, fields({ ownerMode: "fixed", ownerFixedId: "005Vy00000TpHNtIAN", syncOwnerOnHostChange: "on" }));
    expect(await stored(eventTypeId)).toBe(false);
  });

  it("is refused for anyone but an admin", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const host = await makeUser(sql);
    const eventTypeId = await makeIndividualEventType(sql, host.id);
    await signIn(manager.id);
    await expect(saveSfSettingsAction(eventTypeId, IDLE, fields({ syncOwnerOnHostChange: "on" }))).rejects.toThrow("redirect:/dashboard?error=forbidden");
    await expect(settingsPage(eventTypeId)).rejects.toThrow("redirect:/dashboard?error=forbidden");
    expect(await stored(eventTypeId)).toBeNull();
  });
});

describe("Admin > Lead routing: owner sync column", () => {
  it("lists which pages change the Lead owner and warns about hot leads", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const on = await makeIndividualEventType(sql, host.id, { name: "Synced Page" });
    const off = await makeIndividualEventType(sql, host.id, { name: "Unsynced Page" });
    const fixed = await makeIndividualEventType(sql, host.id, { name: "Fixed Page" });
    const hot = await makeIndividualEventType(sql, host.id, { name: "Hot Page" });
    await sfSettings(sql, on, { sync: true });
    await sfSettings(sql, off, { sync: false });
    await sfSettings(sql, fixed, { ownerMode: "fixed", sync: false });
    await sfSettings(sql, hot, { sync: true, leadMode: "create", setMeetingBookedFields: false });
    await ownerSyncSwitch(sql, "on");
    await signIn(admin.id);

    const html = await render(await LeadRoutingPage());
    expect(html).toContain(">Owner sync<");
    expect(html).toContain("2 pages change the Lead owner when the host changes");
    const row = (name: string) => html.slice(html.indexOf(name), html.indexOf("</tr>", html.indexOf(name)));
    expect(row("Synced Page")).toContain('data-owner-sync="on"');
    expect(row("Unsynced Page")).toContain('data-owner-sync="off"');
    expect(row("Fixed Page")).toContain('data-owner-sync="not_used"');
    expect(row("Hot Page")).toContain("New Leads stay Hot Lead");
    expect(row("Synced Page")).not.toContain("New Leads stay Hot Lead");
    expect(html).not.toContain("SF_LEAD_OWNER_SYNC is off");

    await ownerSyncSwitch(sql, "off");
    expect(await render(await LeadRoutingPage())).toContain("SF_LEAD_OWNER_SYNC is off");
  });
});
