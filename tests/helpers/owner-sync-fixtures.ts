import { randomUUID } from "node:crypto";
import type { Sql } from "@/server/db/client";
import { executeJob } from "@/server/jobs/worker";
import type { JobHandler, JobRow } from "@/server/jobs/types";
import { enqueueOwnerSync } from "@/server/salesforce/owner-sync-jobs";
import { makeUser } from "./db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "./booking-fixtures";

/** Fixtures of the owner sync tests (work package F). */

export const LEAD = "00Q5e00000AbCdEEAV";
export const OTHER_LEAD = "00Q5e00000ZyXwVEAV";
export const NEW_OWNER_SF = "005Vy00000TpHNtIAN";
export const OLD_OWNER_SF = "005Vy00000TpHNuIAN";

export async function ownerSyncSwitch(sql: Sql, value: "on" | "off" = "on"): Promise<void> {
  await sql`
    insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, ${value})
    on conflict (key) do update set value_plain = excluded.value_plain
  `;
}

export type PageSettings = {
  ownerMode?: "assigned_host" | "fixed" | "assignment_rules";
  sync?: boolean;
  leadMode?: "match_or_create" | "update_only" | "create";
  setMeetingBookedFields?: boolean;
};

export async function sfSettings(sql: Sql, eventTypeId: string, s: PageSettings = {}): Promise<void> {
  const ownerMode = s.ownerMode ?? "assigned_host";
  await sql`
    insert into app.event_type_sf_settings
      (event_type_id, create_sf_lead, lead_mode, owner_mode, owner_fixed_id, sync_owner_on_host_change, set_meeting_booked_fields)
    values (${eventTypeId}, true, ${s.leadMode ?? "match_or_create"}, ${ownerMode},
            ${ownerMode === "fixed" ? "005Vy00000TpHNtIAN" : null}, ${s.sync ?? true}, ${s.setMeetingBookedFields ?? false})
    on conflict (event_type_id) do update set
      owner_mode = excluded.owner_mode, owner_fixed_id = excluded.owner_fixed_id, lead_mode = excluded.lead_mode,
      sync_owner_on_host_change = excluded.sync_owner_on_host_change, set_meeting_booked_fields = excluded.set_meeting_booked_fields
  `;
}

export type Fixture = { eventTypeId: string; bookingId: string; host: { id: string; email: string } };

/**
 * An individual page with owner sync settings (null: no settings row) and one confirmed booking
 * tomorrow whose primary host is the page owner. `sfLeadId` defaults to LEAD.
 */
export async function ownerSyncBooking(
  sql: Sql,
  opts: {
    settings?: PageSettings | null;
    sfLeadId?: string | null;
    status?: "confirmed" | "cancelled" | "flagged";
    start?: Date;
    end?: Date;
    team?: boolean;
  } = {},
): Promise<Fixture> {
  const host = await makeUser(sql);
  const eventTypeId = opts.team ? (await makeTeamEventType(sql, { mode: "round_robin" })).eventTypeId : await makeIndividualEventType(sql, host.id);
  if (opts.settings !== null) await sfSettings(sql, eventTypeId, opts.settings ?? {});
  const start = opts.start ?? new Date(Date.now() + 86_400_000);
  const end = opts.end ?? new Date(start.getTime() + 1_800_000);
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start, end, status: opts.status });
  const sfLeadId = opts.sfLeadId === undefined ? LEAD : opts.sfLeadId;
  if (sfLeadId) await sql`update app.bookings set sf_lead_id = ${sfLeadId}, sf_lead_status = 'created' where id = ${bookingId}`;
  return { eventTypeId, bookingId, host };
}

/**
 * Moves the booking's primary host to `toUserId` the way a swap leaves the rows: the old row
 * inactive with reassigned_at, the new one active and assigned now.
 */
export async function swapPrimary(sql: Sql, bookingId: string, toUserId: string, at = new Date()): Promise<void> {
  const [b] = await sql<{ start_at: Date; end_at: Date }[]>`select start_at, end_at from app.bookings where id = ${bookingId}`;
  await sql`update app.booking_hosts set active = false, reassigned_at = ${at} where booking_id = ${bookingId} and active and role = 'primary'`;
  await sql`
    insert into app.booking_hosts (booking_id, user_id, role, blocked_range, active, assigned_at, assignment)
    values (${bookingId}, ${toUserId}, 'primary', tstzrange(${b.start_at}, ${b.end_at}), true, ${at}, 'swap')
    on conflict (booking_id, user_id) do update set active = true, reassigned_at = null, role = 'primary', assigned_at = ${at}, assignment = 'swap'
  `;
}

