import { vi } from "vitest";
import { makeUser } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { toSalesforceId18 } from "@/lib/salesforce-id";

/**
 * Shared fixtures of the rep no-show integration tests (work package I): switch values, a team
 * page whose booking ended an hour ago with a rep, a page-team admin, a manager, an admin and
 * another agent, and n8n answers.
 */

export const HOUR = 3_600_000;
export const MINUTE = 60_000;
export const LEAD = toSalesforceId18("00QVy00000LeaAA");
export const REP_SF = toSalesforceId18("005Vy00000RepAA");
export const OTHER_SF = toSalesforceId18("005Vy00000OthAA");
export const TASK_SF = toSalesforceId18("00TVy00000TasAA");

/** Sets launch switches as Vercel values (Admin > Settings has none in these tests). */
export function setSwitches(values: { REP_NO_SHOW_MODE?: string; REP_NO_SHOW_SINCE?: string; REP_NO_SHOW_SF_TASK?: string }): void {
  for (const [key, value] of Object.entries(values)) vi.stubEnv(key, value);
  resetEnvCache();
  resetIntegrationSettingsCache();
}

/** Record or notify mode, checking meetings that ended in the last three days. */
export function setMode(mode: "off" | "record" | "notify", extra: { REP_NO_SHOW_SF_TASK?: string } = {}): void {
  setSwitches({ REP_NO_SHOW_MODE: mode, REP_NO_SHOW_SINCE: new Date(Date.now() - 72 * HOUR).toISOString(), ...extra });
}

export function resetSwitches(): void {
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
}

/** Any outbound request that a test did not inject fails loudly (never the real n8n or Slack). */
export function blockNetwork(): void {
  vi.stubGlobal("fetch", async () => {
    throw new Error("network disabled in tests");
  });
}

export function sessionOf(u: { id: string; email: string }, role: SessionUser["role"], name = "Test User", impersonator: SessionUser["impersonator"] = null): SessionUser {
  return { id: u.id, email: u.email, name, slug: u.id, role, timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: "healthy", impersonator };
}

export type RepWorld = Awaited<ReturnType<typeof repWorld>>;

/**
 * A team page and one booking of the rep that started `startH` hours from now (default 2 hours
 * ago, 30 minutes long, so the check is due 1 hour ago). The booking was made 3 days before the
 * start, the rep was assigned then, has an Outlook event and a Lead confirmed by Lead Create.
 */
export async function repWorld(sql: Sql, opts: { startH?: number; minutes?: number } = {}) {
  const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  const manager = await makeUser(sql, { role: "manager", name: "Max Manager" });
  const teamAdmin = await makeUser(sql, { name: "Tia Teamadmin" });
  const rep = await makeUser(sql, { name: "Rob Rep", timezone: "America/Chicago" });
  const other = await makeUser(sql, { name: "Olga Other" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin", name: "Intro Call" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  await sql`insert into app.team_members (team_id, user_id, email, status, source) values (${teamId}, ${rep.id}, ${rep.email}, 'active', 'manual')`;
  const start = new Date(Date.now() + (opts.startH ?? -2) * HOUR);
  const end = new Date(start.getTime() + (opts.minutes ?? 30) * MINUTE);
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    hosts: [{ userId: rep.id, graphEventId: "AAMkAD-rep-event" }],
    start,
    end,
    inviteeName: "Jane Merchant",
    inviteeEmail: "jane@merchant.example",
    inviteePhone: "+15551234567",
  });
  await sql`
    update app.bookings set created_at = ${new Date(start.getTime() - 72 * HOUR)}, sf_lead_id = ${LEAD}, sf_lead_status = 'created'
    where id = ${bookingId}
  `;
  await sql`update app.booking_hosts set assigned_at = ${new Date(start.getTime() - 72 * HOUR)} where booking_id = ${bookingId}`;
  const due = new Date(end.getTime() + 30 * MINUTE);
  return { admin, manager, teamAdmin, rep, other, eventTypeId, teamId, bookingId, start, end, due };
}

/** Another booking on the same page. */
export async function anotherBooking(
  sql: Sql,
  w: Pick<RepWorld, "eventTypeId" | "rep">,
  startH: number,
  over: { status?: "confirmed" | "cancelled" | "flagged"; minutes?: number } = {},
): Promise<string> {
  const start = new Date(Date.now() + startH * HOUR);
  const end = new Date(start.getTime() + (over.minutes ?? 30) * MINUTE);
  return makeBooking(sql, { eventTypeId: w.eventTypeId, hosts: [{ userId: w.rep.id, graphEventId: "AAMkAD-x" }], start, end, status: over.status });
}

/** A lead_status "ok" answer for the rep's Lead, with overrides. */
export function leadStatusAnswer(over: Record<string, unknown> = {}, lead: Record<string, unknown> = {}, start?: Date): Record<string, unknown> {
  return {
    status: "ok",
    action: "lead_status",
    leadId: LEAD,
    lead: {
      isDeleted: false,
      merged: false,
      isConverted: false,
      status: "Working - Contacted",
      statusDetail: "Meeting Booked",
      meetingBookedTime: start ? start.toISOString() : null,
      noShowStampedAt: null,
      lastStatusChangeAt: null,
      lastStatusDetailChangeAt: null,
      ...lead,
    },
    rep: { resolved: true, userIds: [REP_SF] },
    owner: { atStart: REP_SF, now: REP_SF },
    otherRecords: { openLeads: 0, contacts: 0 },
    changes: [],
    truncated: false,
    retryable: false,
    problems: [],
    ...over,
  };
}

export type FakeN8n = {
  fetch: typeof fetch;
  calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[];
};

/** A fetch that answers every Lead Actions request with `respond(body)` (status, JSON). */
export function fakeN8n(respond: (body: Record<string, unknown>) => { status?: number; json: unknown } | Promise<{ status?: number; json: unknown }>): FakeN8n {
  const calls: FakeN8n["calls"] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ url, body, headers: init.headers as Record<string, string> });
    const r = await respond(body);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetch: impl, calls };
}
