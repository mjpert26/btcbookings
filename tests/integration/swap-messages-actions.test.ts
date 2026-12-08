import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import type { HostCheck, Reassignment } from "@/lib/host-swap";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * Server actions of the Change host dialog (spec 2.1, 2.7, A4, A23). The swap service and its
 * availability check are work package B's, so they are replaced by spies here; the tests check
 * what the actions send them and how their answers and errors reach the dialog.
 */

const current = vi.hoisted(() => ({ user: null as SessionUser | null }));
const revalidated = vi.hoisted(() => [] as string[]);
const swap = vi.hoisted(() => ({ check: vi.fn(), swap: vi.fn() }));

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }) }));
vi.mock("next/cache", () => ({ revalidatePath: (p: string) => revalidated.push(p) }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
}));
vi.mock("@/server/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/session")>()),
  requireUser: async () => current.user,
}));
vi.mock("@/server/booking/swap", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/booking/swap")>()),
  checkHostAvailability: swap.check,
  swapBookingHost: swap.swap,
}));

const { checkChangeHostAction, changeHostAction } = await import("@/app/(app)/bookings/[id]/change-host-actions");
const { SwapError } = await import("@/server/booking/swap");
const { writeAudit } = await import("@/server/audit");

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
  revalidated.length = 0;
  swap.check.mockReset();
  swap.swap.mockReset();
});

function as(u: { id: string; email: string }, role: SessionUser["role"], impersonatorId?: string) {
  current.user = {
    id: u.id,
    email: u.email,
    name: "Signed In",
    slug: "signed-in",
    role,
    timezone: "America/Chicago",
    languages: ["en"],
    photoUrl: null,
    calendarStatus: "healthy",
    impersonator: impersonatorId ? { id: impersonatorId, name: "Ada Admin", expiresAt: new Date(Date.now() + 3_600_000) } : null,
  };
}

async function world(startInMs = 3 * 86_400_000) {
  const admin = await makeUser(sql, { name: "Ada Admin", role: "admin" });
  const teamAdmin = await makeUser(sql, { name: "Tia TeamAdmin" });
  const ann = await makeUser(sql, { name: "Ann Host" });
  const bob = await makeUser(sql, { name: "Bob Member" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { name: "Funding consultation", mode: "round_robin" });
  for (const u of [teamAdmin, ann, bob]) {
    await sql`insert into app.team_members (team_id, user_id, email, status, source) values (${teamId}, ${u.id}, ${u.email}, 'active', 'manual')`;
  }
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const start = new Date(Date.now() + startInMs);
  const bookingId = await makeBooking(sql, { eventTypeId, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: ann.id }] });
  return { admin, teamAdmin, ann, bob, eventTypeId, bookingId, start };
}

const FREE: HostCheck = { free: true, checkedLive: true, canForce: true, hardBlocks: [], conflicts: [] };

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

const reassignment = (over: Partial<Reassignment> = {}): Reassignment => ({
  id: crypto.randomUUID(),
  changed: true,
  replayed: false,
  appliedSwap: null,
  fromUserId: crypto.randomUUID(),
  toUserId: crypto.randomUUID(),
  role: "primary",
  forced: false,
  checkedLive: true,
  overriddenConflicts: [],
  repNoShowCheckExempt: false,
  salesforceOwner: { status: "not_applicable", reason: "disabled" },
  ...over,
});

