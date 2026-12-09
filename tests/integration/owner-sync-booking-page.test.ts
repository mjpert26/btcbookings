import type React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import {
  changeOwnerAnswer,
  fakeN8n,
  LEAD,
  NEW_OWNER_SF,
  OLD_OWNER_SF,
  ownerSyncBooking,
  ownerSyncJob,
  ownerSyncSwitch,
  runJob,
  sfSettings,
  swapPrimary,
} from "../helpers/owner-sync-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { createOwnerSyncHandlers } from "@/server/salesforce/owner-sync";

/**
 * The owner sync lines of the booking page's Salesforce card and "Re-sync Salesforce owner"
 * (spec 2.7, 3.4, 3.6). Admins only; nobody else sees the lines or any Salesforce Id.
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
  usePathname: () => "/bookings",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));

const { renderToReadableStream, renderToStaticMarkup } = await import("react-dom/server");
const { default: BookingDetailPage } = await import("@/app/(app)/bookings/[id]/page");
const { resyncSalesforceOwnerAction } = await import("@/app/(app)/bookings/[id]/salesforce-owner-actions");

const IDLE = { status: "idle" } as never;
const RESYNC = "Re-sync Salesforce owner";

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
  await ownerSyncSwitch(sql, "on");
});

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}-${Math.random()}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

async function render(el: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(el);
  await stream.allReady;
  return new Response(stream).text();
}

async function page(bookingId: string): Promise<string> {
  return render(await BookingDetailPage({ params: Promise.resolve({ id: bookingId }) }));
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

/** A swapped booking whose owner sync ran with the given answer. */
async function synced(answer: Record<string, unknown>, opts: { team?: boolean } = {}) {
  const f = await ownerSyncBooking(sql, { team: opts.team });
  const b = await makeUser(sql, { name: "Bea Newhost" });
  await swapPrimary(sql, f.bookingId, b.id);
  const jobId = await ownerSyncJob(sql, f.bookingId);
  const n8n = fakeN8n(() => ({ body: changeOwnerAnswer(answer) }));
  await runJob(sql, createOwnerSyncHandlers({ sql, fetch: n8n.fetch }), jobId);
  return { ...f, b, jobId };
}

