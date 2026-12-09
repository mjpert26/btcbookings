import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { loadActiveUser } from "@/server/auth/session";

/**
 * The Lead link lines of the admin-only Salesforce card on the booking page (spec 4.3, section
 * 1): the requested Lead Id, how the Lead was matched, and why a Lead Id match was skipped or
 * not honoured, in plain words. Nobody but an admin sees any of it.
 */

const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) => (req.token ? { name, value: req.token } : undefined),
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
}));

const { prerenderToNodeStream } = await import("react-dom/static");
const { default: BookingDetailPage } = await import("@/app/(app)/bookings/[id]/page");
const { LeadLinkLines } = await import("@/app/(app)/bookings/[id]/LeadLinkLines");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
});

const LEAD18 = "00Q5e00000AbCdEEAV";
const OTHER = "00QHp00000AbCdEIAA";

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}-${Math.random()}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

/** Renders to HTML after every Suspense boundary has resolved, as the streamed page ends up. */
async function render(node: ReactNode): Promise<string> {
  const { prelude } = await prerenderToNodeStream(node);
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
}

async function page(bookingId: string): Promise<string> {
  return render(await BookingDetailPage({ params: Promise.resolve({ id: bookingId }) }));
}

async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const host = await makeUser(sql, { name: "Hannah Host" });
  const et = await makeIndividualEventType(sql, host.id);
  const start = new Date(Date.now() + 3 * 86_400_000);
  const id = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start, end: new Date(start.getTime() + 1_800_000) });
  return { admin, host, et, id };
}

async function leadJob(bookingId: string, status: "succeeded" | "dead", result: Record<string, unknown>) {
  await sql`
    insert into app.jobs (kind, payload, status, attempts, max_attempts, result, booking_id)
    values ('sf_lead_create', ${sql.json({ bookingId })}, ${status}, 1, 8, ${sql.json(result as never)}, ${bookingId})`;
}

describe("Salesforce card: Lead link lines for admins", () => {
  it("shows the requested Lead and the reason of a skipped match", async () => {
    const { admin, id } = await world();
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18}, sf_lead_status = 'skipped' where id = ${id}`;
    await leadJob(id, "succeeded", { status: "skipped", reason: "lead_contact_mismatch", leadLink: "lead_contact_mismatch", leadIdSent: true });
    await signIn(admin.id);
    const html = await page(id);
    expect(html).toContain(`Requested Lead ${LEAD18}`);
    expect(html).toContain("The Lead Id does not match the invitee");
    expect(html).not.toContain("Matched by");
  });

  it("shows how a linked Lead was matched", async () => {
    const { admin, id } = await world();
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18}, sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${id}`;
    await leadJob(id, "succeeded", { status: "updated", leadId: LEAD18, matchedBy: "lead_id", leadIdSent: true });
    await signIn(admin.id);
    const html = await page(id);
    expect(html).toContain(`Requested Lead ${LEAD18}`);
    expect(html).toContain("Matched by the requested Lead Id");
  });

  it("says when Lead Create did not use the Id, from the newest lead job", async () => {
    const { admin, id } = await world();
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18}, sf_lead_status = 'failed' where id = ${id}`;
    await leadJob(id, "dead", { status: "updated", leadId: OTHER, leadLink: "lead_id_not_honoured", leadIdSent: true });
    await signIn(admin.id);
    expect(await page(id)).toContain("Lead Create did not use the Lead Id; nothing was linked");
  });

  it("shows a match by email or a new Lead without a requested Id, and nothing otherwise", async () => {
    const { admin, host, et, id } = await world();
    await sql`update app.bookings set sf_lead_id = ${OTHER}, sf_lead_status = 'updated', sf_lead_matched_by = 'email' where id = ${id}`;
    await signIn(admin.id);
    const html = await page(id);
    expect(html).toContain("Matched by the invitee&#x27;s email");
    expect(html).not.toContain("Requested Lead");

    const start = new Date(Date.now() + 4 * 86_400_000);
    const created = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start, end: new Date(start.getTime() + 1_800_000) });
    await sql`update app.bookings set sf_lead_id = ${LEAD18}, sf_lead_status = 'created', sf_lead_matched_by = 'created' where id = ${created}`;
    expect(await page(created)).toContain("A new Lead was created");

    const plainStart = new Date(Date.now() + 5 * 86_400_000);
    const plain = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: plainStart, end: new Date(plainStart.getTime() + 1_800_000) });
    const admins = (await loadActiveUser(sql, admin.id))!;
    expect(await render(LeadLinkLines({ booking: slot(plain), user: admins }))).not.toMatch(/<p/);
  });
});

function slot(id: string) {
  const now = new Date();
  return {
    id,
    eventTypeId: "00000000-0000-4000-8000-000000000000",
    status: "confirmed" as const,
    startAt: now,
    endAt: now,
    inviteeName: "Jane Invitee",
    importSource: null,
    sfLeadId: null,
    sfLeadStatus: null,
  };
}

describe("Salesforce card: nobody else sees the Lead link", () => {
  it("is hidden from the host, a manager, a team admin and an admin signed in as an agent", async () => {
    const { admin, host, id } = await world();
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18}, sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${id}`;
    await leadJob(id, "succeeded", { status: "updated", leadId: LEAD18, matchedBy: "lead_id", leadLink: null, leadIdSent: true });

    // The host's booking page carries no Salesforce Id at all.
    await signIn(host.id);
    const own = await page(id);
    expect(own).not.toContain(LEAD18);
    expect(own).not.toContain("Matched by");

    const manager = await makeUser(sql, { role: "manager", name: "Mona Manager" });
    const teamAdmin = await makeUser(sql, { name: "Tim Teamadmin" });
    const { teamId } = await makeTeamEventType(sql);
    await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
    const hostUser = (await loadActiveUser(sql, host.id))!;
    const asAgent = { ...hostUser, impersonator: { id: admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + 3_600_000) } };
    for (const user of [hostUser, (await loadActiveUser(sql, manager.id))!, (await loadActiveUser(sql, teamAdmin.id))!, asAgent]) {
      expect(LeadLinkLines({ booking: slot(id), user }), user.name).toBeNull();
    }

    // An admin (also one signed in as another admin) sees the lines.
    const adminUser = (await loadActiveUser(sql, admin.id))!;
    const lines = await render(LeadLinkLines({ booking: slot(id), user: adminUser }));
    expect(lines).toContain(`Requested Lead ${LEAD18}`);
  });
});
