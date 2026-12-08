import type { ReactElement } from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import type { ActionState } from "@/lib/form-state";
import type { SlotBooking } from "@/app/(app)/bookings/[id]/slot-types";

/**
 * Cancellation after the start on the booking page (spec 1 and 6.8): the Cancel action refuses
 * hosts after the start and needs a reason from admins; the header slot offers Cancel after the
 * start to admins only, with a required reason. The real session and action code runs; only the
 * request (cookies and headers) is stood in.
 */

const jar = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest", "x-forwarded-for": "203.0.113.7" }),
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
}));

const { cancelBookingAction } = await import("@/app/(app)/bookings/_actions");
const { CancelBookingSlot } = await import("@/app/(app)/bookings/[id]/CancelBookingSlot");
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
const at = (h: number) => new Date(Date.now() + h * HOUR);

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

async function world(startH: number) {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const host = await makeUser(sql, { name: "Hal Host" });
  const et = await makeIndividualEventType(sql, host.id);
  const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: at(startH), end: at(startH + 0.5) });
  return { admin, host, et, bookingId };
}

const status = async (bookingId: string) => (await sql<{ status: string }[]>`select status::text as status from app.bookings where id = ${bookingId}`)[0].status;

describe("Cancel booking action after the start", () => {
  it("tells a host to ask an admin", async () => {
    const w = await world(-1);
    await signIn(w.host.id);
    expect(await cancelBookingAction(IDLE, form({ bookingId: w.bookingId, reason: "Merchant asked" }))).toMatchObject({
      status: "error",
      message: "This meeting has started. Ask an admin to cancel it.",
    });
    expect(await status(w.bookingId)).toBe("confirmed");
  });

  it("asks an admin for a reason of at least 3 characters, then cancels", async () => {
    const w = await world(-1);
    await signIn(w.admin.id);
    expect(await cancelBookingAction(IDLE, form({ bookingId: w.bookingId, reason: "ok" }))).toMatchObject({
      status: "error",
      message: "This meeting has started. Cancelling it needs a reason of at least 3 characters.",
      fieldErrors: { reason: "Enter a reason of at least 3 characters." },
    });
    expect(await status(w.bookingId)).toBe("confirmed");
    expect(await cancelBookingAction(IDLE, form({ bookingId: w.bookingId, reason: "Merchant called to cancel" }))).toMatchObject({ status: "success" });
    expect(await status(w.bookingId)).toBe("cancelled");
    const [entry] = await sql<{ after: Record<string, unknown>; ip_hash: string | null }[]>`select after, ip_hash from app.audit_log where action = 'booking.cancel'`;
    expect(entry.after).toMatchObject({ afterStart: true, reason: "Merchant called to cancel" });
    expect(entry.ip_hash).toBeTruthy();
  });

  it("gives an admin signed in as the host the host's answer", async () => {
    const w = await world(-1);
    await signIn(w.admin.id);
    expect((await startImpersonation((await getSessionUser())!, w.host.id)).ok).toBe(true);
    expect(await cancelBookingAction(IDLE, form({ bookingId: w.bookingId, reason: "Merchant asked" }))).toMatchObject({
      status: "error",
      message: "This meeting has started. Ask an admin to cancel it.",
    });
    expect(await status(w.bookingId)).toBe("confirmed");
  });

  it("still lets a host cancel before the start without a reason", async () => {
    const w = await world(24);
    await signIn(w.host.id);
    expect(await cancelBookingAction(IDLE, form({ bookingId: w.bookingId }))).toMatchObject({ status: "success" });
    expect(await status(w.bookingId)).toBe("cancelled");
  });
});

describe("Cancel booking slot", () => {
  const booking = (startH: number, over: Partial<SlotBooking> = {}): SlotBooking => ({
    id: "00000000-0000-4000-8000-000000000001",
    eventTypeId: "00000000-0000-4000-8000-000000000002",
    status: "confirmed",
    startAt: at(startH),
    endAt: at(startH + 0.5),
    inviteeName: "Pat Merchant",
    importSource: null,
    sfLeadId: null,
    sfLeadStatus: null,
    ...over,
  });

  async function users() {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    return { admin: (await loadActiveUser(sql, admin.id))!, host: (await loadActiveUser(sql, host.id))! };
  }

  it("offers Cancel to everyone before the start, without a required reason", async () => {
    const { admin, host } = await users();
    for (const user of [admin, host]) {
      const el = CancelBookingSlot({ booking: booking(2), user }) as ReactElement<{ afterStart: boolean }>;
      expect(el?.props).toMatchObject({ bookingId: booking(2).id, inviteeName: "Pat Merchant", afterStart: false });
    }
  });

  it("offers Cancel after the start to admins only, with a required reason", async () => {
    const { admin, host } = await users();
    expect(CancelBookingSlot({ booking: booking(-0.25), user: host })).toBeNull();
    const el = CancelBookingSlot({ booking: booking(-0.25), user: admin }) as ReactElement<{ afterStart: boolean }>;
    expect(el.props).toMatchObject({ afterStart: true });
    // An admin signed in as the host has the host's rights.
    expect(CancelBookingSlot({ booking: booking(-0.25), user: { ...host, impersonator: { id: admin.id, name: admin.name, expiresAt: at(1) } } })).toBeNull();
  });

  it("offers nothing after the end, for imported bookings or bookings that are not live", async () => {
    const { admin } = await users();
    expect(CancelBookingSlot({ booking: booking(-2), user: admin })).toBeNull();
    expect(CancelBookingSlot({ booking: booking(2, { importSource: "calendly" }), user: admin })).toBeNull();
    expect(CancelBookingSlot({ booking: booking(2, { status: "cancelled" }), user: admin })).toBeNull();
    expect(CancelBookingSlot({ booking: booking(2, { status: "rescheduled" }), user: admin })).toBeNull();
    expect(CancelBookingSlot({ booking: booking(2, { status: "flagged" }), user: admin })).not.toBeNull();
  });
});