describe("checkChangeHostAction", () => {
  it("runs the web availability check for the chosen hosts and returns it with the notes", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.check.mockResolvedValue(FREE);
    const out = await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
    expect(swap.check).toHaveBeenCalledWith(
      { user: current.user, surface: "web" },
      { bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id },
    );
    expect(out).toEqual({
      status: "checked",
      free: true,
      canForce: true,
      checkedLive: true,
      hardBlocks: [],
      conflicts: [],
      newHostName: "Bob Member",
      notes: [],
      forcedNote: "If you assign anyway, Bob Member will not be checked for a rep no-show on this meeting.",
    });
  });

  it("words conflicts in the viewer's zone and passes canForce through", async () => {
    const w = await world();
    as(w.teamAdmin, "user");
    swap.check.mockResolvedValue({
      free: false,
      checkedLive: false,
      canForce: false,
      hardBlocks: [],
      conflicts: [{ code: "outlook_busy", start: "2026-12-10T15:00:00Z", end: "2026-12-10T15:30:00Z", showAs: "busy" }, { code: "outlook_not_verified" }, { code: "unavailable" }],
    } satisfies HostCheck);
    const out = await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
    expect(out).toMatchObject({
      status: "checked",
      free: false,
      canForce: false,
      conflicts: [
        "Busy in Outlook: Thu, Dec 10, 9:00 AM – 9:30 AM CST",
        "Could not check Outlook live; the last saved calendar was used",
        "Unavailable (time off or out of office)",
      ],
    });
  });

  it("words hard blocks", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.check.mockResolvedValue({ free: false, checkedLive: true, canForce: false, hardBlocks: ["host_double_booked"], conflicts: [] } satisfies HostCheck);
    const out = await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
    expect(out).toMatchObject({ status: "checked", hardBlocks: ["This person has another BTC Scheduler meeting at this time."] });
  });

  it("adds the late rep no-show note and the short notice warning", async () => {
    const w = await world(10 * 60_000);
    as(w.admin, "admin");
    swap.check.mockResolvedValue(FREE);
    const out = await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
    expect(out).toMatchObject({
      notes: [
        "Bob Member will not be checked for a rep no-show on this meeting, because it starts in less than 2 hours.",
        "The meeting starts in less than 15 minutes. The merchant may not see the new invitation in time.",
      ],
    });
  });

  it("adds the Salesforce owner line only when the swap would sync the owner", async () => {
    const w = await world();
    as(w.teamAdmin, "user");
    swap.check.mockResolvedValue(FREE);
    await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'on')`;
    await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, sync_owner_on_host_change) values (${w.eventTypeId}, true, 'assigned_host', true)`;
    const out = await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
    expect(out).toMatchObject({ notes: ["The Salesforce Lead owner will change to Bob Member."] });
  });

  it("is refused for an agent, a host and while signed in as someone, before any check", async () => {
    const w = await world();
    const req = { bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id };
    as(w.ann, "user");
    expect(await checkChangeHostAction(req)).toEqual({ status: "error", message: "You cannot give this meeting to this person." });
    as(w.teamAdmin, "user", w.admin.id);
    expect(await checkChangeHostAction(req)).toEqual({ status: "error", message: IMPERSONATION_BLOCKED });
    expect(swap.check).not.toHaveBeenCalled();
  });

  it("refuses ids that are not uuids, and words swap errors from the check", async () => {
    const w = await world();
    as(w.admin, "admin");
    expect(await checkChangeHostAction({ bookingId: "x", fromUserId: w.ann.id, toUserId: w.bob.id })).toEqual({
      status: "error",
      message: "Choose the host to replace and the new host.",
    });
    swap.check.mockRejectedValue(new SwapError("host_changed", "changed"));
    expect(await checkChangeHostAction({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id })).toEqual({
      status: "error",
      message: "The host changed since this dialog opened. Reload the page and try again.",
    });
  });
});

