import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { graphError, GraphMock, json } from "../helpers/graph-mock";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { makeBooking } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { configureGraph } from "@/server/graph/client";
import { CalendarConnectionBroken } from "@/server/graph/tokens";
import { createAppTokenProvider, setAppTokenProvider } from "@/server/graph/app-token";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { enqueue } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/worker";
import { graphHandlers } from "@/server/graph/jobs";
import { syncDelta } from "@/server/graph/delta";
import { liveFreeBusyDetailed } from "@/server/graph/busy";
import { calendarAccessFor, isCalendarConnected, requestOrgCalendarCheck } from "@/server/graph/org-access";
import { bookableUserByEmail } from "@/server/home/destination";
import { loadEventTypeById, loadPool } from "@/server/booking/load";

/**
 * Outlook organization connection (OUTLOOK_ORG_CONNECTION). Graph and the Entra token
 * endpoint are mocked: delegated requests carry "delegated-token" and are allowed only for
 * users with a healthy app.calendar_connections row; org requests carry "app-token".
 */
let sql: Sql;
let mock: GraphMock;

beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  configureGraph(null);
  setAppTokenProvider(null);
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
  mock = new GraphMock();
  configureGraph({
    fetch: mock.fetch,
    tokenProvider: async (userId) => {
      const [cc] = await sql<{ status: string }[]>`select status from app.calendar_connections where user_id = ${userId}`;
      if (cc?.status !== "healthy") throw new CalendarConnectionBroken(userId, "No Outlook connection");
      return "delegated-token";
    },
    appTokenProvider: async () => "app-token",
    sleep: async () => {},
  });
  setAppTokenProvider(
    createAppTokenProvider({
      fetch: async () => json(200, { access_token: "app-token", expires_in: 3600 }),
      now: () => Date.now(),
      credentials: () => ({ tenantId: "t", clientId: "c", clientSecret: "s" }),
    }),
  );
});
afterEach(() => {
  configureGraph(null);
  setAppTokenProvider(null);
});

async function setSwitch(value: "on" | "off") {
  await sql`
    insert into app.integration_settings (key, is_secret, value_plain) values ('OUTLOOK_ORG_CONNECTION', false, ${value})
    on conflict (key) do update set value_plain = excluded.value_plain
  `;
  resetIntegrationSettingsCache();
}

/** A user with no delegated Outlook connection. */
async function orgHost(name: string, entraOid: string | null = null) {
  const h = await makeHost(sql, { name });
  await sql`delete from app.calendar_connections where user_id = ${h.id}`;
  if (entraOid) await sql`update app.users set entra_oid = ${entraOid} where id = ${h.id}`;
  return h;
}

async function orgStatus(userId: string): Promise<string | null> {
  const [r] = await sql<{ status: string }[]>`select status from app.org_calendar_access where user_id = ${userId}`;
  return r?.status ?? null;
}

/** Mocks the cheap probe for each mailbox: true answers 200, false answers 403. */
function mockProbe(access: Record<string, boolean>) {
  for (const [mailbox, ok] of Object.entries(access)) {
    const re = new RegExp(`/users/${encodeURIComponent(mailbox).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/calendar\\?`);
    mock.on("GET", re, ok ? json(200, { id: "cal" }) : graphError(403, "ErrorAccessDenied"));
  }
  mock.on("GET", /\/calendarView\/delta/, json(200, { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/users/x/calendarView/delta?$deltatoken=d1" }));
}

async function runCheck(scope: "all" | "stale" = "all") {
  await enqueue(sql, { kind: "org_calendar_check", payload: { scope }, idempotencyKey: `test:${Math.random()}` });
  await runJobs(graphHandlers, { sql, deadlineMs: 10_000, kinds: ["org_calendar_check"] });
  // The delta syncs queued for mailboxes that became accessible.
  await runJobs(graphHandlers, { sql, deadlineMs: 10_000, kinds: ["graph_delta_sync"] });
}

async function upsert(bookingId: string) {
  const key = `upsert:${bookingId}:${Math.random()}`;
  await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId }, idempotencyKey: key, bookingId });
  await runJobs(graphHandlers, { sql, deadlineMs: 10_000, kinds: ["graph_event_upsert"] });
  const [job] = await sql<{ status: string; result: Record<string, unknown> | null; last_error: string | null }[]>`
    select status, result, last_error from app.jobs where idempotency_key = ${key}
  `;
  return job;
}

async function eligibleIds(eventTypeId: string): Promise<string[]> {
  const loaded = await loadEventTypeById(sql, eventTypeId);
  const pool = await loadPool(sql, loaded!);
  return pool.filter((h) => h.eligible).map((h) => h.userId);
}

const start = new Date(Date.now() + 3 * 86400_000);
const end = new Date(start.getTime() + 30 * 60_000);

