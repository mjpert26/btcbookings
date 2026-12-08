import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * The "Change host" header action of the booking page (spec 2.7): who sees it, when, and that it
 * is disabled while an admin is signed in as someone. The slot loads its data asynchronously, so
 * the page is rendered with react-dom/static (as Next.js renders server components).
 */

const current = vi.hoisted(() => ({ user: null as SessionUser | null }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  requireUser: async () => current.user,
}));

const { prerender } = await import("react-dom/static");
const { default: BookingDetailPage } = await import("@/app/(app)/bookings/[id]/page");
const { ChangeHostButton } = await import("@/app/(app)/bookings/[id]/ChangeHostSlot");
const { loadActiveUser } = await import("@/server/auth/session");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  current.user = null;
});

const SF_LEAD = "00Q5e00000AbCdEFGH";
const SF_USER = "005000000000009AAA";

async function as(id: string, impersonatorId?: string): Promise<SessionUser> {
  const u = (await loadActiveUser(sql, id))!;
  current.user = impersonatorId ? { ...u, impersonator: { id: impersonatorId, name: "Ada Admin", expiresAt: new Date(Date.now() + 3_600_000) } } : u;
  return current.user;
}

async function html(bookingId: string): Promise<string> {
  const { prelude } = await prerender(await BookingDetailPage({ params: Promise.resolve({ id: bookingId }) }));
  return new Response(prelude).text();
}

const trigger = /<button[^>]*aria-haspopup="dialog"[^>]*>Change host<\/button>/;

async function world() {
  const admin = await makeUser(sql, { name: "Ada Admin", role: "admin" });
  const manager = await makeUser(sql, { name: "Mara Manager", role: "manager" });
  const teamAdmin = await makeUser(sql, { name: "Tia TeamAdmin" });
  const ann = await makeUser(sql, { name: "Ann Host" });
  const bob = await makeUser(sql, { name: "Bob Member" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { name: "Funding consultation", mode: "round_robin" });
  for (const u of [teamAdmin, ann, bob]) {
    await sql`
      insert into app.team_members (team_id, user_id, email, status, source, weight, priority_tier, sf_user_id)
      values (${teamId}, ${u.id}, ${u.email}, 'active', 'manual', 7, 3, ${SF_USER})
    `;
  }
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const start = new Date(Date.now() + 3 * 86_400_000);
  const bookingId = await makeBooking(sql, { eventTypeId, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: ann.id }] });
  await sql`update app.bookings set sf_lead_id = ${SF_LEAD} where id = ${bookingId}`;
  return { admin, manager, teamAdmin, ann, bob, bookingId, start };
}

describe("Change host button", () => {
  it("is shown to an admin and to a team admin of the page's team", async () => {
    const w = await world();
    await as(w.admin.id);
    expect(await html(w.bookingId)).toMatch(trigger);
    await as(w.teamAdmin.id);
    expect(await html(w.bookingId)).toMatch(trigger);
  });

  it("is not shown to the booking's host or a manager", async () => {
    const w = await world();
    for (const who of [w.ann, w.manager]) {
      await as(who.id);
      const page = await html(w.bookingId);
      expect(page).toContain("Hosts and Outlook");
      expect(page).not.toContain("Change host");
    }
  });

  it("is not shown on a booking that is cancelled, has started or was imported", async () => {
    const w = await world();
    await as(w.admin.id);
    await sql`update app.bookings set start_at = now() - interval '5 minutes', end_at = now() + interval '25 minutes' where id = ${w.bookingId}`;
    expect(await html(w.bookingId)).not.toContain("Change host");
    await sql`update app.bookings set start_at = ${w.start}, end_at = ${new Date(w.start.getTime() + 1800_000)}, status = 'cancelled' where id = ${w.bookingId}`;
    expect(await html(w.bookingId)).not.toContain("Change host");
    await sql`update app.bookings set status = 'confirmed', import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await html(w.bookingId)).not.toContain("Change host");
  });

  it("is disabled with the hint while an admin is signed in as a team admin", async () => {
    const w = await world();
    await as(w.teamAdmin.id, w.admin.id);
    const page = await html(w.bookingId);
    expect(page).toMatch(/<button[^>]*disabled=""[^>]*>Change host<\/button>/);
    expect(page).toContain(IMPERSONATION_BLOCKED);
    expect(page).not.toMatch(trigger);
  });

  it("hands the dialog names and ids only: no emails, Salesforce Ids, weights or tiers", async () => {
    const w = await world();
    const user = await as(w.teamAdmin.id);
    const booking = {
      id: w.bookingId,
      eventTypeId: "",
      status: "confirmed" as const,
      startAt: w.start,
      endAt: new Date(w.start.getTime() + 1800_000),
      inviteeName: "Pat Smith",
      importSource: null,
      sfLeadId: SF_LEAD,
      sfLeadStatus: "updated",
    };
    const el = (await ChangeHostButton({ booking, user })) as { props: Record<string, unknown> } | null;
    expect(el).not.toBeNull();
    const json = JSON.stringify(el!.props);
    expect(json).toContain("Bob Member");
    for (const secret of ["@", SF_LEAD, SF_USER, "weight", "tier", "Pat Smith"]) expect(json).not.toContain(secret);
    expect(await html(w.bookingId)).not.toContain(SF_LEAD);
  });
});