describe("changeHostAction", () => {
  // "Change host" posts force=false and "Assign anyway" force=true (the submit button's value).
  const fields = (w: { bookingId: string; ann: { id: string }; bob: { id: string } }, extra: Record<string, string> = {}) =>
    form({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id, force: "false", ...extra });

  it("swaps on the web surface with the host shown when the dialog opened, audited, and revalidates", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.swap.mockImplementation(async () => {
      // Entries the service writes carry the request's ip hash (audited()).
      await writeAudit(sql, { actorUserId: w.admin.id, action: "booking.reassign", entityType: "booking", entityId: w.bookingId });
      return reassignment();
    });
    const out = await changeHostAction({ status: "idle" }, fields(w, { reason: "ignored without force" }));
    expect(out).toMatchObject({ status: "success", message: "Host changed. The invitee and both hosts will be notified." });
    expect(swap.swap).toHaveBeenCalledWith(
      { user: current.user, surface: "web" },
      { bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id, force: false, reason: null },
    );
    const [entry] = await sql<{ ip_hash: string | null }[]>`select ip_hash from app.audit_log where action = 'booking.reassign'`;
    expect(entry.ip_hash).toMatch(/^[0-9a-f]+$/);
    expect(revalidated).toEqual([`/bookings/${w.bookingId}`, "/bookings", "/dashboard"]);
  });

  it("forces with a trimmed reason of 3 to 500 characters", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.swap.mockResolvedValue(reassignment({ forced: true }));
    for (const reason of ["", "ab", "x".repeat(501)]) {
      const out = await changeHostAction({ status: "idle" }, fields(w, { force: "true", reason }));
      expect(out.status).toBe("error");
      expect(out.fieldErrors?.reason).toBe("Give a reason of 3 to 500 characters. Only admins can read it.");
    }
    expect(swap.swap).not.toHaveBeenCalled();
    const out = await changeHostAction({ status: "idle" }, fields(w, { force: "true", reason: "  Merchant asked for Bob  " }));
    expect(out.status).toBe("success");
    expect(swap.swap.mock.calls[0][1]).toEqual({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id, force: true, reason: "Merchant asked for Bob" });
  });

  it("refuses a submission that no submit button sent, before the swap service is called", async () => {
    // Enter in the search box submits the form before "Check availability" offers a button.
    const w = await world();
    as(w.admin, "admin");
    swap.swap.mockResolvedValue(reassignment());
    for (const force of [undefined, "", "on", "yes"]) {
      const fd = form({ bookingId: w.bookingId, fromUserId: w.ann.id, toUserId: w.bob.id });
      if (force !== undefined) fd.append("force", force);
      expect(await changeHostAction({ status: "idle" }, fd)).toMatchObject({ status: "error", message: "Reload the page and try again." });
    }
    expect(swap.swap).not.toHaveBeenCalled();
    expect(revalidated).toEqual([]);
  });

  it("always needs the host to replace", async () => {
    const w = await world();
    as(w.admin, "admin");
    const out = await changeHostAction({ status: "idle" }, form({ bookingId: w.bookingId, toUserId: w.bob.id, force: "false" }));
    expect(out).toMatchObject({ status: "error", fieldErrors: { fromUserId: "Choose the host to replace." } });
    expect(swap.swap).not.toHaveBeenCalled();
  });

  it("is refused while signed in as someone, before the swap service is called", async () => {
    const w = await world();
    as(w.teamAdmin, "user", w.admin.id);
    expect(await changeHostAction({ status: "idle" }, fields(w))).toMatchObject({ status: "error", message: IMPERSONATION_BLOCKED });
    expect(swap.swap).not.toHaveBeenCalled();
    expect(revalidated).toEqual([]);
  });

  it("shows the new conflicts when the host is no longer free", async () => {
    const w = await world();
    as(w.teamAdmin, "user");
    swap.swap.mockRejectedValue(
      new SwapError("host_unavailable", "conflict", { checkedLive: true, canForce: false, conflicts: [{ code: "unavailable" }, { code: "outside_working_hours" }] }),
    );
    expect(await changeHostAction({ status: "idle" }, fields(w))).toMatchObject({
      status: "error",
      message: "The new host is not free at this time. Check availability again. Unavailable (time off or out of office); Outside working hours.",
    });
    expect(revalidated).toEqual([]);
  });

  it("words every other refusal from the service", async () => {
    const w = await world();
    as(w.admin, "admin");
    for (const [code, message] of [
      ["host_changed", "The host changed since this dialog opened. Reload the page and try again."],
      ["host_double_booked", "This person has another BTC Scheduler meeting at this time."],
      ["forbidden", "You cannot give this meeting to this person."],
      ["already_started", "The meeting has already started. Hosts cannot be changed after the start."],
    ] as const) {
      swap.swap.mockRejectedValueOnce(new SwapError(code, code));
      expect(await changeHostAction({ status: "idle" }, fields(w))).toMatchObject({ status: "error", message });
    }
  });

  it("says when another request had already made the same change", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.swap.mockResolvedValue(reassignment({ changed: false, appliedSwap: { id: crypto.randomUUID(), actorUserId: w.teamAdmin.id, at: new Date().toISOString(), forced: false } }));
    expect(await changeHostAction({ status: "idle" }, fields(w))).toMatchObject({
      status: "success",
      message: "This host change had already been made. Nothing else was changed.",
    });
  });

  it("lets unknown errors through", async () => {
    const w = await world();
    as(w.admin, "admin");
    swap.swap.mockRejectedValue(new Error("database down"));
    await expect(changeHostAction({ status: "idle" }, fields(w))).rejects.toThrow("database down");
  });
});
