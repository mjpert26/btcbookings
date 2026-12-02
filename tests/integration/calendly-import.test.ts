import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { importCalendly, ImportRefusedError } from "@/server/import/calendly/run";
import { goLiveImportedPages, goLiveSummary, listImportedPages, pauseImportedPages, CutoverForbiddenError } from "@/server/import/calendly/cutover";
import { snapshotSchema, type CalendlySnapshot } from "@/server/import/calendly/map";
import { enqueue } from "@/server/jobs/queue";
import { cancelBookingAsHost } from "@/server/booking/host-actions";
import { completeLogin } from "@/server/auth/login";
import { withUser } from "@/server/db/client";
import { createApiKey } from "@/server/oauth/server";
import { removeManualMember } from "@/server/sync/admin";
import { POST as importPOST } from "@/app/api/v1/import/calendly/route";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const U = (id: string) => `https://api.calendly.com/users/${id}`;
const ET = (id: string) => `https://api.calendly.com/event_types/${id}`;
const EV = (id: string) => `https://api.calendly.com/scheduled_events/${id}`;
const TEAM = "https://api.calendly.com/groups/team-ripe";
const NOW = new Date("2026-10-09T12:00:00Z");

const weekdays = (from: string, to: string) =>
  ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].map((wday) => ({
    type: "wday",
    wday,
    intervals: wday === "sunday" || wday === "saturday" ? [] : [{ from, to }],
  }));

function snapshot(over: Partial<CalendlySnapshot> = {}): CalendlySnapshot {
  return snapshotSchema.parse({
    source: "calendly",
    pulledAt: NOW.toISOString(),
    eventsWindow: { from: "2026-09-01T00:00:00Z", to: "2027-01-01T00:00:00Z" },
    includesCanceled: true,
    members: [
      {
        uri: U("a"),
        name: "Aidan Miller",
        email: "aidan.miller@bigthinkcapital.com",
        slug: "aidan-miller-bigthinkcapital",
        timezone: "America/New_York",
        availability: { timezone: "America/New_York", rules: [...weekdays("09:45", "18:15"), { type: "date", date: "2026-11-26", intervals: [] }] },
      },
      { uri: U("b"), name: "Jesse Axman", email: "jesse.axman@bigthinkcapital.com", slug: "jesse-axman-bigthinkcapital", timezone: "America/Chicago" },
      { uri: U("c"), name: "Chris Stokum", email: "chris.stokum@bigthinkcapital.com", slug: "chris-stokum-bigthinkcapital" },
    ],
    eventTypes: [
      {
        uri: ET("personal"),
        name: "Financing Intro Call",
        slug: "financing-intro-call",
        active: true,
        duration: 15,
        scheduling_url: "https://calendly.com/aidan-miller-bigthinkcapital/financing-intro-call",
        profile: { type: "User", name: "Aidan Miller", owner: U("a") },
        custom_questions: [
          { name: "Business name", type: "string", position: 0, enabled: true, required: true },
          { name: "Anything else?", type: "text", position: 1, enabled: true, required: false },
          { name: "Hidden", type: "string", position: 2, enabled: false, required: false },
        ],
        locations: [{ kind: "outbound_call" }],
      },
      {
        uri: ET("rr"),
        name: "15 Minute Financing Call",
        slug: "30-minute-financing-call",
        active: true,
        pooling_type: "round_robin",
        duration: 15,
        secret: true,
        scheduling_url: "https://calendly.com/ripe-funds/30-minute-financing-call",
        profile: { type: "Team", name: "Ripe Funds", owner: TEAM },
        locations: [{ kind: "microsoft_teams_conference" }],
        hosts: [U("a"), U("b")],
        hostsComplete: false,
      },
      {
        uri: ET("group"),
        name: "Group Session",
        kind: "group",
        active: true,
        duration: 30,
        scheduling_url: "https://calendly.com/aidan-miller-bigthinkcapital/group",
        profile: { type: "User", name: "Aidan Miller", owner: U("a") },
      },
      {
        uri: ET("nolocation"),
        name: "Quick Question (Español)",
        active: true,
        duration: 15,
        scheduling_url: "https://calendly.com/aidan-miller-bigthinkcapital/quick",
        profile: { type: "User", name: "Aidan Miller", owner: U("a") },
      },
      {
        uri: ET("inactive"),
        name: "Old Page",
        active: false,
        duration: 30,
        scheduling_url: "https://calendly.com/aidan-miller-bigthinkcapital/old",
        profile: { type: "User", name: "Aidan Miller", owner: U("a") },
      },
    ],
    events: [
      {
        uri: EV("1"),
        status: "active",
        start_time: "2026-10-12T14:00:00Z",
        end_time: "2026-10-12T14:15:00Z",
        buffered_start_time: "2026-10-12T14:00:00Z",
        buffered_end_time: "2026-10-12T14:30:00Z",
        event_type: ET("personal"),
        location: { type: "outbound_call", location: "+1 212 555 0100" },
        hosts: [U("a")],
        invitees: [
          {
            name: "Pat Customer",
            email: "Pat@Example.com",
            timezone: "America/New_York",
            questions_and_answers: [
              { question: "Business name", answer: "Pat's Pizza", position: 0 },
              { question: "Removed question", answer: "kept anyway", position: 3 },
            ],
          },
        ],
      },
      {
        uri: EV("2"),
        status: "active",
        start_time: "2026-10-13T15:00:00Z",
        end_time: "2026-10-13T15:15:00Z",
        event_type: ET("rr"),
        location: { type: "microsoft_teams_conference", join_url: "https://teams.microsoft.com/l/meetup-join/x" },
        hosts: [U("b")],
        invitees: [{ name: "Sam Lead", email: "sam@example.com" }],
      },
      {
        // A host who takes meetings for the type but is missing from the truncated host list.
        uri: EV("3"),
        status: "active",
        start_time: "2026-10-14T15:00:00Z",
        end_time: "2026-10-14T15:15:00Z",
        event_type: ET("rr"),
        hosts: [U("c")],
        invitees: [{ name: "Alex Lead", email: "alex@example.com" }],
      },
      {
        uri: EV("past"),
        status: "active",
        start_time: "2026-10-01T15:00:00Z",
        end_time: "2026-10-01T15:15:00Z",
        event_type: ET("personal"),
        hosts: [U("a")],
        invitees: [{ name: "Old", email: "old@example.com" }],
      },
    ],
    ...over,
  });
}

