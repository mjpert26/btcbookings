import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { runJobs } from "@/server/jobs/worker";
import { createSalesforceHandlers, enqueueSfLeadIfEnabled, enqueueSfLeadOnReschedule, type SalesforceJobDeps } from "@/server/salesforce/jobs";
import { IntegrationSettingUnavailableError, resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { resetEnvCache } from "@/server/env";
import { loadActiveUser } from "@/server/auth/session";
import { scheduleBooking } from "@/server/api/services/bookings";

/**
 * The lead job of a booking with a requested Lead Id (spec 4.3, A11). SF_LEAD_ID_MATCH decides,
 * when the job runs, whether the Id leaves the app: off, the booking is sent exactly like a
 * booking without the field; on, the first-booking job and the reschedule jobs of the chain send
 * a top-level leadId and contract 2.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetEnvCache();
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetIntegrationSettingsCache();
});

const LEAD15 = "00Q5e00000AbCdE";
const LEAD18 = "00Q5e00000AbCdEEAV";
const ISO = "001Hp00002abcdeIAA";

type Call = { url: string; headers: Record<string, string>; body: string };
type Answer = { status: number; body?: unknown } | Error;

function mockFetch(answers: Answer[]) {
  const calls: Call[] = [];
  let i = 0;
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: String(init?.body) });
    const a = answers[Math.min(i++, answers.length - 1)];
    if (a instanceof Error) throw a;
    return new Response(a.body === undefined ? "" : JSON.stringify(a.body), { status: a.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { fn, calls, sent: () => calls.map((c) => JSON.parse(c.body) as Record<string, unknown>) };
}

/** SF_LEAD_ID_MATCH as the handler reads it, counting the reads. */
function switchAt(on: boolean) {
  const s = { reads: 0, on };
  const switches: NonNullable<SalesforceJobDeps["switches"]> = async () => {
    s.reads++;
    return { sfLeadIdMatch: s.on };
  };
  return Object.assign(s, { switches });
}

const UPDATED_BY_ID = { status: 200, body: { status: "updated", leadId: LEAD18, matchedBy: "lead_id", contract: 2, problems: [] } };
const UPDATED_BY_EMAIL = { status: 200, body: { status: "updated", leadId: "00QHp00000AbCdEIAA", problems: [] } };

async function page(opts: { leadMode?: "match_or_create" | "update_only" | "create"; createSfLead?: boolean; settings?: boolean } = {}) {
  const host = await makeHost(sql, { name: "Rep One" });
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name) values (${host.id}, ${`consult-${Math.random().toString(36).slice(2, 8)}`}, 'Consult') returning id`;
  if (opts.settings !== false) {
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, static_values, lead_mode)
      values (${et.id}, ${opts.createSfLead ?? true}, ${sql.json({ csbs__ISO__c: ISO })}, ${opts.leadMode ?? "match_or_create"})`;
  }
  return { host, eventTypeId: et.id };
}

let slot = 0;
async function booking(p: { host: { id: string }; eventTypeId: string }, over: { requested?: string | null; rescheduledFrom?: string } = {}) {
  slot++;
  const start = new Date(Date.UTC(2027, 0, 4, 14 + slot));
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_phone,
                              invitee_timezone, location_type, manage_token_hash, sf_lead_id_requested, rescheduled_from_id)
    values (${p.eventTypeId}, 'confirmed', ${start}, ${new Date(start.getTime() + 1_800_000)}, 'Ana Ruiz', 'ana@example.com',
            '+13055550100', 'America/New_York', 'teams', ${"h" + Math.random()}, ${over.requested ?? null}, ${over.rescheduledFrom ?? null})
    returning id`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range)
    values (${b.id}, ${p.host.id}, 'primary', tstzrange(${start}, ${new Date(start.getTime() + 1_800_000)}))`;
  return b.id;
}

