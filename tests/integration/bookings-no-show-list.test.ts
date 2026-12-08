import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The bookings list (/bookings) and no-shows (spec 6.6): the Host column, the noShow filter, the
 * No-show badge and the primary host and team filters. The page runs its real session and RLS
 * code against the test database; only the request is stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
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
const { default: BookingsPage } = await import("@/app/(app)/bookings/page");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
});

async function signIn(userId: string): Promise<void> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set("btc_session", token);
}

async function bookingsAs(userId: string, params: Record<string, string> = {}): Promise<string> {
  jar.values.clear();
  await signIn(userId);
  return renderToStaticMarkup(await BookingsPage({ searchParams: Promise.resolve(params) }));
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The text of each cell of the list row that shows this invitee. */
function rowCells(html: string, invitee: string): string[] {
  const row = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => m[1]).find((r) => r.includes(invitee));
  if (!row) throw new Error(`no row for ${invitee}`);
  return [...row.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((m) => text(m[1]));
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("Host column", () => {
  it("shows only the current host after a swap, and every current host of a collective booking", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const ana = await makeHost(sql, { name: "Ana Lopez" });
    const bob = await makeHost(sql, { name: "Bob Smith" });
    const team = await makeTeam(sql, [ana.id, bob.id], { name: "Funding Advisors" });
    const page = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation" });
    const start = new Date(Date.now() + 2 * DAY);
    const end = new Date(start.getTime() + HOUR / 2);

    const swapped = await makeBooking(sql, { eventTypeId: page.id, hosts: [{ userId: ana.id }], start, end, inviteeName: "Sam Swapped" });
    await sql`update app.booking_hosts set reassigned_at = now(), active = false where booking_id = ${swapped}`;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assignment)
      values (${swapped}, ${bob.id}, 'primary', tstzrange(${start}, ${end}), true, 'swap')
    `;
    const later = new Date(start.getTime() + 2 * HOUR);
    await makeBooking(sql, {
      eventTypeId: page.id,
      hosts: [{ userId: ana.id }, { userId: bob.id, role: "collective" }],
      start: later,
      end: new Date(later.getTime() + HOUR / 2),
      inviteeName: "Cole Collective",
    });

    const html = await bookingsAs(admin.id);
    expect(rowCells(html, "Sam Swapped")[3]).toBe("Bob Smith");
    expect(rowCells(html, "Cole Collective")[3]).toBe("Ana Lopez, Bob Smith");
  });
});