const count = async (q: PromiseLike<unknown>) => ((await q) as { n: number }[])[0].n;

describe("Calendly import", () => {
  it("dry run reports changes without saving anything", async () => {
    const r = await importCalendly(snapshot(), { apply: false, actorUserId: null, now: NOW });
    expect(r.applied).toBe(false);
    expect(r.users.created).toBe(3);
    expect(r.eventTypes.created).toBe(4);
    expect(r.bookings.created).toBe(3);
    expect(await count(sql`select count(*)::int as n from app.users`)).toBe(0);
  });

  it("refuses to apply a placeholder snapshot", async () => {
    await expect(importCalendly(snapshot({ placeholder: true }), { apply: true, actorUserId: null, now: NOW })).rejects.toBeInstanceOf(ImportRefusedError);
    const r = await importCalendly(snapshot({ placeholder: true }), { apply: false, actorUserId: null, now: NOW });
    expect(r.applied).toBe(false);
  });

  it("imports users with their hours, teams, dormant pages and upcoming bookings without creating any jobs", async () => {
    const existing = await makeUser(sql, { email: "jesse.axman@bigthinkcapital.com", name: "Jesse A" });
    const r = await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    expect(r.applied).toBe(true);
    expect(r.users).toEqual({ created: 2, existing: 1, schedulesImported: 1, emailsCorrected: 0 });
    expect(r.teams.created).toBe(1);
    expect(r.teamMembers.added).toBe(3);
    expect(r.eventTypes).toEqual({ created: 4, existing: 0, skipped: 0, goLiveEligible: 3 });
    expect(r.bookings.created).toBe(3);
    expect(r.bookings.skipped).toBe(1); // the past meeting
    expect(r.warnings.some((w) => w.includes("group event"))).toBe(true);

    const [aidan] = await sql<{ id: string; slug: string; entra_oid: string | null }[]>`
      select id, slug, entra_oid from app.users where email = 'aidan.miller@bigthinkcapital.com'`;
    expect(aidan.slug).toBe("aidan-miller");
    expect(aidan.entra_oid).toBeNull();
    const [sched] = await sql<{ id: string; weekly_rules: Record<string, unknown>; timezone: string }[]>`
      select id, weekly_rules, timezone from app.availability_schedules where owner_user_id = ${aidan.id} and is_default`;
    expect(sched.weekly_rules.mon).toEqual([{ start: "09:45", end: "18:15" }]);
    expect(sched.weekly_rules.sun).toEqual([]);
    const overrides = await sql`select date::text as date, intervals from app.availability_overrides where schedule_id = ${sched.id}`;
    expect(overrides).toEqual([{ date: "2026-11-26", intervals: [] }]);
    const [chris] = await sql<{ id: string }[]>`select id from app.users where email = 'chris.stokum@bigthinkcapital.com'`;
    const [chrisSched] = await sql<{ weekly_rules: Record<string, unknown> }[]>`select weekly_rules from app.availability_schedules where owner_user_id = ${chris.id}`;
    expect(chrisSched.weekly_rules.mon).toEqual([{ start: "09:30", end: "18:30" }]); // table default without Calendly hours

    // Every imported page starts inactive; Calendly's flags are kept for go-live.
    const types = await sql<{ name: string; is_active: boolean; is_listed: boolean; import_meta: { active: boolean; kind: string }; location_type: string; location_detail: string | null; language: string }[]>`
      select name, is_active, is_listed, import_meta, location_type, location_detail, language from app.event_types order by name`;
    expect(types.every((t) => !t.is_active)).toBe(true);
    const group = types.find((t) => t.name === "Group Session")!;
    expect(group).toMatchObject({ is_listed: false, import_meta: { active: false, kind: "group" } });
    const es = types.find((t) => t.name.includes("Español"))!;
    expect(es).toMatchObject({ language: "es", location_type: "custom" });
    expect(es.location_detail).toContain("asesor");

    const [team] = await sql<{ id: string; slug: string }[]>`select id, slug from app.teams`;
    expect(team.slug).toBe("ripe-funds");

    const [personal] = await sql<{ id: string; slug: string; location_type: string; durations: number[] }[]>`
      select id, slug, location_type, durations from app.event_types where owner_user_id = ${aidan.id} and slug = 'financing-intro-call'`;
    expect(personal).toMatchObject({ location_type: "phone", durations: [15] });
    const qs = await sql<{ key: string; type: string; required: boolean }[]>`
      select key, type, required from app.event_type_questions where event_type_id = ${personal.id} order by position`;
    expect(qs).toEqual([
      { key: "phone", type: "phone", required: true },
      { key: "business_name", type: "text", required: true },
      { key: "anything_else", type: "textarea", required: false },
    ]);

    const [rr] = await sql<{ id: string; scheduling_mode: string; is_listed: boolean; slug: string }[]>`
      select id, scheduling_mode, is_listed, slug from app.event_types where team_id = ${team.id}`;
    expect(rr).toMatchObject({ scheduling_mode: "round_robin", is_listed: false, slug: "30-minute-financing-call" });
    // Listed hosts plus the rep seen on its meetings, because the list may be truncated.
    expect(await count(sql`select count(*)::int as n from app.event_type_hosts where event_type_id = ${rr.id}`)).toBe(3);

    const [b1] = await sql<{ id: string; invitee_email: string; invitee_phone: string; status: string; import_source: string }[]>`
      select id, invitee_email, invitee_phone, status, import_source from app.bookings where import_ref = ${EV("1")}`;
    expect(b1).toMatchObject({ invitee_email: "pat@example.com", invitee_phone: "+1 212 555 0100", status: "confirmed", import_source: "calendly" });
    const [hold] = await sql<{ r: string }[]>`select blocked_range::text as r from app.booking_hosts where booking_id = ${b1.id}`;
    expect(hold.r).toContain("14:30:00"); // Calendly's 15-minute buffer after the meeting
    const answers = await sql<{ question_key: string; value: string }[]>`
      select question_key, value from app.booking_answers where booking_id = ${b1.id} order by question_key`;
    expect(answers).toEqual([
      { question_key: "business_name", value: "Pat's Pizza" },
      { question_key: "calendly_q4", value: "kept anyway" },
    ]);

    const [b2] = await sql<{ id: string; online_meeting_url: string }[]>`select id, online_meeting_url from app.bookings where import_ref = ${EV("2")}`;
    expect(b2.online_meeting_url).toContain("teams.microsoft.com");
    const [host] = await sql<{ user_id: string; team_member_id: string | null; active: boolean }[]>`
      select user_id, team_member_id, active from app.booking_hosts where booking_id = ${b2.id}`;
    expect(host).toMatchObject({ user_id: existing.id, active: true });
    expect(host.team_member_id).not.toBeNull();

    expect(await count(sql`select count(*)::int as n from app.jobs`)).toBe(0);
  });

  it("takes pages live and pauses them only through the admin cutover, with an audit trail", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await makeUser(sql, { role: "user" });
    await expect(goLiveImportedPages(rep, { kind: "all" })).rejects.toBeInstanceOf(CutoverForbiddenError);

    const rows = await listImportedPages(admin);
    const team = rows.find((r) => r.kind === "team")!;
    expect(team).toMatchObject({ name: "Ripe Funds", ready: 1, live: 0, hosts: 3, readyNotConnected: 1 });
    const aidan = rows.find((r) => r.kind === "user" && r.name === "Aidan Miller")!;
    expect(aidan).toMatchObject({ ready: 2, live: 0, connected: 0, readyNotConnected: 2 });

    // One team goes live even though no host is connected, and says so.
    expect(await goLiveImportedPages(admin, { kind: "team", teamId: team.id })).toEqual({ live: 1, skipped: { personal: 0, team: 0 }, liveWithoutCalendar: 1 });
    await sql`insert into app.calendar_connections (user_id, status) values (${aidan.id}, 'healthy')`;
    // The group page and the inactive page stay off.
    expect(await goLiveImportedPages(admin, { kind: "all" })).toEqual({ live: 2, skipped: { personal: 0, team: 0 }, liveWithoutCalendar: 0 });
    const active = await sql<{ name: string }[]>`select name from app.event_types where is_active order by name`;
    expect(active.map((r) => r.name)).toEqual(["15 Minute Financing Call", "Financing Intro Call", "Quick Question (Español)"]);

    expect(await pauseImportedPages(admin, { kind: "user", userId: aidan.id })).toBe(2);
    expect(await count(sql`select count(*)::int as n from app.event_types where is_active`)).toBe(1);
    const audit = await sql<{ action: string }[]>`select action from app.audit_log where action like 'import.calendly.%' order by created_at`;
    expect(audit.map((a) => a.action)).toEqual(["import.calendly.go_live", "import.calendly.go_live", "import.calendly.pause"]);

    // A re-run never reactivates or deactivates anything.
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    expect(await count(sql`select count(*)::int as n from app.event_types where is_active`)).toBe(1);
  });

  it("takes everything live only where a host has connected Outlook, and reports what it skipped", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const admin = await makeUser(sql, { role: "admin" });
    const userId = async (email: string) => (await sql<{ id: string }[]>`select id from app.users where email = ${email}`)[0].id;
    const aidan = await userId("aidan.miller@bigthinkcapital.com");
    const chris = await userId("chris.stokum@bigthinkcapital.com");
    const live = async () => (await sql<{ name: string }[]>`select name from app.event_types where is_active order by name`).map((r) => r.name);

    // Nobody has connected Outlook: nothing goes live and every ready page is reported.
    const none = await goLiveImportedPages(admin, { kind: "all" });
    expect(none).toEqual({ live: 0, skipped: { personal: 2, team: 1 }, liveWithoutCalendar: 0 });
    expect(goLiveSummary(none)).toBe("Nothing went live. Skipped 3 pages (2 personal, 1 team) because no host has connected Outlook. Take them live per rep or team once a host signs in.");
    expect(await live()).toEqual([]);
    const [audit] = await sql<{ after: { skippedNotConnected: number; eventTypeIds: string[] } }[]>`
      select after from app.audit_log where action = 'import.calendly.go_live'`;
    expect(audit.after).toMatchObject({ skippedNotConnected: 3, eventTypeIds: [] });

    // A connected host who is inactive does not count.
    await sql`insert into app.calendar_connections (user_id, status) values (${aidan}, 'healthy')`;
    await sql`update app.users set is_active = false where id = ${aidan}`;
    expect((await goLiveImportedPages(admin, { kind: "all" })).skipped).toEqual({ personal: 2, team: 1 });
    await sql`update app.users set is_active = true where id = ${aidan}`;
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${aidan}`;

    // One connected host is enough for the team page.
    await sql`insert into app.calendar_connections (user_id, status) values (${chris}, 'healthy')`;
    const rows = await listImportedPages(admin);
    expect(rows.find((r) => r.kind === "team")).toMatchObject({ ready: 1, readyNotConnected: 0, connected: 1 });
    expect(rows.find((r) => r.kind === "user" && r.name === "Aidan Miller")).toMatchObject({ ready: 2, readyNotConnected: 2 });
    expect(await goLiveImportedPages(admin, { kind: "all" })).toEqual({ live: 1, skipped: { personal: 2, team: 0 }, liveWithoutCalendar: 0 });
    expect(await live()).toEqual(["15 Minute Financing Call"]);

    // Go live for one rep still works without Outlook, with a warning.
    const rep = await goLiveImportedPages(admin, { kind: "user", userId: aidan });
    expect(rep).toEqual({ live: 2, skipped: { personal: 0, team: 0 }, liveWithoutCalendar: 2 });
    expect(goLiveSummary(rep)).toBe("2 pages live. Warning: 2 pages offer no times until a host connects Outlook.");
    expect(goLiveSummary(await goLiveImportedPages(admin, { kind: "all" }))).toBe("Nothing to take live.");
  });

  it("takes a collective team page live only when every required host has connected Outlook", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const admin = await makeUser(sql, { role: "admin" });
    // The imported team page lists all three members as required hosts.
    const [page] = await sql<{ id: string }[]>`update app.event_types set scheduling_mode = 'collective' where team_id is not null returning id`;
    const member = async (email: string) =>
      (await sql<{ id: string; user_id: string }[]>`select id, user_id from app.team_members where email = ${email}`)[0];
    const aidan = await member("aidan.miller@bigthinkcapital.com");
    const jesse = await member("jesse.axman@bigthinkcapital.com");
    const chris = await member("chris.stokum@bigthinkcapital.com");
    const teamRow = async () => (await listImportedPages(admin)).find((r) => r.kind === "team");

    // One connected host is not enough: a collective page needs every required host.
    await sql`insert into app.calendar_connections (user_id, status) values (${chris.user_id}, 'healthy')`;
    expect(await teamRow()).toMatchObject({ ready: 1, readyNotConnected: 1 });
    expect((await goLiveImportedPages(admin, { kind: "all" })).skipped).toEqual({ personal: 2, team: 1 });

    // Only required hosts count: Jesse is made optional and stays disconnected.
    expect(await sql`select 1 from app.event_type_hosts where event_type_id = ${page.id}`).toHaveLength(3);
    await sql`update app.event_type_hosts set is_required = false where event_type_id = ${page.id} and team_member_id = ${jesse.id}`;
    expect((await goLiveImportedPages(admin, { kind: "all" })).skipped).toEqual({ personal: 2, team: 1 });
    await sql`insert into app.calendar_connections (user_id, status) values (${aidan.user_id}, 'healthy')`;
    expect(await teamRow()).toMatchObject({ ready: 1, readyNotConnected: 0 });
    // Aidan's personal pages now have a connected owner too.
    expect(await goLiveImportedPages(admin, { kind: "all" })).toEqual({ live: 3, skipped: { personal: 0, team: 0 }, liveWithoutCalendar: 0 });
    const [et] = await sql<{ is_active: boolean }[]>`select is_active from app.event_types where id = ${page.id}`;
    expect(et.is_active).toBe(true);
  });

  it("drops any job enqueued for an imported booking and refuses host cancellation", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const [b] = await sql<{ id: string }[]>`select id from app.bookings where import_ref = ${EV("1")}`;
    const id = await enqueue(sql, { kind: "email_send", payload: { template: "booking_cancelled", bookingId: b.id, recipient: "invitee" }, bookingId: b.id });
    expect(id).toBeNull();
    await enqueue(sql, { kind: "graph_event_delete", payload: { bookingId: b.id, userId: b.id, graphEventId: null } });
    expect(await count(sql`select count(*)::int as n from app.jobs`)).toBe(0);

    const admin = await makeUser(sql, { role: "admin" });
    const res = await cancelBookingAsHost(admin.id, b.id, null);
    expect(res).toEqual({ ok: false, reason: "imported" });
  });

  it("is idempotent and picks up Calendly cancellations, moves, reassignments and missing meetings", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const again = await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    expect(again.users).toEqual({ created: 0, existing: 3, schedulesImported: 0, emailsCorrected: 0 });
    expect(again.teams).toEqual({ created: 0, existing: 1 });
    expect(again.eventTypes).toEqual({ created: 0, existing: 4, skipped: 0, goLiveEligible: 0 });
    expect(again.bookings.unchanged).toBe(3);

    const snap = snapshot();
    snap.events[0].status = "canceled";
    snap.events[0].invitees = []; // a cancellation needs no invitee
    snap.events[1].start_time = "2026-10-13T16:00:00Z";
    snap.events[1].end_time = "2026-10-13T16:15:00Z";
    snap.events[1].hosts = [U("a")];
    snap.events.splice(2, 1); // EV("3") is no longer listed in Calendly
    const third = await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    expect(third.bookings).toMatchObject({ cancelled: 1, updated: 1, reassigned: 1, cancelledMissing: 1 });

    const rows = await sql<{ import_ref: string; status: string; start_at: Date; cancel_reason: string | null }[]>`
      select import_ref, status, start_at, cancel_reason from app.bookings order by import_ref`;
    expect(rows[0]).toMatchObject({ import_ref: EV("1"), status: "cancelled", cancel_reason: "Cancelled in Calendly" });
    expect(rows[1].start_at.toISOString()).toBe("2026-10-13T16:00:00.000Z");
    expect(rows[2]).toMatchObject({ import_ref: EV("3"), status: "cancelled", cancel_reason: "No longer listed in Calendly" });
    const [aidan] = await sql<{ id: string }[]>`select id from app.users where email = 'aidan.miller@bigthinkcapital.com'`;
    const [h] = await sql<{ user_id: string; active: boolean }[]>`
      select bh.user_id, bh.active from app.booking_hosts bh join app.bookings b on b.id = bh.booking_id where b.import_ref = ${EV("2")}`;
    expect(h).toMatchObject({ user_id: aidan.id, active: true });
    expect(await count(sql`select count(*)::int as n from app.booking_hosts where active and booking_id in (select id from app.bookings where status = 'cancelled')`)).toBe(0);
    expect(await count(sql`select count(*)::int as n from app.jobs`)).toBe(0);
  });

  it("does not re-add team members an admin removed", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const admin = await makeUser(sql, { role: "admin" });
    const [chris] = await sql<{ id: string }[]>`select id from app.team_members where email = 'chris.stokum@bigthinkcapital.com'`;
    await removeManualMember({ id: admin.id, role: "admin" }, chris.id);
    const r = await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    expect(r.teamMembers.added).toBe(0);
    expect(r.warnings.some((w) => w.includes("chris.stokum") && w.includes("not re-added"))).toBe(true);
    expect(await count(sql`select count(*)::int as n from app.team_members`)).toBe(2);
  });

  it("adds hosts newly seen in Calendly to an existing team, but not to a queue-fed team", async () => {
    const withoutChris = (s: CalendlySnapshot) => ({
      ...s,
      events: s.events.filter((e) => e.uri !== EV("3")),
    });
    await importCalendly(withoutChris(snapshot()), { apply: true, actorUserId: null, now: NOW });
    expect(await count(sql`select count(*)::int as n from app.team_members`)).toBe(2);

    const jobsBefore = await count(sql`select count(*)::int as n from app.jobs`);
    const r = await importCalendly(snapshot({ pulledAt: "2026-10-10T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW });
    expect(r.teamMembers.added).toBe(1);
    expect(await count(sql`select count(*)::int as n from app.team_members where email = 'chris.stokum@bigthinkcapital.com'`)).toBe(1);
    expect(await count(sql`select count(*)::int as n from app.jobs`)).toBe(jobsBefore);

    await sql`delete from app.team_members where email = 'chris.stokum@bigthinkcapital.com'`;
    await sql`update app.teams set membership_source = 'salesforce_queue' where import_ref = ${TEAM}`;
    const q = await importCalendly(snapshot({ pulledAt: "2026-10-11T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW });
    expect(q.teamMembers.added).toBe(0);
    expect(q.warnings.some((w) => w.includes("Salesforce queue"))).toBe(true);
  });

  it("copies overlapping meetings as flagged instead of failing", async () => {
    const snap = snapshot();
    snap.events.push({ ...snap.events[0], uri: EV("dup"), invitees: [{ ...snap.events[0].invitees[0], email: "other@example.com" }] });
    const r = await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    expect(r.bookings.created).toBe(4);
    expect(r.bookings.flagged).toBe(1);
    const [dup] = await sql<{ status: string }[]>`select status from app.bookings where import_ref = ${EV("dup")}`;
    expect(dup.status).toBe("flagged");
  });

  it("keeps the Calendly link when sign-in by user principal name changes the stored email", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const [before] = await sql<{ id: string }[]>`select id from app.users where email = 'aidan.miller@bigthinkcapital.com'`;
    const id = await completeLogin(
      { oid: "oid-aidan", tid: "t", email: "a.miller@bigthinkcapital.com", name: "Aidan Miller", preferredUsername: "aidan.miller@bigthinkcapital.com" },
      { accessToken: "a", refreshToken: "r", idToken: "i", expiresAt: new Date(Date.now() + 3600_000), scopes: [] },
    );
    expect(id).toBe(before.id);
    const r = await importCalendly(snapshot({ pulledAt: "2026-10-10T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW });
    expect(r.users).toMatchObject({ created: 0, existing: 3 });
    expect(r.bookings.reassigned).toBe(0);
    expect(await count(sql`select count(*)::int as n from app.users`)).toBe(3);
  });

  it("replaces guessed emails on accounts that never signed in, and keeps signed-in and conflicting ones", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    // Aidan signs in, so his account keeps the email Microsoft gave it.
    await completeLogin(
      { oid: "oid-aidan", tid: "t", email: "aidan.miller@bigthinkcapital.com", name: "Aidan Miller", preferredUsername: "aidan.miller@bigthinkcapital.com" },
      { accessToken: "a", refreshToken: "r", idToken: "i", expiresAt: new Date(Date.now() + 3600_000), scopes: [] },
    );
    const other = await makeUser(sql, { email: "cstokum@bigthinkcapital.com" });
    const base = snapshot();
    const corrected = snapshot({
      pulledAt: "2026-10-10T12:00:00Z",
      members: base.members.map((m) =>
        m.uri === U("a")
          ? { ...m, email: "aidan@bigthinkcapital.com" }
          : m.uri === U("b")
            ? { ...m, email: "Jesse@BigThinkCapital.com" }
            : { ...m, email: other.email },
      ),
    });

    const jobsBefore = await count(sql`select count(*)::int as n from app.jobs`);
    const dry = await importCalendly(corrected, { apply: false, actorUserId: null, now: NOW });
    expect(dry.users.emailsCorrected).toBe(1);
    expect(await count(sql`select count(*)::int as n from app.users where email = 'jesse@bigthinkcapital.com'`)).toBe(0);

    const r = await importCalendly(corrected, { apply: true, actorUserId: null, now: NOW });
    expect(r.users).toEqual({ created: 0, existing: 3, schedulesImported: 0, emailsCorrected: 1 });
    expect(r.warnings.some((w) => w.includes("Chris Stokum") && w.includes("belongs to another user"))).toBe(true);
    const rows = await sql<{ import_ref: string; email: string }[]>`
      select import_ref, email::text as email from app.users where import_ref is not null order by import_ref
    `;
    expect(rows).toEqual([
      { import_ref: U("a"), email: "aidan.miller@bigthinkcapital.com" },
      { import_ref: U("b"), email: "jesse@bigthinkcapital.com" },
      { import_ref: U("c"), email: "chris.stokum@bigthinkcapital.com" },
    ]);
    expect(await count(sql`select count(*)::int as n from app.jobs`)).toBe(jobsBefore);

    // A re-run with the same snapshot changes nothing further.
    const again = await importCalendly(snapshot({ ...corrected, pulledAt: "2026-10-11T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW });
    expect(again.users.emailsCorrected).toBe(0);
  });

  it("frees a rescheduled meeting's old time before holding the new one", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const snap = snapshot({ pulledAt: "2026-10-10T12:00:00Z" });
    // Calendly models a reschedule as a cancelled event plus a new one; the new one sorts first here.
    const moved = { ...snap.events[0], uri: EV("1b"), start_time: "2026-10-12T14:05:00Z", end_time: "2026-10-12T14:20:00Z", buffered_start_time: null, buffered_end_time: null };
    snap.events = [moved, { ...snap.events[0], status: "canceled" }, ...snap.events.slice(1)];
    const r = await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    expect(r.bookings).toMatchObject({ cancelled: 1, created: 1, flagged: 0 });
    const [b] = await sql<{ status: string; active: boolean }[]>`
      select b.status, bh.active from app.bookings b join app.booking_hosts bh on bh.booking_id = b.id where b.import_ref = ${EV("1b")}`;
    expect(b).toMatchObject({ status: "confirmed", active: true });
  });

  it("restores the hold of a booking flagged for an overlap once the overlap is gone", async () => {
    const snap = snapshot();
    snap.events.push({ ...snap.events[0], uri: EV("dup"), invitees: [{ ...snap.events[0].invitees[0], email: "other@example.com" }] });
    await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    const next = snapshot({ pulledAt: "2026-10-10T12:00:00Z" });
    next.events[0] = { ...next.events[0], status: "canceled" };
    next.events.push({ ...snap.events[snap.events.length - 1] });
    const r = await importCalendly(next, { apply: true, actorUserId: null, now: NOW });
    expect(r.bookings).toMatchObject({ cancelled: 1, restored: 1 });
    const [dup] = await sql<{ status: string; active: boolean }[]>`
      select b.status, bh.active from app.bookings b join app.booking_hosts bh on bh.booking_id = b.id where b.import_ref = ${EV("dup")}`;
    expect(dup).toMatchObject({ status: "confirmed", active: true });
  });

  it("refreshes Calendly's flags on re-runs and keeps unmatched team pages from going live", async () => {
    const snap = snapshot();
    snap.eventTypes.push({
      ...snap.eventTypes[1],
      uri: ET("orphan"),
      name: "Orphan Page",
      scheduling_url: "https://calendly.com/ripe-funds/orphan",
      hosts: ["https://api.calendly.com/users/departed"],
      hostsComplete: true,
    });
    const first = await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    expect(first.warnings.some((w) => w.includes("Orphan Page") && w.includes("assign hosts"))).toBe(true);
    const admin = await makeUser(sql, { role: "admin" });

    const next = snapshot({ pulledAt: "2026-10-10T12:00:00Z" });
    next.eventTypes = next.eventTypes.map((et) => (et.uri === ET("personal") ? { ...et, active: false } : et));
    next.eventTypes.push(snap.eventTypes[snap.eventTypes.length - 1]);
    await importCalendly(next, { apply: true, actorUserId: null, now: NOW });
    const [meta] = await sql<{ import_meta: { active: boolean } }[]>`select import_meta from app.event_types where import_ref = ${ET("personal")}`;
    expect(meta.import_meta.active).toBe(false);

    // Turned off in Calendly, and the orphan has no hosts: neither goes live.
    await sql`insert into app.calendar_connections (user_id, status) select id, 'healthy' from app.users on conflict (user_id) do nothing`;
    expect((await goLiveImportedPages(admin, { kind: "all" })).live).toBe(2);
    const live = await sql<{ name: string }[]>`select name from app.event_types where is_active order by name`;
    expect(live.map((r) => r.name)).toEqual(["15 Minute Financing Call", "Quick Question (Español)"]);
    const team = (await listImportedPages(admin)).find((r) => r.kind === "team")!;
    expect(team.needsHosts).toBe(1);

    // Once an admin assigns a host, the page can go live.
    const [orphan] = await sql<{ id: string }[]>`select id from app.event_types where import_ref = ${ET("orphan")}`;
    const [member] = await sql<{ id: string }[]>`select id from app.team_members limit 1`;
    await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${orphan.id}, ${member.id})`;
    expect((await goLiveImportedPages(admin, { kind: "all" })).live).toBe(1);
  });

  it("lets only admins activate an imported page until it is released, then the owner manages it", async () => {
    await importCalendly(snapshot(), { apply: true, actorUserId: null, now: NOW });
    const [aidan] = await sql<{ id: string }[]>`select id from app.users where email = 'aidan.miller@bigthinkcapital.com'`;
    const [page] = await sql<{ id: string }[]>`select id from app.event_types where import_ref = ${ET("personal")}`;
    const activate = (userId: string) => withUser(userId, (tx) => tx`update app.event_types set is_active = true where id = ${page.id}`);
    await expect(activate(aidan.id)).rejects.toMatchObject({ code: "42501" });
    await expect(withUser(aidan.id, (tx) => tx`update app.event_types set import_meta = '{"active":true,"released_at":"x"}' where id = ${page.id}`)).rejects.toMatchObject({ code: "42501" });

    const admin = await makeUser(sql, { role: "admin" });
    await goLiveImportedPages(admin, { kind: "user", userId: aidan.id });
    await withUser(aidan.id, (tx) => tx`update app.event_types set is_active = false where id = ${page.id}`);
    await activate(aidan.id); // released: the owner may switch it back on
    await pauseImportedPages(admin, { kind: "user", userId: aidan.id });
    await expect(activate(aidan.id)).rejects.toMatchObject({ code: "42501" }); // paused by an admin: dormant again
  });

  it("refuses an older snapshot and a snapshot that would cancel many bookings as missing", async () => {
    await importCalendly(snapshot({ pulledAt: "2026-10-10T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW });
    await expect(importCalendly(snapshot({ pulledAt: "2026-10-09T12:00:00Z" }), { apply: true, actorUserId: null, now: NOW })).rejects.toBeInstanceOf(ImportRefusedError);
    const dry = await importCalendly(snapshot({ pulledAt: "2026-10-09T12:00:00Z" }), { apply: false, actorUserId: null, now: NOW });
    expect(dry.warnings.some((w) => w.includes("cannot be applied"))).toBe(true);

    const many = snapshot({ pulledAt: "2026-10-11T12:00:00Z" });
    many.events = Array.from({ length: 20 }, (_, i) => ({
      ...many.events[0],
      uri: EV(`m${i}`),
      start_time: `2026-10-${String(15 + (i % 10)).padStart(2, "0")}T${String(13 + Math.floor(i / 10)).padStart(2, "0")}:00:00Z`,
      end_time: `2026-10-${String(15 + (i % 10)).padStart(2, "0")}T${String(13 + Math.floor(i / 10)).padStart(2, "0")}:15:00Z`,
      buffered_start_time: null,
      buffered_end_time: null,
    }));
    await importCalendly(many, { apply: true, actorUserId: null, now: NOW });
    const cancelledBefore = await count(sql`select count(*)::int as n from app.bookings where status = 'cancelled'`);
    const partial = snapshot({ pulledAt: "2026-10-12T12:00:00Z" });
    partial.events = many.events.slice(0, 5);
    await expect(importCalendly(partial, { apply: true, actorUserId: null, now: NOW })).rejects.toBeInstanceOf(ImportRefusedError);
    expect(await count(sql`select count(*)::int as n from app.bookings where status = 'cancelled'`)).toBe(cancelledBefore);
  });

  it("collapses duplicate meetings in a snapshot instead of failing", async () => {
    const snap = snapshot();
    snap.events.push({ ...snap.events[1] });
    const r = await importCalendly(snap, { apply: true, actorUserId: null, now: NOW });
    expect(r.bookings.created).toBe(3);
    expect(r.warnings.some((w) => w.includes("more than once"))).toBe(true);
  });
});

describe("Calendly import endpoint", () => {
  const post = (token: string, body: unknown, apply = false) =>
    importPOST(
      new Request(`http://localhost:3000/api/v1/import/calendly${apply ? "?apply=true" : ""}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      {} as never,
    );

  it("lets admins dry-run and apply, refuses agents, and reports refusals as 409", async () => {
    const agent = await makeUser(sql, { email: "agent@bigthinkcapital.com", role: "user" });
    const admin = await makeUser(sql, { email: "admin@bigthinkcapital.com", role: "admin" });
    const agentKey = (await createApiKey(agent.id, "a", { expiresInDays: 30 })).key;
    const adminKey = (await createApiKey(admin.id, "b", { expiresInDays: 30 })).key;
    const snap = snapshot();

    expect((await post(agentKey, snap)).status).toBe(403);
    expect((await post(adminKey, { nope: true })).status).toBe(400);

    const dry = await post(adminKey, snap);
    expect(dry.status).toBe(200);
    const dryBody = (await dry.json()) as { data: { applied: boolean; users: { created: number } } };
    expect(dryBody.data).toMatchObject({ applied: false, users: { created: 3 } });
    expect(await count(sql`select count(*)::int as n from app.event_types`)).toBe(0);

    expect((await post(adminKey, snapshot({ placeholder: true }), true)).status).toBe(409);

    const applied = await post(adminKey, snap, true);
    expect(applied.status).toBe(200);
    expect(((await applied.json()) as { data: { applied: boolean } }).data.applied).toBe(true);
    expect(await count(sql`select count(*)::int as n from app.event_types where import_source = 'calendly'`)).toBe(4);
  });
});
