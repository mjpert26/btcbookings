import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { LEAD, repWorld, TASK_SF, type RepWorld } from "./rep-no-show-fixtures";

/**
 * The booking page with the rep no-show slots (spec 6.6), rendered as each role sees it: the
 * notice and its Shadow record label, the dispute line, Clear and Keep for admins, and the
 * admin-only check lines in the Salesforce card. The slots are async server components, so the
 * page is rendered with react-dom/static.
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

async function pageAs(userId: string, bookingId: string): Promise<string> {
  const token = `test-session-${userId}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day') on conflict do nothing`;
  req.token = token;
  const { prelude } = await prerender(await BookingDetailPage({ params: Promise.resolve({ id: bookingId }) }));
  return (await new Response(prelude).text()).replaceAll("<!-- -->", "");
}

async function recorded(w: RepWorld, mode: "record" | "notify", disputed = false): Promise<void> {
  const [c] = await sql<{ id: string }[]>`
    insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, evidence)
    values (${w.bookingId}, 1, ${w.due}, ${w.due}, ${w.rep.id}, ${mode}, 'rep_no_show',
            ${sql.json({ status: "Working - Contacted", statusDetail: "Meeting Booked", ownerAtStartMatches: true, changes: [] })})
    returning id
  `;
  const [n] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, check_id, disputed_at, disputed_by, sf_task_id)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode}, ${c.id}, ${disputed ? new Date() : null}, ${disputed ? w.rep.id : null},
            ${mode === "notify" ? TASK_SF : null})
    returning id
  `;
  if (mode === "notify") {
    await sql`
      insert into app.jobs (kind, payload, idempotency_key, booking_id, status, result)
      values ('sf_rep_no_show_task', ${sql.json({ bookingId: w.bookingId, noShowId: n.id, action: "create" })}, ${`k-${n.id}`}, ${w.bookingId}, 'succeeded',
              ${sql.json({ action: "create", noShowId: n.id, status: "created", reason: null, taskId: TASK_SF, replayed: false })})
    `;
  }
}

describe("booking page rep no-show slots", () => {
  it("shows a shadow record with Clear and Keep and the check lines to admins", async () => {
    const w = await repWorld(sql);
    await recorded(w, "record", true);
    const html = await pageAs(w.admin.id, w.bookingId);
    expect(html).toContain("Rep no-show recorded for Rob Rep");
    expect(html).toContain("Shadow record");
    expect(html).toContain("Disputed: the host marked the merchant as a no-show on");
    expect(html).toMatch(/>Clear</);
    expect(html).toMatch(/>Keep</);
    expect(html).toContain("Rep no-show check");
    expect(html).toMatch(/Rep no-show check<\/h3><p>Rep no-show<\/p>/);
    expect(html).toContain("The rep owned the Lead at the start");
  });

  it("shows a shadow record read only to managers, and nothing to the rep or the team admin", async () => {
    const w = await repWorld(sql);
    await recorded(w, "record", true);
    const manager = await pageAs(w.manager.id, w.bookingId);
    expect(manager).toContain("Shadow record");
    expect(manager).not.toMatch(/>Clear</);
    expect(manager).not.toContain("Rep no-show check");
    for (const u of [w.rep, w.teamAdmin]) {
      const html = await pageAs(u.id, w.bookingId);
      expect(html, u.id).not.toContain("Rep no-show recorded");
      expect(html, u.id).not.toContain("Shadow record");
    }
  });

  it("shows a notify record to the rep with the dispute line, and to the team admin without it", async () => {
    const w = await repWorld(sql);
    await recorded(w, "notify", true);
    const rep = await pageAs(w.rep.id, w.bookingId);
    expect(rep).toContain("Rep no-show recorded for Rob Rep");
    expect(rep).toContain("Disputed:");
    expect(rep).not.toContain("Shadow record");
    expect(rep).not.toMatch(/>Clear</);
    const teamAdmin = await pageAs(w.teamAdmin.id, w.bookingId);
    expect(teamAdmin).toContain("Rep no-show recorded for Rob Rep");
    expect(teamAdmin).not.toContain("Disputed:");
    for (const html of [rep, teamAdmin]) {
      expect(html).not.toContain(TASK_SF);
      expect(html).not.toContain(LEAD);
      expect(html).not.toContain("Rep no-show check");
    }
    const admin = await pageAs(w.admin.id, w.bookingId);
    expect(admin).toContain("Salesforce Task: Written on the Lead");
    expect(admin).not.toContain(TASK_SF);
  });

  it("keeps a cleared record visible with its reason", async () => {
    const w = await repWorld(sql);
    await recorded(w, "notify");
    await sql`update app.booking_no_shows set undone_at = now(), undone_by = ${w.admin.id}, undone_by_role = 'admin', undo_reason = 'Meeting took place'`;
    const html = await pageAs(w.rep.id, w.bookingId);
    expect(html).toContain("Rep no-show recorded for Rob Rep (cleared)");
    expect(html).toContain("Reason: Meeting took place");
  });
});
