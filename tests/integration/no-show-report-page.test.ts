import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";

/*
 * The no-show report page (/admin/no-shows, spec 6.6) rendered for each role: admins and
 * managers (read only) see the per-rep table with links to the filtered bookings list; everyone
 * else is sent away. The page runs its real session and RLS code; only the request is stood in.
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
const { default: NoShowsPage } = await import("@/app/(app)/admin/no-shows/page");
const { getSessionUser } = await import("@/server/auth/session");
const { startImpersonation } = await import("@/server/auth/impersonation");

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

const render = async (params: Record<string, string>) => renderToStaticMarkup(await NoShowsPage({ searchParams: Promise.resolve(params) }));

async function reportAs(userId: string, params: Record<string, string> = RANGE): Promise<string> {
  jar.values.clear();
  await signIn(userId);
  return render(params);
}

async function reportAsImpersonated(adminId: string, targetId: string, params: Record<string, string> = RANGE): Promise<string> {
  jar.values.clear();
  await signIn(adminId);
  expect((await startImpersonation((await getSessionUser())!, targetId)).ok).toBe(true);
  return render(params);
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

/** The cells of the report row whose first cell starts with `rep`. */
function rowOf(html: string, rep: string): string[] {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map((m) => [...m[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((c) => c[1]));
  const row = rows.find((cells) => text(cells[0] ?? "").startsWith(rep));
  if (!row) throw new Error(`no row for ${rep}`);
  return row;
}

const RANGE = { from: "2026-10-31", to: "2026-11-01" };

/**
 * Ana (Funding Advisors) has a held meeting, a notify rep no-show with an open dispute and a
 * merchant mark, a shadow record and a meeting not evaluated for lack of a Lead. Bob has a
 * cleared rep no-show. Invitee details, notes, reasons and Salesforce Ids are set so the test can
 * check that none of them reach the page.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin", timezone: "America/New_York" });
  const mara = await makeUser(sql, { role: "manager", name: "Mara Manager", timezone: "America/New_York" });
  const ana = await makeHost(sql, { name: "Ana Lopez", timezone: "America/New_York" });
  const bob = await makeHost(sql, { name: "Bob Smith", timezone: "America/New_York" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin" });
  const team = await makeTeam(sql, [ana.id, bob.id], { name: "Funding Advisors" });
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${tia.id})`;
  const page = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation" });

  const booking = async (host: string, start: string) => {
    const s = new Date(start);
    const id = await makeBooking(sql, {
      eventTypeId: page.id,
      hosts: [{ userId: host }],
      start: s,
      end: new Date(s.getTime() + 30 * 60_000),
      inviteeName: "Pat Merchant",
      inviteeEmail: "pat.merchant@example.com",
      inviteePhone: "+13055550100",
    });
    await sql`update app.bookings set sf_lead_id = '00QHp00000AbCdEFGH', sf_lead_status = 'created' where id = ${id}`;
    return id;
  };
  const check = (id: string, rep: string, outcome: string, reason: string | null = null) => sql`
    insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, reason)
    values (${id}, 1, now(), now(), ${rep}, 'notify', ${outcome}, ${reason})
  `;

  const held = await booking(ana.id, "2026-10-31T14:00:00Z");
  await check(held, ana.id, "held", "status_changed");
  const disputed = await booking(ana.id, "2026-10-31T16:00:00Z");
  await check(disputed, ana.id, "rep_no_show");
  await sql`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by, sf_task_id)
    values (${disputed}, 'rep', ${ana.id}, 'system', 'system', 'notify', now(), ${ana.id}, '00THp00000xYzAbMAK')
  `;
  await sql`
    insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note)
    values (${disputed}, 'merchant', ${ana.id}, 'host', 'web', 'Merchant said the call was rescheduled')
  `;
  const shadow = await booking(ana.id, "2026-11-01T14:00:00Z");
  await check(shadow, ana.id, "rep_no_show");
  await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode) values (${shadow}, 'rep', ${ana.id}, 'system', 'system', 'record')`;
  const noLead = await booking(ana.id, "2026-11-01T16:00:00Z");
  await check(noLead, ana.id, "not_evaluated", "no_lead");
  const cleared = await booking(bob.id, "2026-11-01T15:00:00Z");
  await check(cleared, bob.id, "rep_no_show");
  await sql`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by, undone_by_role, undo_reason)
    values (${cleared}, 'rep', ${bob.id}, 'system', 'system', 'notify', now(), ${admin.id}, 'admin', 'Rep was on the call with the merchant')
  `;
  return { admin, mara, ana, bob, tia, team };
}

describe("/admin/no-shows", () => {
  it("shows admins and managers the per-rep table, with shadow records and reasons", async () => {
    const w = await world();
    for (const viewer of [w.admin.id, w.mara.id]) {
      const html = await reportAs(viewer);
      expect(html).toContain(">No-shows</h1>");
      expect(html).toContain("No-shows per rep");
      const ana = rowOf(html, "Ana Lopez").map(text);
      // Rep, ended, evaluated, rep no-shows, shadow, rate, open disputes, cleared, merchant, not
      // evaluated, cancelled after start, forced or late, late actions.
      expect(ana.slice(1, 6)).toEqual(["4", "3", "1", "1", "67%"]);
      expect(ana.slice(6, 9)).toEqual(["1", "0", "1"]);
      expect(ana[9]).toBe("1 The booking has no confirmed Salesforce Lead: 1");
      expect(ana.slice(10)).toEqual(["0", "0", "0"]);
      expect(rowOf(html, "Bob Smith").map(text).slice(1, 9)).toEqual(["1", "1", "0", "0", "0%", "0", "1", "0"]);
      expect(rowOf(html, "All reps").map(text).slice(1, 4)).toEqual(["5", "4", "1"]);
    }
  });

  it("links each rep, and their counts, to the filtered bookings list", async () => {
    const w = await world();
    const ana = rowOf(await reportAs(w.admin.id, { ...RANGE, team: w.team.id }), "Ana Lopez");
    const base = `/bookings?tab=past&amp;from=2026-10-31&amp;to=2026-11-01&amp;host=${w.ana.id}&amp;team=${w.team.id}`;
    expect(ana[0]).toContain(`href="${base}"`);
    // The rep's name opens every past booking of the rep in the range, and says so. The accessible
    // name starts with the visible name, so the row and the link are still found by the rep's name.
    expect(ana[0]).toContain(`aria-label="Ana Lopez: all past bookings in the range"`);
    // Rep no-shows link to notify-mode rows only, shadow records to record-mode rows only, so
    // each list matches its count.
    expect(ana[3]).toContain(`href="${base}&amp;noShow=rep&amp;repMode=notify"`);
    expect(ana[4]).toContain(`href="${base}&amp;noShow=rep&amp;repMode=record"`);
    expect(ana[6]).toContain(`href="${base}&amp;noShow=rep_disputed"`);
    expect(ana[8]).toContain(`href="${base}&amp;noShow=merchant"`);
    // Counts of zero are not links.
    expect(rowOf(await reportAs(w.admin.id), "Bob Smith")[3]).not.toContain("href=");
  });

  it("shows the shadow column only when the range has shadow records", async () => {
    const w = await world();
    expect(await reportAs(w.admin.id)).toContain(">Shadow records</th>");
    const html = await reportAs(w.admin.id, { from: "2026-10-31", to: "2026-10-31" });
    expect(html).not.toContain("Shadow records</th>");
    expect(rowOf(html, "Ana Lopez").map(text).slice(1, 4)).toEqual(["2", "2", "1"]);
  });

  it("is read only for managers: a filter form and no other control", async () => {
    const w = await world();
    const html = await reportAs(w.mara.id);
    expect(html).not.toMatch(/method="post"/i);
    expect([...html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)].map((m) => text(m[1]))).toEqual(["Apply"]);
    expect(html).toMatch(/<form[^>]*method="get"/);
  });

  it("filters by team and keeps the range in the form", async () => {
    const w = await world();
    const other = await makeTeam(sql, [], { name: "Spanish Desk" });
    const html = await reportAs(w.admin.id, { ...RANGE, team: other.id });
    expect(html).toContain("No meetings ended in this range");
    expect(html).toMatch(new RegExp(`<option value="${other.id}" selected="">Spanish Desk</option>`));
    expect(html).toContain('value="2026-10-31"');
    expect(html).toContain('value="2026-11-01"');
  });

  it("sends agents, team admins and an admin signed in as an agent away", async () => {
    const w = await world();
    for (const viewer of [w.ana.id, w.tia.id]) {
      await expect(reportAs(viewer)).rejects.toThrow("redirect:/dashboard?error=forbidden");
    }
    await expect(reportAsImpersonated(w.admin.id, w.ana.id)).rejects.toThrow("redirect:/dashboard?error=forbidden");
  });

  it("shows an admin signed in as a manager the manager's report", async () => {
    const w = await world();
    const html = await reportAsImpersonated(w.admin.id, w.mara.id);
    expect(rowOf(html, "Ana Lopez").map(text).slice(1, 5)).toEqual(["4", "3", "1", "1"]);
  });

  it("never shows invitee details, notes, reasons or Salesforce Ids, and only reads", async () => {
    const w = await world();
    for (const viewer of [w.admin.id, w.mara.id]) {
      const html = await reportAs(viewer);
      for (const secret of ["Pat Merchant", "pat.merchant@example.com", "+13055550100", "rescheduled", "on the call", "00Q", "00T"]) {
        expect(html, secret).not.toContain(secret);
      }
    }
    expect(await sql`select id from app.jobs`).toEqual([]);
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });
});
