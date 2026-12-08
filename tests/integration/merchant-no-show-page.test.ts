import type { ReactNode } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { ActionState } from "@/lib/form-state";
import type { SessionUser } from "@/server/auth/session";
import type { SlotBooking } from "@/app/(app)/bookings/[id]/slot-types";
import { formatDateTime } from "@/lib/format";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * The booking page's merchant no-show panel and its actions (spec 6.6, A12, A23): "Mark merchant
 * no-show" after the start for active hosts (until 7 days after the end) and admins, the notice
 * with "Undo" once marked, and both disabled while an admin is signed in as someone. The real
 * session, action and database code runs; only the request is stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.8" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string) => void jar.values.set(name, value),
    delete: (arg: string | { name: string }) => void jar.values.delete(typeof arg === "string" ? arg : arg.name),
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

const { renderToStaticMarkup } = await import("react-dom/server");
const { prerender } = await import("react-dom/static");
const { MerchantNoShowPanel } = await import("@/app/(app)/bookings/[id]/MerchantNoShowPanel");
const { markMerchantNoShowAction, undoMerchantNoShowAction } = await import("@/app/(app)/bookings/[id]/merchant-no-show-actions");
const { default: BookingDetailPage } = await import("@/app/(app)/bookings/[id]/page");
const { getSessionUser, loadActiveUser } = await import("@/server/auth/session");
const { startImpersonation } = await import("@/server/auth/impersonation");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

const IDLE: ActionState = { status: "idle" };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(Date.now() + ms);

async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.clear();
  jar.values.set("btc_session", token);
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function session(id: string): Promise<SessionUser> {
  return (await loadActiveUser(sql, id))!;
}

async function world(opts: { startMs?: number; endMs?: number } = {}) {
  const admin = await session((await makeUser(sql, { role: "admin", name: "Ada Admin" })).id);
  const manager = await session((await makeUser(sql, { role: "manager" })).id);
  const host = await session((await makeUser(sql, { name: "Hal Host" })).id);
  const teamAdmin = await session((await makeUser(sql)).id);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  await sql`insert into app.team_members (team_id, user_id, email, status, source) values (${teamId}, ${host.id}, ${host.email}, 'active', 'manual')`;
  const start = at(opts.startMs ?? -HOUR);
  const end = at(opts.endMs ?? -HOUR / 2);
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start, end });
  const booking: SlotBooking = {
    id: bookingId,
    eventTypeId,
    status: "confirmed",
    startAt: start,
    endAt: end,
    inviteeName: "Jane Invitee",
    importSource: null,
    sfLeadId: null,
    sfLeadStatus: null,
  };
  return { admin, manager, host, teamAdmin, booking };
}

async function panel(booking: SlotBooking, user: SessionUser): Promise<string> {
  return renderToStaticMarkup((await MerchantNoShowPanel({ booking, user })) as ReactNode);
}

const MARK_BUTTON = /<button[^>]*>Mark merchant no-show<\/button>/;
const UNDO_BUTTON = /<button[^>]*>Undo<\/button>/;