async function enqueueFor(bookingId: string, eventTypeId: string) {
  return sql.begin((tx) => enqueueSfLeadIfEnabled(tx, bookingId, eventTypeId));
}

async function run(deps: SalesforceJobDeps) {
  return runJobs(createSalesforceHandlers(deps), { sql });
}

async function jobOf(bookingId: string) {
  const [j] = await sql<{ id: string; status: string; attempts: number; result: Record<string, unknown> | null; last_error: string | null; payload: Record<string, unknown> }[]>`
    select id, status, attempts, result, last_error, payload from app.jobs where kind = 'sf_lead_create' and booking_id = ${bookingId}`;
  return j;
}

/** The request without the fields that name the booking. */
const comparable = (body: Record<string, unknown>) => ({ ...body, bookingId: "x", idempotencyKey: "x" });

describe("SF_LEAD_ID_MATCH off", () => {
  it("sends a booking with a requested Lead Id exactly like a booking without one", async () => {
    const p = await page();
    const plain = await booking(p);
    const requested = await booking(p, { requested: LEAD18 });
    // Same meeting time, so the two requests can be compared field by field.
    await sql`update app.bookings set start_at = (select start_at from app.bookings where id = ${plain}),
                                      end_at = (select end_at from app.bookings where id = ${plain}) where id = ${requested}`;
    await enqueueFor(plain, p.eventTypeId);
    await enqueueFor(requested, p.eventTypeId);
    const http = mockFetch([UPDATED_BY_EMAIL]);
    const sw = switchAt(false);
    await run({ fetch: http.fn, switches: sw.switches });

    const [a, b] = http.sent();
    expect(a).not.toHaveProperty("leadId");
    expect(b).not.toHaveProperty("leadId");
    expect(b).not.toHaveProperty("contract");
    expect(comparable(b)).toEqual(comparable(a));
    // Only the booking with a requested Id reads the switch.
    expect(sw.reads).toBe(1);
  });
});

describe("SF_LEAD_ID_MATCH on", () => {
  it("sends leadId and contract 2 for a first booking with a requested Lead Id", async () => {
    const p = await page();
    const id = await booking(p, { requested: LEAD18 });
    const other = await booking(p);
    await enqueueFor(id, p.eventTypeId);
    await enqueueFor(other, p.eventTypeId);
    const http = mockFetch([UPDATED_BY_ID]);
    const sw = switchAt(true);
    await run({ fetch: http.fn, switches: sw.switches });

    const bodies = http.sent();
    const withId = bodies.find((b) => b.bookingId === id)!;
    const without = bodies.find((b) => b.bookingId === other)!;
    expect(withId).toMatchObject({ leadId: LEAD18, contract: 2, isReschedule: false, mode: "match_or_create" });
    expect(without).not.toHaveProperty("leadId");
    expect(without).not.toHaveProperty("contract");
    expect(sw.reads).toBe(1);
  });

  it("reads the switch from Admin > Settings by default", async () => {
    const p = await page();
    const id = await booking(p, { requested: LEAD18 });
    await enqueueFor(id, p.eventTypeId);
    await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_ID_MATCH', false, 'on')`;
    resetIntegrationSettingsCache();
    const http = mockFetch([UPDATED_BY_ID]);
    await run({ fetch: http.fn });
    expect(http.sent()[0]).toMatchObject({ leadId: LEAD18, contract: 2 });
  });

  it("sends leadId on the reschedule jobs of the chain, unless the switch is off by then", async () => {
    const p = await page();
    const first = await booking(p, { requested: LEAD18 });
    await sql`update app.bookings set status = 'rescheduled', sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${first}`;
    const moved = await booking(p, { requested: LEAD18, rescheduledFrom: first });
    await sql`update app.bookings set sf_lead_id = ${LEAD18} where id = ${moved}`;
    const settings = { create_sf_lead: true, lead_mode: "match_or_create" as const };
    await sql.begin((tx) => enqueueSfLeadOnReschedule(tx, { oldBookingId: first, newBookingId: moved, settings }));
    expect((await jobOf(moved)).payload).toEqual({ bookingId: moved, isReschedule: true });

    const http = mockFetch([UPDATED_BY_ID]);
    await run({ fetch: http.fn, switches: switchAt(true).switches });
    expect(http.sent()[0]).toMatchObject({ bookingId: moved, leadId: LEAD18, contract: 2, isReschedule: true });

    const again = await booking(p, { requested: LEAD18, rescheduledFrom: moved });
    await sql`update app.bookings set status = 'rescheduled' where id = ${moved}`;
    await sql.begin((tx) => enqueueSfLeadOnReschedule(tx, { oldBookingId: moved, newBookingId: again, settings }));
    const off = mockFetch([UPDATED_BY_EMAIL]);
    await run({ fetch: off.fn, switches: switchAt(false).switches });
    expect(off.sent()[0]).toMatchObject({ bookingId: again, isReschedule: true });
    expect(off.sent()[0]).not.toHaveProperty("leadId");
  });

  it("calls nothing and retries while the switches cannot be read", async () => {
    const p = await page();
    const id = await booking(p, { requested: LEAD18 });
    await enqueueFor(id, p.eventTypeId);
    const http = mockFetch([UPDATED_BY_ID]);
    const report = await run({
      fetch: http.fn,
      switches: async () => {
        throw new IntegrationSettingUnavailableError("SF_LEAD_ID_MATCH");
      },
    });
    expect(report.retried).toBe(1);
    expect(http.calls).toHaveLength(0);
    expect(await jobOf(id)).toMatchObject({ status: "failed", attempts: 1 });
    const [b] = await sql`select sf_lead_id, sf_lead_status from app.bookings where id = ${id}`;
    expect(b).toEqual({ sf_lead_id: null, sf_lead_status: "pending" });
  });
});

