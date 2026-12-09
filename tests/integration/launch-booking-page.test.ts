import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/**
 * Booking page, host swaps (spec 2.5): a dead removal of the old organizer event (payload role
 * 'primary') still applies to a former primary host who is back on the live booking as a
 * collective co-host, so the page shows it with the admin retry. app.booking_outlook_delete_failures()
 * decides which removals still apply; the page does not filter them again.
 */

// The real session code runs against the test database; only the request is stood in.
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

const { prerender } = await import("react-dom/static");
const { default: BookingDetailPage } = await import("@/app/(app)/bookings/[id]/page");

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

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

async function page(bookingId: string): Promise<string> {
  const { prelude } = await prerender(await BookingDetailPage({ params: Promise.resolve({ id: bookingId }) }));
  return (await new Response(prelude).text()).replaceAll("<!-- -->", "");
}

async function deadDelete(bookingId: string, payload: Record<string, unknown>, lastError: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, status, attempts, max_attempts, last_error, booking_id)
    values ('graph_event_delete', ${sql.json({ bookingId, graphEventId: "AAMk-old", ...payload } as never)}, 'dead', 14, 14, ${lastError}, ${bookingId})
    returning id
  `;
  return row.id;
}

/** A live booking of a collective team page with an active primary host and an active co-host. */
async function liveBooking(primary: { id: string; email: string }, coHost: { id: string; email: string }): Promise<string> {
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "collective" });
  for (const u of [primary, coHost]) {
    await sql`insert into app.team_members (team_id, user_id, email, status, source) values (${teamId}, ${u.id}, ${u.email}, 'active', 'manual')`;
  }
  const start = new Date(Date.now() + 3 * 86_400_000);
  return makeBooking(sql, {
    eventTypeId,
    start,
    end: new Date(start.getTime() + 1800_000),
    hosts: [
      { userId: primary.id, graphEventId: "AAMk-current" },
      { userId: coHost.id, role: "collective", graphEventId: "AAMk-cohost" },
    ],
  });
}

describe("booking page: Outlook removals after a host swap", () => {
  it("shows a dead removal of the old organizer event to a former primary who is now a collective co-host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const primary = await makeUser(sql, { name: "Primary Host" });
    const former = await makeUser(sql, { name: "Former Primary" });
    const id = await liveBooking(primary, former);
    const del = await deadDelete(id, { userId: former.id, role: "primary" }, "Graph 503 on delete");

    await signIn(admin.id);
    const html = await page(id);
    expect(html).toContain("Outlook could not remove the event");
    expect(html).toContain("Graph 503 on delete");
    expect(html.match(/Retry Outlook change/g)).toHaveLength(1);
    expect(html).toContain(`value="${del}"`);

    // The co-host sees which event is left over and that an admin can retry.
    await signIn(former.id);
    const own = await page(id);
    expect(own).toContain("Outlook could not remove the event");
    expect(own).toContain("The old event for this meeting is still on this calendar. An admin can retry it from this page or the Admin overview.");
    expect(own).not.toContain("Retry Outlook change");
  });

  it("leaves out removals that no longer apply to an active host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const primary = await makeUser(sql, { name: "Primary Host" });
    const coHost = await makeUser(sql, { name: "Co Host" });
    const id = await liveBooking(primary, coHost);
    // The primary host is an active primary again; the co-host's removal names no role.
    await deadDelete(id, { userId: primary.id, role: "primary" }, "Graph 503 on primary delete");
    await deadDelete(id, { userId: coHost.id }, "Graph 503 on co-host delete");

    await signIn(admin.id);
    const html = await page(id);
    expect(html).not.toContain("Outlook could not remove the event");
    expect(html).not.toContain("Retry Outlook change");
  });
});