async function markAs(userId: string, bookingId: string, note: string | null = null) {
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId })}, true)`;
    await tx`select * from app.mark_merchant_no_show(${bookingId}, ${note}, 'web')`;
  });
}

describe("merchant no-show panel", () => {
  it("offers Mark merchant no-show to the host only once the meeting has started", async () => {
    const before = await world({ startMs: HOUR, endMs: 1.5 * HOUR });
    expect(await panel(before.booking, before.host)).toBe("");
    await truncateAll(sql);
    const w = await world();
    const html = await panel(w.booking, w.host);
    expect(html).toMatch(MARK_BUTTON);
    expect(html).not.toContain(`disabled=""`);
  });

  it("keeps it for the host until 7 days after the end, and for admins after that", async () => {
    const recent = await world({ startMs: -6.9 * DAY - HOUR, endMs: -6.9 * DAY });
    expect(await panel(recent.booking, recent.host)).toMatch(MARK_BUTTON);
    await truncateAll(sql);
    const old = await world({ startMs: -8 * DAY - HOUR, endMs: -8 * DAY });
    expect(await panel(old.booking, old.host)).toBe("");
    expect(await panel(old.booking, old.admin)).toMatch(MARK_BUTTON);
  });

  it("shows nothing to team admins and managers, and nothing for imported bookings", async () => {
    const w = await world();
    expect(await panel(w.booking, w.teamAdmin)).toBe("");
    expect(await panel(w.booking, w.manager)).toBe("");
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.booking.id}`;
    expect(await panel({ ...w.booking, importSource: "calendly" }, w.admin)).toBe("");
  });

  it("disables the controls while an admin is signed in as the host", async () => {
    const w = await world();
    const asHost: SessionUser = { ...w.host, impersonator: { id: w.admin.id, name: w.admin.name, expiresAt: at(HOUR) } };
    const html = await panel(w.booking, asHost);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Mark merchant no-show<\/button>/);
    expect(html).toContain(IMPERSONATION_BLOCKED);
    await markAs(w.host.id, w.booking.id);
    const marked = await panel(w.booking, asHost);
    expect(marked).toMatch(/<button[^>]*disabled=""[^>]*>Undo<\/button>/);
  });

  it("shows the mark with who and when, the note, and Undo to those who may undo it", async () => {
    const w = await world();
    await markAs(w.admin.id, w.booking.id, "Called twice, no answer");
    const [{ created_at }] = await sql<{ created_at: Date }[]>`select created_at from app.booking_no_shows where booking_id = ${w.booking.id}`;
    const html = await panel(w.booking, w.host);
    expect(html).toContain(`Merchant no-show, marked by Ada Admin on ${formatDateTime(created_at, w.host.timezone)}`);
    expect(html).toContain("Called twice, no answer");
    expect(html).toMatch(UNDO_BUTTON);
    expect(html).not.toMatch(MARK_BUTTON);
    for (const viewer of [w.teamAdmin, w.manager]) {
      const seen = await panel(w.booking, viewer);
      expect(seen).toContain("Merchant no-show, marked by Ada Admin");
      expect(seen).not.toMatch(UNDO_BUTTON);
    }
  });

  it("renders on the booking page", async () => {
    const w = await world();
    await signIn(w.host.id);
    const { prelude } = await prerender((await BookingDetailPage({ params: Promise.resolve({ id: w.booking.id }) })) as never);
    const html = await new Response(prelude).text();
    expect(html).toMatch(MARK_BUTTON);
  });
});

describe("merchant no-show actions", () => {
  it("mark, replay and undo, with the request's ip hash on the audit entries", async () => {
    const w = await world();
    await signIn(w.host.id);
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id, note: "No answer" }))).toMatchObject({ status: "success", message: "Merchant marked as a no-show." });
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({ status: "success", message: "The merchant was already marked as a no-show." });
    expect(await undoMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id, reason: "Joined late" }))).toMatchObject({ status: "success", message: "Merchant no-show undone." });
    const entries = await sql<{ action: string; via: string; ip_hash: string | null }[]>`select action, via, ip_hash from app.audit_log where entity_id = ${w.booking.id} order by created_at`;
    expect(entries.map((e) => [e.action, e.via, Boolean(e.ip_hash)])).toEqual([
      ["booking.merchant_no_show", "web", true],
      ["booking.merchant_no_show_undo", "web", true],
    ]);
    expect(await undoMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({ status: "error", message: "No merchant no-show is marked on this booking." });
  });

  it("refuses while an admin is signed in as the host", async () => {
    const w = await world();
    await signIn(w.admin.id);
    expect((await startImpersonation((await getSessionUser())!, w.host.id)).ok).toBe(true);
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({ status: "error", message: IMPERSONATION_BLOCKED });
    expect(await undoMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({ status: "error", message: IMPERSONATION_BLOCKED });
    expect(await sql`select id from app.booking_no_shows`).toEqual([]);
  });

  it("explains refusals and checks the input", async () => {
    const w = await world({ startMs: HOUR, endMs: 1.5 * HOUR });
    await signIn(w.host.id);
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({ status: "error", message: "This meeting has not started yet." });
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id, note: "x".repeat(501) }))).toMatchObject({
      status: "error",
      fieldErrors: { note: "Keep the note under 500 characters." },
    });
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: "nope" }))).toMatchObject({ status: "error" });
    await sql`update app.bookings set start_at = now() - interval '1 hour', end_at = now() - interval '30 minutes' where id = ${w.booking.id}`;
    await sql`update app.booking_hosts set blocked_range = tstzrange(now() - interval '1 hour', now() - interval '30 minutes') where booking_id = ${w.booking.id}`;
    await signIn(w.teamAdmin.id);
    expect(await markMerchantNoShowAction(IDLE, form({ bookingId: w.booking.id }))).toMatchObject({
      status: "error",
      message: "Only the meeting's hosts, until 7 days after it ends, and admins can mark or undo a merchant no-show.",
    });
  });
});