describe("Outlook organization connection", () => {
  it("changes nothing while the switch is off", async () => {
    const delegated = await makeHost(sql, { name: "Della Delegated" });
    const org = await orgHost("Orin Org");
    // An accessible, synced mailbox from an earlier period with the switch on.
    await sql`insert into app.org_calendar_access (user_id, status, checked_at, last_synced_at) values (${org.id}, 'ok', now(), now())`;
    const team = await makeTeam(sql, [delegated.id, org.id]);
    const et = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });

    expect(await bookableUserByEmail(sql, delegated.email)).toMatchObject({ id: delegated.id });
    expect(await bookableUserByEmail(sql, org.email)).toBeNull();
    expect(await eligibleIds(et.id)).toEqual([delegated.id]);
    expect(await isCalendarConnected(org.id)).toBe(false);
    expect(await calendarAccessFor(org.id)).toBe("none");

    const bookingId = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: org.id }] });
    const job = await upsert(bookingId);
    expect(job.status).toBe("dead");
    expect(job.last_error).toContain("Outlook connection unavailable");
    expect(mock.calls).toEqual([]);
  });

  it("books an accessible mailbox through /users/{id} with the app-only token when the switch is on", async () => {
    await setSwitch("on");
    const org = await orgHost("Orin Org", "11111111-2222-3333-4444-555555555555");
    const byEmail = await orgHost("Emma Email");
    const team = await makeTeam(sql, [org.id, byEmail.id]);
    const et = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    mockProbe({ "11111111-2222-3333-4444-555555555555": true, [byEmail.email]: true });

    // Not offered before the first check and sync.
    expect(await eligibleIds(et.id)).toEqual([]);
    await runCheck();
    expect(await orgStatus(org.id)).toBe("ok");
    expect(await orgStatus(byEmail.id)).toBe("ok");
    const delta = mock.callsTo("GET", /\/calendarView\/delta/);
    expect(delta.length).toBe(2);
    expect(delta.every((c) => c.headers.authorization === "Bearer app-token")).toBe(true);

    expect(await bookableUserByEmail(sql, org.email)).toMatchObject({ id: org.id });
    expect((await eligibleIds(et.id)).sort()).toEqual([org.id, byEmail.id].sort());
    expect(await calendarAccessFor(org.id)).toBe("org");

    const bookingId = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: org.id }] });
    mock.on("GET", /\/users\/[^/]+\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/users\/11111111-2222-3333-4444-555555555555\/events$/, json(201, { id: "evt-org", iCalUId: "ical-org", onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/x" } }));
    const job = await upsert(bookingId);
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ op: "create", route: "org", teams: "event" });
    const [post] = mock.callsTo("POST", /\/events$/);
    expect(post.url).toBe("https://graph.microsoft.com/v1.0/users/11111111-2222-3333-4444-555555555555/events");
    expect(post.headers.authorization).toBe("Bearer app-token");
    expect(mock.calls.some((c) => c.url.includes("/me/"))).toBe(false);
    const [bh] = await sql`select graph_event_id from app.booking_hosts where booking_id = ${bookingId}`;
    expect(bh.graph_event_id).toBe("evt-org");
  });

  it("keeps denied mailboxes out of bookings without affecting other hosts", async () => {
    await setSwitch("on");
    const delegated = await makeHost(sql, { name: "Della Delegated" });
    const allowed = await orgHost("Alma Allowed");
    const denied = await orgHost("Dan Denied");
    const team = await makeTeam(sql, [delegated.id, allowed.id, denied.id]);
    const et = await makeEvent(sql, { teamId: team.id }, { mode: "round_robin" });
    mockProbe({ [allowed.email]: true, [denied.email]: false });

    await runCheck();
    expect(await orgStatus(allowed.id)).toBe("ok");
    expect(await orgStatus(denied.id)).toBe("denied");
    expect(await bookableUserByEmail(sql, denied.email)).toBeNull();
    expect((await eligibleIds(et.id)).sort()).toEqual([delegated.id, allowed.id].sort());

    // Live free/busy: the denied host falls back to the (empty) cache; the others are live.
    mock.on("POST", /\/calendar\/getSchedule$/, json(200, { value: [{ scheduleItems: [] }] }));
    const live = await liveFreeBusyDetailed([delegated.id, allowed.id, denied.id], start, end);
    expect(live.source).toEqual({ [delegated.id]: "live", [allowed.id]: "live", [denied.id]: "cache" });
    const schedules = mock.callsTo("POST", /\/calendar\/getSchedule$/).map((c) => c.url);
    expect(schedules).toContain(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(allowed.email)}/calendar/getSchedule`);
    expect(schedules).toContain("https://graph.microsoft.com/v1.0/me/calendar/getSchedule");

    // A mailbox removed from the allowed group later: the 403 marks it denied and only its job fails.
    const lost = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: allowed.id }] });
    const fine = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: delegated.id }] });
    mock.on("GET", /\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/users\/[^/]+\/events$/, graphError(403, "ErrorAccessDenied"));
    mock.on("POST", /\/me\/events$/, json(201, { id: "evt-d", iCalUId: "ical-d", onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/d" } }));
    expect((await upsert(lost)).status).toBe("dead");
    expect(await orgStatus(allowed.id)).toBe("denied");
    expect(await bookableUserByEmail(sql, allowed.email)).toBeNull();
    expect((await upsert(fine)).status).toBe("succeeded");
    expect(await eligibleIds(et.id)).toEqual([delegated.id]);
  });

  it("uses a healthy delegated connection before the organization connection", async () => {
    await setSwitch("on");
    const both = await makeHost(sql, { name: "Bo Both" });
    await sql`insert into app.org_calendar_access (user_id, status, checked_at, last_synced_at) values (${both.id}, 'ok', now(), now())`;
    const et = await makeEvent(sql, { userId: both.id });
    expect(await calendarAccessFor(both.id)).toBe("delegated");

    const bookingId = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: both.id }] });
    mock.on("GET", /\/me\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/me\/events$/, json(201, { id: "evt-1", iCalUId: "ical-1", onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/1" } }));
    const job = await upsert(bookingId);
    expect(job.status).toBe("succeeded");
    expect(job.result).not.toHaveProperty("route");
    expect(mock.calls.every((c) => c.headers.authorization === "Bearer delegated-token")).toBe(true);
    expect(mock.calls.some((c) => c.url.includes("/users/"))).toBe(false);

    // Delta state stays on the delegated row.
    mock.on("GET", /\/me\/calendarView\/delta/, json(200, { value: [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=d" }));
    await syncDelta(both.id);
    const [cc] = await sql`select delta_link_enc is not null as has_link from app.calendar_connections where user_id = ${both.id}`;
    const [org] = await sql`select delta_link_enc is not null as has_link from app.org_calendar_access where user_id = ${both.id}`;
    expect(cc.has_link).toBe(true);
    expect(org.has_link).toBe(false);
  });

  it("falls back to an online meeting when Exchange attaches no Teams meeting on the org path", async () => {
    await setSwitch("on");
    const org = await orgHost("Orin Org");
    await sql`insert into app.org_calendar_access (user_id, status, checked_at, last_synced_at) values (${org.id}, 'ok', now(), now())`;
    const et = await makeEvent(sql, { userId: org.id });
    const bookingId = await makeBooking(sql, { eventTypeId: et.id, start, end, hosts: [{ userId: org.id }] });
    mock.on("GET", /\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/events$/, json(201, { id: "evt-2", iCalUId: "ical-2", onlineMeeting: null }));
    mock.on("GET", /\/events\/evt-2\?/, json(200, { id: "evt-2", onlineMeeting: null }));
    mock.on("POST", /\/onlineMeetings$/, json(201, { joinWebUrl: "https://teams.microsoft.com/l/fallback" }));
    mock.on("PATCH", /\/events\/evt-2$/, json(200, { id: "evt-2" }));

    const job = await upsert(bookingId);
    expect(job.status).toBe("succeeded");
    expect(job.result).toMatchObject({ route: "org", teams: "online_meeting" });
    const [b] = await sql`select online_meeting_url from app.bookings where id = ${bookingId}`;
    expect(b.online_meeting_url).toBe("https://teams.microsoft.com/l/fallback");
    const [patch] = mock.callsTo("PATCH", /\/events\/evt-2$/);
    expect(JSON.stringify(patch.body)).toContain("https://teams.microsoft.com/l/fallback");

    // Without a Teams access policy: the event stays, and an error is logged for the admins.
    const later = new Date(end.getTime() + 3600_000);
    const second = await makeBooking(sql, { eventTypeId: et.id, start: later, end: new Date(later.getTime() + 30 * 60_000), hosts: [{ userId: org.id }] });
    mock.on("POST", /\/onlineMeetings$/, graphError(403, "Forbidden"));
    const job2 = await upsert(second);
    expect(job2.status).toBe("succeeded");
    expect(job2.result).toMatchObject({ teams: "missing" });
    expect(await orgStatus(org.id)).toBe("ok");
    const [logged] = await sql`select count(*)::int as n from app.error_log where error_name = 'OrgTeamsMeetingMissing'`;
    expect(logged.n).toBe(1);
  });

  it("queues the access check from Admin > Settings and records it in the audit log", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const plain = await makeUser(sql);
    await expect(requestOrgCalendarCheck(plain.id)).rejects.toThrow("Only admins");
    const jobId = await requestOrgCalendarCheck(admin.id);
    const [job] = await sql`select kind, payload from app.jobs where id = ${jobId}`;
    expect(job).toMatchObject({ kind: "org_calendar_check", payload: { scope: "all" } });
    const [audit] = await sql`select actor_user_id, action, entity_id from app.audit_log where action = 'settings.org_calendar_check'`;
    expect(audit).toMatchObject({ actor_user_id: admin.id, entity_id: "OUTLOOK_ORG_CONNECTION" });
  });
});
