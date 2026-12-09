import { randomBytes } from "node:crypto";
import { makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import type { LiveBusyResult } from "@/server/graph/busy";
import type { BusyBlock } from "@/server/scheduling";
import type { SwapActor, SwapOptions } from "@/server/booking/swap";
import type { SwapSurface } from "@/lib/host-swap";

/**
 * Fixtures shared by the host swap integration tests (tests/integration/host-swap-*.test.ts).
 * Not a test file: vitest only collects *.test.ts.
 */

export const HOUR = 3_600_000;

export type SwapWorld = {
  admin: { id: string };
  manager: { id: string };
  teamAdmin: { id: string };
  otherTeamAdmin: { id: string };
  ann: { id: string };
  cal: { id: string };
  mia: { id: string };
  oz: { id: string };
  teamId: string;
  memberIds: Record<string, string>;
  eventTypeId: string;
  bookingId: string;
  start: Date;
  end: Date;
};

/**
 * Users, a team and one future booking.
 *
 * - admin (role admin), manager (role manager), teamAdmin (team_admins row on the team, role
 *   user), otherTeamAdmin (team admin of another team);
 * - ann: the booking's primary host (the individual page's owner on individual pages);
 * - cal: collective co-host (collective pages only);
 * - mia: an active team member who is free (the usual target);
 * - oz: an active user outside the team.
 * Everyone is open around the clock with a healthy Outlook connection unless changed.
 */
export async function swapWorld(
  sql: Sql,
  opts: { mode?: "individual" | "round_robin" | "collective"; startInHours?: number; minutes?: number; bufferBefore?: number; bufferAfter?: number; status?: string } = {},
): Promise<SwapWorld> {
  const mode = opts.mode ?? "round_robin";
  const admin = await makeHost(sql, { name: "Ada Admin" });
  const manager = await makeHost(sql, { name: "Max Manager" });
  const teamAdmin = await makeHost(sql, { name: "Tia Teamadmin" });
  const otherTeamAdmin = await makeHost(sql, { name: "Otto Otheradmin" });
  const ann = await makeHost(sql, { name: "Ann Host" });
  const cal = await makeHost(sql, { name: "Cal Cohost" });
  const mia = await makeHost(sql, { name: "Mia Member" });
  const oz = await makeHost(sql, { name: "Oz Outsider" });
  await sql`update app.users set role = 'admin' where id = ${admin.id}`;
  await sql`update app.users set role = 'manager' where id = ${manager.id}`;
  const team = await makeTeam(sql, [ann.id, cal.id, mia.id, teamAdmin.id]);
  const other = await makeTeam(sql, [otherTeamAdmin.id]);
  await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${teamAdmin.id}), (${other.id}, ${otherTeamAdmin.id})`;

  const ev =
    mode === "individual"
      ? await makeEvent(sql, { userId: ann.id }, { bufferBefore: opts.bufferBefore, bufferAfter: opts.bufferAfter })
      : await makeEvent(sql, { teamId: team.id }, { mode, bufferBefore: opts.bufferBefore, bufferAfter: opts.bufferAfter });
  const start = new Date(Math.floor((Date.now() + (opts.startInHours ?? 72) * HOUR) / 60_000) * 60_000);
  const end = new Date(start.getTime() + (opts.minutes ?? 30) * 60_000);
  const hosts =
    mode === "collective"
      ? [{ userId: ann.id, role: "primary" }, { userId: cal.id, role: "collective" }]
      : [{ userId: ann.id, role: "primary" }];
  const bookingId = await insertBooking(sql, {
    eventTypeId: ev.id,
    start,
    end,
    status: opts.status ?? "confirmed",
    bufferBefore: opts.bufferBefore ?? 0,
    bufferAfter: opts.bufferAfter ?? 0,
    hosts: hosts.map((h) => ({ ...h, teamMemberId: mode === "individual" ? null : team.memberIds[h.userId], graphEventId: `evt-${h.userId.slice(0, 8)}` })),
  });
  return { admin, manager, teamAdmin, otherTeamAdmin, ann, cal, mia, oz, teamId: team.id, memberIds: team.memberIds, eventTypeId: ev.id, bookingId, start, end };
}

/** A booking row with its hosts, blocked over the page's buffers like the engine does. */
export async function insertBooking(
  sql: Sql,
  b: {
    eventTypeId: string;
    start: Date;
    end: Date;
    status?: string;
    bufferBefore?: number;
    bufferAfter?: number;
    hosts: { userId: string; role: string; teamMemberId?: string | null; graphEventId?: string | null }[];
  },
): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_phone,
                              invitee_timezone, location_type, manage_token_hash, online_meeting_url)
    values (${b.eventTypeId}, ${b.status ?? "confirmed"}, ${b.start}, ${b.end}, 'Jane Merchant', 'jane.merchant@example.com', '+15550100',
            'America/Chicago', 'teams', ${randomBytes(32).toString("hex")}, 'https://teams.example/join/old')
    returning id
  `;
  const from = new Date(b.start.getTime() - (b.bufferBefore ?? 0) * 60_000);
  const to = new Date(b.end.getTime() + (b.bufferAfter ?? 0) * 60_000);
  for (const h of b.hosts) {
    await sql`
      insert into app.booking_hosts (booking_id, user_id, team_member_id, role, blocked_range, graph_event_id, active)
      values (${row.id}, ${h.userId}, ${h.teamMemberId ?? null}, ${h.role}, tstzrange(${from}, ${to}, '[)'), ${h.graphEventId ?? null},
              ${(b.status ?? "confirmed") !== "cancelled"})
    `;
  }
  return row.id;
}

export async function sessionUser(sql: Sql, id: string): Promise<SessionUser> {
  const u = await loadActiveUser(sql, id);
  if (!u) throw new Error(`user ${id} is not active`);
  return u;
}

export async function actorOf(sql: Sql, id: string, surface: SwapSurface = "web"): Promise<SwapActor> {
  return { user: await sessionUser(sql, id), surface };
}

/** A live Outlook answer: each user's blocks, read live. */
export function live(blocks: Record<string, BusyBlock[]> = {}): NonNullable<SwapOptions["liveBusy"]> {
  return async (userIds) => ({
    blocks: Object.fromEntries(userIds.map((id) => [id, blocks[id] ?? []])),
    source: Object.fromEntries(userIds.map((id) => [id, "live" as const])),
  });
}

/** Outlook could not be reached live: the cache was used. */
export function notLive(): NonNullable<SwapOptions["liveBusy"]> {
  return async (userIds): Promise<LiveBusyResult> => ({
    blocks: Object.fromEntries(userIds.map((id) => [id, [] as BusyBlock[]])),
    source: Object.fromEntries(userIds.map((id) => [id, "cache" as const])),
  });
}

export const busyAt = (start: Date, end: Date, showAs = "busy", isAllDay = false): BusyBlock => ({
  start: start.getTime(),
  end: end.getTime(),
  showAs,
  isAllDay,
});

export async function addTimeOff(sql: Sql, userId: string, start: Date, end: Date): Promise<void> {
  await sql`
    insert into app.time_off (user_id, starts_at, ends_at, all_day, timezone)
    values (${userId}, ${start}, ${end}, false, 'America/New_York')
  `;
}

/** Active hosts of a booking as "userId:role", primary first. */
export async function activeHosts(sql: Sql, bookingId: string): Promise<string[]> {
  const rows = await sql<{ user_id: string; role: string }[]>`
    select user_id, role from app.booking_hosts where booking_id = ${bookingId} and active order by (role = 'primary') desc, user_id
  `;
  return rows.map((r) => `${r.user_id}:${r.role}`);
}