/** Enqueues one owner sync job on the service connection and returns its id. */
export async function ownerSyncJob(
  sql: Sql,
  bookingId: string,
  over: { trigger?: "swap" | "resync"; requestId?: string; overrideOwnerGuard?: boolean } = {},
): Promise<string> {
  const id = await enqueueOwnerSync(sql, {
    bookingId,
    trigger: over.trigger ?? "swap",
    requestId: over.requestId ?? randomUUID(),
    ...(over.overrideOwnerGuard === undefined ? {} : { overrideOwnerGuard: over.overrideOwnerGuard }),
  });
  if (!id) throw new Error("owner sync job not enqueued");
  return id;
}

/** Adds an sf_lead_create job for the booking in the given state. */
export async function leadJob(
  sql: Sql,
  bookingId: string,
  status: "pending" | "failed" | "running" | "succeeded" | "dead",
  over: { payload?: Record<string, unknown>; result?: Record<string, unknown> | null; createdAt?: Date } = {},
): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, status, booking_id, idempotency_key, result, created_at, run_at)
    values ('sf_lead_create', ${sql.json((over.payload ?? { bookingId }) as never)}, ${status}, ${bookingId}, ${`lead:${randomUUID()}`},
            ${over.result ? sql.json(over.result as never) : null}, ${over.createdAt ?? new Date()},
            ${status === "failed" ? new Date(Date.now() + 600_000) : new Date()})
    returning id
  `;
  return j.id;
}

/** Claims one job like the worker (attempts + 1, running) and executes it. */
export async function runJob(sql: Sql, handlers: Record<string, JobHandler>, jobId: string): Promise<string> {
  const [job] = await sql<JobRow[]>`
    update app.jobs set status = 'running', attempts = attempts + 1, locked_until = now() + interval '5 minutes'
    where id = ${jobId}
    returning id, kind, payload, attempts, max_attempts, idempotency_key, booking_id, team_id
  `;
  return executeJob(sql, handlers, job);
}

export type JobState = {
  status: string;
  attempts: number;
  result: Record<string, unknown> | null;
  last_error: string | null;
  run_at: Date;
};

export async function jobState(sql: Sql, jobId: string): Promise<JobState> {
  const [j] = await sql<JobState[]>`select status::text as status, attempts, result, last_error, run_at from app.jobs where id = ${jobId}`;
  return j;
}

export async function ownerAuditEntries(sql: Sql, bookingId: string): Promise<{ actor_user_id: string | null; via: string; after: Record<string, unknown> }[]> {
  return sql`
    select actor_user_id, via, after from app.audit_log
    where action = 'booking.salesforce_owner' and entity_type = 'booking' and entity_id = ${bookingId}
    order by created_at, id
  `;
}

/** A fetch that fails the test if anything is sent. */
export function noFetch(): { fetch: typeof fetch; calls: number } {
  const state = { calls: 0, fetch: undefined as unknown as typeof fetch };
  state.fetch = (async () => {
    state.calls++;
    throw new Error("n8n must not be called");
  }) as unknown as typeof fetch;
  return state;
}

export type N8nCall = { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string };

/**
 * A fake n8n Lead Actions endpoint. `answer` gets each request body and returns the HTTP status
 * and body to send (an Error is thrown as a network failure).
 */
export function fakeN8n(answer: (body: Record<string, unknown>, n: number) => { status?: number; body: unknown } | Error) {
  const calls: N8nCall[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const raw = String(init.body);
    const body = JSON.parse(raw) as Record<string, unknown>;
    calls.push({ url, headers: init.headers as Record<string, string>, body, raw });
    const out = answer(body, calls.length);
    if (out instanceof Error) throw out;
    return new Response(typeof out.body === "string" ? out.body : JSON.stringify(out.body), {
      status: out.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
}

/** A change_owner answer. */
export function changeOwnerAnswer(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "updated",
    action: "change_owner",
    leadId: LEAD,
    reason: null,
    error: null,
    previousOwnerId: OLD_OWNER_SF,
    ownerId: NEW_OWNER_SF,
    ownerApplied: true,
    taskMoved: 1,
    retryable: false,
    problems: [],
    replayed: false,
    ...over,
  };
}