describe("pages without Lead Create", () => {
  it("stores the requested Id only: no lead job without settings or with create_sf_lead off", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("outbound HTTP is disabled in this test");
    });
    const admin = await makeUser(sql, { role: "admin" });
    const caller = { user: (await loadActiveUser(sql, admin.id))!, via: "api" as const, tokenId: null, clientId: null };
    const host = await makeHost(sql);
    const none = await makeEvent(sql, { userId: host.id });
    const off = await makeEvent(sql, { userId: host.id });
    const on = await makeEvent(sql, { userId: host.id });
    await sql`insert into app.event_type_sf_settings (event_type_id, create_sf_lead) values (${off.id}, false), (${on.id}, true)`;

    const ids: Record<string, string> = {};
    let day = 2;
    for (const [name, ev] of Object.entries({ none, off, on })) {
      const who = invitee();
      const d = await scheduleBooking(caller, {
        eventTypeId: ev.id,
        start: futureSlot(day++),
        invitee: { name: who.name, email: who.email, timezone: who.timezone },
        salesforceLeadId: LEAD15,
      });
      ids[name] = d.id;
    }
    const rows = await sql<{ id: string; sf_lead_id_requested: string; sf_lead_id: string | null; sf_lead_status: string | null; jobs: number }[]>`
      select b.id, b.sf_lead_id_requested, b.sf_lead_id, b.sf_lead_status,
             (select count(*)::int from app.jobs j where j.kind = 'sf_lead_create' and j.booking_id = b.id) as jobs
      from app.bookings b`;
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(ids.none)).toMatchObject({ sf_lead_id_requested: LEAD18, sf_lead_id: null, sf_lead_status: null, jobs: 0 });
    expect(byId.get(ids.off)).toMatchObject({ sf_lead_id_requested: LEAD18, sf_lead_id: null, sf_lead_status: null, jobs: 0 });
    expect(byId.get(ids.on)).toMatchObject({ sf_lead_id_requested: LEAD18, sf_lead_id: null, sf_lead_status: "pending", jobs: 1 });
  });
});
