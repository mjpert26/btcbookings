import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/**
 * The booking page shows each failed Outlook change next to the host whose calendar it left
 * wrong (FB-08): a failed create or update for the primary host, and a failed removal for
 * any host, with the admin retry. The host_outlook_failed email links here.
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

async function deadJob(kind: string, bookingId: string, payload: Record<string, unknown>, lastError: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, status, attempts, max_attempts, last_error, booking_id)
    values (${kind}, ${sql.json(payload as never)}, 'dead', 14, 14, ${lastError}, ${bookingId})
    returning id
  `;
  return row.id;
}

async function booking(primaryId: string, removedId: string, primaryEvent: string | null) {
  const et = await makeIndividualEventType(sql, primaryId);
  const start = new Date(Date.now() + 3 * 86_400_000);
  const id = await makeBooking(sql, {
    eventTypeId: et,
    start,
    end: new Date(start.getTime() + 1800_000),
    hosts: [{ userId: primaryId, graphEventId: primaryEvent }, { userId: removedId, role: "collective", graphEventId: "AAMk-old" }],
  });
  await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${id} and user_id = ${removedId}`;
  return id;
}

describe("booking page: failed Outlook changes", () => {
  it("shows a failed update for the primary host and a failed removal for a removed host, with the admin retry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const primary = await makeUser(sql, { name: "Primary Host" });
    const removed = await makeUser(sql, { name: "Removed Host" });
    const id = await booking(primary.id, removed.id, "AAMk-current");
    const upsert = await deadJob("graph_event_upsert", id, { bookingId: id }, "Graph 500 on update");
    const del = await deadJob("graph_event_delete", id, { bookingId: id, userId: removed.id, graphEventId: "AAMk-old" }, "Graph 503 on delete");

    await signIn(admin.id);
    const html = await page(id);
    expect(html).toContain("Outlook update failed");
    expect(html).toContain("Graph 500 on update");
    expect(html).toContain("Outlook could not remove the event");
    expect(html).toContain("Graph 503 on delete");
    expect(html.match(/Retry Outlook change/g)).toHaveLength(2);
    expect(html).toContain(`value="${upsert}"`);
    expect(html).toContain(`value="${del}"`);
  });

  it("shows a failed create to the primary host, who is told an admin can retry it", async () => {
    const primary = await makeUser(sql, { name: "Primary Host" });
    const removed = await makeUser(sql, { name: "Removed Host" });
    const id = await booking(primary.id, removed.id, null);
    await deadJob("graph_event_upsert", id, { bookingId: id }, "Outlook connection unavailable");

    await signIn(primary.id);
    const html = await page(id);
    expect(html).toContain("Outlook event failed");
    expect(html).toContain("The meeting is not on this calendar. An admin can retry it from this page or the Admin overview.");
    expect(html).not.toContain("Retry Outlook change");
    expect(html).not.toContain("Outlook could not remove the event");
  });
});