describe("booking page: owner sync lines", () => {
  it("shows admins the last outcome, the owner Ids and the re-sync button", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "updated" });
    await signIn(admin.id);
    const html = await page(s.bookingId);
    expect(html).toContain("Lead owner changed to Bea Newhost");
    expect(html).toContain(`${OLD_OWNER_SF} → ${NEW_OWNER_SF}`);
    expect(html).toContain(RESYNC);
    expect(html).not.toContain("Re-sync can override the Salesforce owner change");
    expect(html).not.toContain("Salesforce changed the owner after the update");
  });

  it("says when Salesforce changed the owner after the update", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "updated", ownerApplied: false });
    await signIn(admin.id);
    expect(await page(s.bookingId)).toContain("Salesforce changed the owner after the update");
  });

  it("shows the problems n8n reported with the outcome", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "updated", taskMoved: 0, problems: ["Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION"] });
    await signIn(admin.id);
    expect(await page(s.bookingId)).toContain("Not completed in Salesforce: Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION");
    const [job] = await sql<{ result: { problems: string[] } }[]>`select result from app.jobs where id = ${s.jobId}`;
    expect(job.result.problems).toEqual(["Meeting Booked Task move failed: FIELD_CUSTOM_VALIDATION_EXCEPTION"]);
  });

  it("offers the override only after owner_changed_elsewhere", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "skipped", reason: "owner_changed_elsewhere", ownerId: OLD_OWNER_SF });
    await signIn(admin.id);
    const html = await page(s.bookingId);
    expect(html).toContain("Not changed: Someone else owns the Lead now; it was changed in Salesforce");
    expect(html).toContain("Re-sync can override the Salesforce owner change, with a reason.");
  });

  it("shows a waiting job and why a re-sync is not available", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "unchanged" });
    await ownerSyncJob(sql, s.bookingId);
    await sfSettings(sql, s.eventTypeId, { sync: false });
    await signIn(admin.id);
    const html = await page(s.bookingId);
    expect(html).toContain("An owner sync is waiting to run");
    expect(html).toContain("Re-sync is not available: The page does not change the Lead owner when the host changes.");
    expect(html).not.toContain(RESYNC);
  });

  it("shows nothing on a page that never syncs owners", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql, { settings: { ownerMode: "fixed" } });
    await signIn(admin.id);
    const html = await page(f.bookingId);
    expect(html).not.toContain("Owner sync");
    expect(html).not.toContain(RESYNC);
  });

  it("shows hosts, team admins and managers no owner sync lines and no Salesforce Ids", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const teamAdmin = await makeUser(sql);
    const s = await synced({ status: "skipped", reason: "owner_changed_elsewhere", ownerId: OLD_OWNER_SF }, { team: true });
    await sql`insert into app.team_admins (team_id, user_id) select team_id, ${teamAdmin.id} from app.event_types where id = ${s.eventTypeId}`;
    for (const viewer of [s.b, s.host, manager, teamAdmin]) {
      await signIn(viewer.id);
      const html = await page(s.bookingId).catch((e: Error) => e.message);
      expect(html).not.toContain(RESYNC);
      expect(html).not.toContain("Owner sync");
      expect(html).not.toMatch(/00[5Q][A-Za-z0-9]{12}/);
      expect(html).not.toContain(LEAD);
    }
  });

  it("does not hold up the rest of the page", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "updated" });
    await signIn(admin.id);
    // A synchronous render gets the card without waiting for the owner sync lines.
    const html = renderToStaticMarkup(await BookingDetailPage({ params: Promise.resolve({ id: s.bookingId }) }));
    expect(html).toContain("Salesforce lead");
  });
});

describe("resyncSalesforceOwnerAction", () => {
  it("queues a re-sync for an admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "updated" });
    await signIn(admin.id);
    expect(await resyncSalesforceOwnerAction(s.bookingId, IDLE, form({}))).toMatchObject({
      status: "success",
      message: "Re-sync queued. The Salesforce Lead owner is updated within a few minutes.",
    });
    const [audit] = await sql<{ ip_hash: string | null; after: Record<string, unknown> }[]>`
      select ip_hash, after from app.audit_log where action = 'booking.salesforce_owner_resync'
    `;
    expect(audit.after).toMatchObject({ override: false });
    expect(audit.ip_hash).toBeTruthy();
  });

  it("needs a reason with the override", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const s = await synced({ status: "skipped", reason: "owner_changed_elsewhere", ownerId: OLD_OWNER_SF });
    await signIn(admin.id);
    expect(await resyncSalesforceOwnerAction(s.bookingId, IDLE, form({ override: "on", reason: "x" }))).toMatchObject({
      status: "error",
      fieldErrors: { reason: "Give a reason of 3 to 500 characters." },
    });
    expect(await resyncSalesforceOwnerAction(s.bookingId, IDLE, form({ override: "on", reason: "Manager moved the Lead by mistake" }))).toMatchObject({
      status: "success",
      message: "Re-sync queued with the override. The Salesforce Lead owner is updated within a few minutes.",
    });
  });

  it("is refused for anyone but an admin", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const s = await synced({ status: "updated" });
    for (const viewer of [manager, s.b]) {
      await signIn(viewer.id);
      expect(await resyncSalesforceOwnerAction(s.bookingId, IDLE, form({}))).toMatchObject({
        status: "error",
        message: "Only admins can re-sync the Salesforce owner.",
      });
    }
    expect(await sql`select 1 from app.jobs where kind = 'sf_lead_owner_sync' and payload ->> 'trigger' = 'resync'`).toHaveLength(0);
  });
});
