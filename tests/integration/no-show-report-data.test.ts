import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import { loadNoShowReport, NoShowReportForbiddenError } from "@/server/no-shows/report";

/*
 * The no-show report's data (spec 6.6): which bookings it counts, whom each counts for, every
 * column, the team filter and the date range in the viewer's zone, read under the viewer's
 * row-level security. Admins and managers only.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const MIN = 60_000;
const HOUR = 60 * MIN;

async function sessionUser(id: string, timezone?: string): Promise<SessionUser> {
  if (timezone) await sql`update app.users set timezone = ${timezone} where id = ${id}`;
  return (await loadActiveUser(sql, id))!;
}

type CheckRow = { outcome: string; reason?: string | null; rep?: string | null; evidence?: Record<string, unknown>; attempt?: number };

/**
 * Bookings around the 2026-11-01 DST change, on Funding Advisors (Ana, Bob, Zed) and Spanish Desk
 * (Olga). In New York, 2026-10-31 00:00 is 04:00Z and 2026-11-02 00:00 is 05:00Z.
 */
async function world() {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const mara = await makeUser(sql, { role: "manager", name: "Mara Manager" });
  const ana = await makeHost(sql, { name: "Ana Lopez" });
  const bob = await makeHost(sql, { name: "Bob Smith" });
  const zed = await makeHost(sql, { name: "Zed Young" });
  const olga = await makeHost(sql, { name: "Olga Ortiz" });
  const tia = await makeHost(sql, { name: "Tia Teamadmin" });
  const funding = await makeTeam(sql, [ana.id, bob.id, zed.id], { name: "Funding Advisors" });
  const spanish = await makeTeam(sql, [olga.id], { name: "Spanish Desk" });
  await sql`insert into app.team_admins (team_id, user_id) values (${funding.id}, ${tia.id})`;
  const fundingPage = await makeEvent(sql, { teamId: funding.id }, { name: "Funding consultation" });
  const spanishPage = await makeEvent(sql, { teamId: spanish.id }, { name: "Consulta" });

  const booking = async (p: { host: string; start: string; page?: string; status?: "confirmed" | "cancelled" | "flagged"; name?: string }) => {
    const start = new Date(p.start);
    return makeBooking(sql, {
      eventTypeId: p.page ?? fundingPage.id,
      hosts: [{ userId: p.host }],
      start,
      end: new Date(start.getTime() + 30 * MIN),
      status: p.status,
      inviteeName: p.name ?? "Pat Merchant",
      inviteeEmail: "pat.merchant@example.com",
    });
  };
  const check = (bookingId: string, c: CheckRow) => sql`
    insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, rep_user_id, mode, outcome, reason, evidence)
    values (${bookingId}, ${c.attempt ?? 1}, now(), now(), ${c.rep ?? null}, 'record', ${c.outcome}, ${c.reason ?? null},
            ${sql.json((c.evidence ?? {}) as never)})
  `;
  const repRow = (bookingId: string, userId: string, mode: "record" | "notify", extra: { disputed?: boolean; cleared?: boolean } = {}) => sql`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, undone_at, undone_by, undone_by_role, undo_reason)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}, ${extra.disputed ? new Date() : null},
            ${extra.cleared ? new Date() : null}, ${extra.cleared ? admin.id : null}, ${extra.cleared ? "admin" : null},
            ${extra.cleared ? "Rep was on the call" : null})
  `;
  const merchant = (bookingId: string, undone = false) => sql`
    insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note, undone_at, undone_by_role)
    values (${bookingId}, 'merchant', ${admin.id}, 'admin', 'web', 'Merchant did not join', ${undone ? new Date() : null}, ${undone ? "admin" : null})
  `;

  // Ana
  const a1 = await booking({ host: ana.id, start: "2026-10-31T14:00:00Z" });
  await check(a1, { outcome: "held", reason: "status_changed", rep: ana.id });
  const a2 = await booking({ host: ana.id, start: "2026-10-31T16:00:00Z" });
  await check(a2, { outcome: "rep_no_show", rep: ana.id });
  await repRow(a2, ana.id, "notify", { disputed: true });
  await merchant(a2);
  const a3 = await booking({ host: ana.id, start: "2026-11-01T14:00:00Z" });
  await check(a3, { outcome: "rep_no_show", rep: ana.id });
  await repRow(a3, ana.id, "record");
  const a4 = await booking({ host: ana.id, start: "2026-11-01T16:00:00Z", status: "cancelled" });
  await sql`update app.bookings set cancelled_at = start_at + interval '10 minutes', cancel_reason = 'Admin cancelled' where id = ${a4}`;
  await check(a4, { outcome: "not_evaluated", reason: "cancelled_after_start", rep: null });
  // 2026-11-01 23:30 in New York (after the change), 2026-11-02 for a UTC viewer.
  const e1 = await booking({ host: ana.id, start: "2026-11-02T04:30:00Z" });
  await check(e1, { outcome: "held", reason: "status_detail_changed", rep: ana.id });
  // 2026-10-30 23:30 in New York, 2026-10-31 for a UTC viewer.
  const e2 = await booking({ host: ana.id, start: "2026-10-31T03:30:00Z" });
  await check(e2, { outcome: "not_evaluated", reason: "no_lead", rep: ana.id });

  // Bob: a forced swap from Ana, a cleared record with a late action, and an exhausted check.
  const b1 = await booking({ host: ana.id, start: "2026-10-31T15:00:00Z" });
  await sql`update app.booking_hosts set reassigned_at = '2026-10-30T12:00:00Z', active = false where booking_id = ${b1}`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assigned_at, assignment)
    values (${b1}, ${bob.id}, 'primary', tstzrange('2026-10-31T15:00:00Z', '2026-10-31T15:30:00Z'), true, '2026-10-30T12:00:00Z', 'swap_forced')
  `;
  await check(b1, { outcome: "not_evaluated", reason: "forced_assignment", rep: bob.id });
  const b2 = await booking({ host: bob.id, start: "2026-11-01T15:00:00Z" });
  await check(b2, { outcome: "rep_no_show", rep: bob.id, evidence: { lateAction: { at: "2026-11-02T10:00:00Z", field: "Status", actor: "user" } } });
  await repRow(b2, bob.id, "notify", { cleared: true });
  const b3 = await booking({ host: bob.id, start: "2026-11-01T17:00:00Z" });
  await check(b3, { outcome: "error", reason: "attempts_exhausted", rep: null });

  // Zed: no rep on the check; the current primary host counts. An earlier attempt is ignored.
  const z1 = await booking({ host: zed.id, start: "2026-10-31T17:00:00Z" });
  await check(z1, { outcome: "merchant_no_show", rep: zed.id, attempt: 1 });
  await check(z1, { outcome: "not_evaluated", reason: "no_lead", rep: null, attempt: 2 });
  await merchant(z1, true);

  // Olga on Spanish Desk: a merchant no-show, and no check yet.
  const o1 = await booking({ host: olga.id, start: "2026-10-31T18:00:00Z", page: spanishPage.id });
  await merchant(o1);
  await booking({ host: olga.id, start: "2026-10-31T19:00:00Z", page: spanishPage.id });

  // Never counted: imported, rescheduled, cancelled before the start, flagged ones count.
  const imported = await booking({ host: ana.id, start: "2026-10-31T20:00:00Z" });
  await sql`update app.bookings set import_source = 'calendly' where id = ${imported}`;
  await check(imported, { outcome: "held", rep: ana.id });
  const rescheduled = await booking({ host: ana.id, start: "2026-10-31T21:00:00Z" });
  await sql`update app.bookings set status = 'rescheduled' where id = ${rescheduled}`;
  const early = await booking({ host: ana.id, start: "2026-10-31T22:00:00Z", status: "cancelled" });
  await sql`update app.bookings set cancelled_at = start_at - interval '1 hour' where id = ${early}`;
  // Outside the range in every zone.
  await booking({ host: ana.id, start: "2026-10-29T14:00:00Z" });
  await booking({ host: ana.id, start: "2026-11-03T14:00:00Z" });

  return { admin, mara, ana, bob, zed, olga, tia, funding, spanish };
}

const RANGE = { from: "2026-10-31", to: "2026-11-01" };

/** The report's rows as compact objects, for readable expectations. */
async function rows(user: SessionUser, input: Record<string, string> = RANGE) {
  const page = await loadNoShowReport(user, input);
  return page.report.rows.map((r) => ({
    rep: r.repName,
    ended: r.meetingsEnded,
    held: r.held,
    evaluated: r.evaluated,
    rep_: r.repNoShows,
    shadow: r.shadow,
    disputes: r.openDisputes,
    cleared: r.cleared,
    merchant: r.merchantNoShows,
    notEvaluated: Object.fromEntries(r.notEvaluated.map((n) => [n.reason, n.count])),
    cancelledAfterStart: r.cancelledAfterStart,
    forcedOrLate: r.forcedOrLate,
    lateActions: r.lateActions,
    rate: r.rate,
  }));
}

const NEW_YORK = [
  { rep: "Ana Lopez", ended: 5, held: 2, evaluated: 4, rep_: 1, shadow: 1, disputes: 1, cleared: 0, merchant: 1, notEvaluated: { cancelled_after_start: 1 }, cancelledAfterStart: 1, forcedOrLate: 0, lateActions: 0, rate: 0.5 },
  { rep: "Bob Smith", ended: 3, held: 0, evaluated: 1, rep_: 0, shadow: 0, disputes: 0, cleared: 1, merchant: 0, notEvaluated: { attempts_exhausted: 1, forced_assignment: 1 }, cancelledAfterStart: 0, forcedOrLate: 1, lateActions: 1, rate: 0 },
  { rep: "Olga Ortiz", ended: 2, held: 0, evaluated: 0, rep_: 0, shadow: 0, disputes: 0, cleared: 0, merchant: 1, notEvaluated: {}, cancelledAfterStart: 0, forcedOrLate: 0, lateActions: 0, rate: null },
  { rep: "Zed Young", ended: 1, held: 0, evaluated: 0, rep_: 0, shadow: 0, disputes: 0, cleared: 0, merchant: 0, notEvaluated: { no_lead: 1 }, cancelledAfterStart: 0, forcedOrLate: 0, lateActions: 0, rate: null },
];

describe("loadNoShowReport", () => {
  it("counts every column per rep for an admin in New York", async () => {
    const w = await world();
    expect(await rows(await sessionUser(w.admin.id, "America/New_York"))).toEqual(NEW_YORK);
  });

  it("gives managers the same report, shadow records included", async () => {
    const w = await world();
    expect(await rows(await sessionUser(w.mara.id, "America/New_York"))).toEqual(NEW_YORK);
  });

  it("returns the totals, the range and every team for the filter", async () => {
    const w = await world();
    const page = await loadNoShowReport(await sessionUser(w.admin.id, "America/New_York"), RANGE);
    expect(page.range).toEqual({ from: "2026-10-31", to: "2026-11-01", fromAt: new Date("2026-10-31T04:00:00Z"), toAt: new Date("2026-11-02T05:00:00Z") });
    expect(page.team).toBeNull();
    expect(page.teams.map((t) => t.name)).toEqual(["Funding Advisors", "Spanish Desk"]);
    expect(page.report.totals).toMatchObject({ meetingsEnded: 11, evaluated: 5, repNoShows: 1, shadow: 1, merchantNoShows: 2, notEvaluatedTotal: 4, rate: 2 / 5 });
  });

  it("converts the range in the viewer's zone across the DST change", async () => {
    const w = await world();
    const utc = await rows(await sessionUser(w.admin.id, "UTC"));
    // The 23:30 New York booking of 2026-11-01 moves out, the one of 2026-10-30 moves in.
    expect(utc[0]).toMatchObject({ rep: "Ana Lopez", ended: 5, held: 1, evaluated: 3, notEvaluated: { cancelled_after_start: 1, no_lead: 1 }, rate: 2 / 3 });
    expect(utc.slice(1)).toEqual(NEW_YORK.slice(1));
  });

  it("filters by team", async () => {
    const w = await world();
    const admin = await sessionUser(w.admin.id, "America/New_York");
    expect((await rows(admin, { ...RANGE, team: w.funding.id })).map((r) => r.rep)).toEqual(["Ana Lopez", "Bob Smith", "Zed Young"]);
    const spanish = await loadNoShowReport(admin, { ...RANGE, team: w.spanish.id });
    expect(spanish.team).toEqual({ id: w.spanish.id, name: "Spanish Desk" });
    expect(spanish.report.rows.map((r) => [r.repName, r.meetingsEnded, r.merchantNoShows])).toEqual([["Olga Ortiz", 2, 1]]);
    // An unknown or malformed team shows every team.
    expect((await loadNoShowReport(admin, { ...RANGE, team: "not-a-uuid" })).team).toBeNull();
  });

  it("counts only meetings that have ended", async () => {
    const w = await world();
    const now = Date.now();
    const running = await makeBooking(sql, {
      eventTypeId: (await sql<{ id: string }[]>`select id from app.event_types where name = 'Funding consultation'`)[0].id,
      hosts: [{ userId: w.zed.id }],
      start: new Date(now - 10 * MIN),
      end: new Date(now + 20 * MIN),
    });
    const done = await makeBooking(sql, {
      eventTypeId: (await sql<{ id: string }[]>`select id from app.event_types where name = 'Funding consultation'`)[0].id,
      hosts: [{ userId: w.zed.id }],
      start: new Date(now - 2 * HOUR),
      end: new Date(now - HOUR - 30 * MIN),
    });
    expect(running).not.toBe(done);
    const report = await rows(await sessionUser(w.admin.id, "America/New_York"), {});
    expect(report).toEqual([expect.objectContaining({ rep: "Zed Young", ended: 1 })]);
  });

  it("is refused for agents, team admins and an admin signed in as an agent", async () => {
    const w = await world();
    const ana = await sessionUser(w.ana.id);
    const tia = await sessionUser(w.tia.id);
    await expect(loadNoShowReport(ana, RANGE)).rejects.toBeInstanceOf(NoShowReportForbiddenError);
    await expect(loadNoShowReport(tia, RANGE)).rejects.toBeInstanceOf(NoShowReportForbiddenError);
    const asAna: SessionUser = { ...ana, impersonator: { id: w.admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + HOUR) } };
    await expect(loadNoShowReport(asAna, RANGE)).rejects.toBeInstanceOf(NoShowReportForbiddenError);
    // An admin signed in as the manager gets the manager's report.
    const mara = await sessionUser(w.mara.id, "America/New_York");
    const asMara: SessionUser = { ...mara, impersonator: { id: w.admin.id, name: "Ada Admin", expiresAt: new Date(Date.now() + HOUR) } };
    expect(await rows(asMara)).toEqual(NEW_YORK);
  });

  it("only reads: nothing is enqueued or audited", async () => {
    const w = await world();
    await loadNoShowReport(await sessionUser(w.admin.id), RANGE);
    await loadNoShowReport(await sessionUser(w.mara.id), RANGE);
    expect(await sql`select id from app.jobs`).toEqual([]);
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });
});
