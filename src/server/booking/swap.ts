import "server-only";
import { outlookOrgConnectionOn } from "@/server/graph/org-access";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { service, withSessionUser, type Db, type Tx } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { liveFreeBusyDetailed, type LiveBusyResult } from "@/server/graph/busy";
import { LAUNCH_API_MESSAGES } from "@/server/api/errors";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import {
  collapseConflictCodes,
  MCP_CANNOT_FORCE_MESSAGE,
  type AppliedSwap,
  type HardBlock,
  type HostCheck,
  type Reassignment,
  type SalesforceOwnerEnqueue,
  type SwapCallerRole,
  type SwapErrorCode,
  type SwapSurface,
} from "@/lib/host-swap";
import { swapExemptFromRepNoShowCheck } from "@/lib/no-show-rules";
import { explainHostAvailability, type BusyBlock, type HostConflict } from "@/server/scheduling";
import { loadAvailability, loadEventTypeForBooking, loadPoolHost, type LoadedEventType } from "@/server/booking/load";
import { blockedRange, EXCLUSION_VIOLATION, insertBookingHosts, lockAssignment, pgCode, recordRoundRobin } from "@/server/booking/engine";
import { clearOldTeamsLink, enqueueHostSwapped } from "@/server/booking/side-effects";
import { forcedSwapAdminText, selfAssignAdminText } from "@/server/slack/swap-admin-text";
import { env } from "@/server/env";
import { hostNames, writeAdminOnlyAudit, writeBookingAudit } from "@/server/booking/audit";
import type { LiveBusyBlock } from "@/server/booking/types";
import { loadTimeOffRanges } from "@/server/time-off";
import { enqueueOwnerSyncForSwap, ownerSyncJobKey, ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";
import { firstHardBlock, forceReason, presentHostCheck } from "@/server/booking/swap-rules";
import { apiIdempotencyKey } from "@/server/api/idempotency";

/**
 * Host swap service (spec 2.1 to 2.5). Work package B implements checkHostAvailability and
 * swapBookingHost here; the exported names, types and signatures below are the contract the web
 * dialog (work package C), the REST routes and the MCP tools use.
 *
 * - The permission check runs under the caller's row-level security (app.can_swap_booking_host);
 *   the swap itself runs in one service transaction that re-checks app.swap_host_role after its
 *   locks.
 * - Web callers wrap the call in audited(fn, user) after assertNotImpersonating(user); REST and
 *   MCP callers wrap it in inCallerContext(caller, fn).
 * - Refusals throw SwapError with a code of SWAP_ERROR_STATUS (src/lib/host-swap.ts);
 *   host_unavailable carries HostUnavailableDetails.
 */

/** Who asks, and on which surface (MCP can never force). */
export type SwapActor = { user: SessionUser; surface: SwapSurface };

export type HostCheckRequest = {
  bookingId: string;
  toUserId: string;
  /** Required when the booking has more than one active host (from_required otherwise). */
  fromUserId?: string | null;
};

export type SwapRequest = HostCheckRequest & {
  /** "Assign anyway" (web) or force: true (REST). Never on MCP. */
  force?: boolean;
  /** Required with force: 3 to 500 characters. Kept only in the admin-only booking_swap.detail entry. */
  reason?: string | null;
  /** REST and MCP: 8 to 200 characters, scoped with apiIdempotencyKey(). */
  idempotencyKey?: string | null;
};

export type SwapOptions = {
  /** Live Outlook free/busy (5-second timeout in production); tests inject a fake. */
  liveBusy?: typeof liveFreeBusyDetailed;
  now?: Date;
  /** Tests fix the swap id; otherwise a new uuid. */
  swapId?: string;
};

export class SwapError extends Error {
  constructor(
    readonly code: SwapErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SwapError";
  }
}

// ---------------------------------------------------------------------------
// Shared preparation (outside the transaction)
// ---------------------------------------------------------------------------

/** Live Outlook check of the target (spec 2.2). */
const LIVE_BUSY_TIMEOUT_MS = 5000;
const LIVE_STATUSES = new Set(["confirmed", "flagged"]);
const uuid = z.uuid();

function refuse(code: SwapErrorCode, details?: Record<string, unknown>, message?: string): SwapError {
  return new SwapError(code, message ?? LAUNCH_API_MESSAGES[code], details);
}

type BookingState = {
  id: string;
  event_type_id: string;
  status: string;
  start_at: Date;
  end_at: Date;
  import_source: string | null;
  flagged_reason: string | null;
  page_team_id: string | null;
  page_name: string;
};

type HostRow = {
  user_id: string;
  role: "primary" | "collective";
  active: boolean;
  reassigned_at: Date | null;
  graph_event_id: string | null;
};

type TargetRow = { id: string; name: string; is_active: boolean; calendar_ok: boolean; team_member_id: string | null };

/** Everything a check or a swap knows before its transaction. */
type Prepared = {
  booking: BookingState;
  /** Swap role on the booking's page, before any target check. */
  role: SwapCallerRole;
  /** app.is_manager() for the caller: managers and admins see time off and out of office with times. */
  manager: boolean;
  target: TargetRow;
  hosts: HostRow[];
  /** The host to replace, resolved once (spec 2.1 item 1). */
  from: HostRow | null;
  /** `from` was already replaced by the target in its role (spec 2.1 item 6). */
  alreadyApplied: boolean;
  hardBlocks: HardBlock[];
  /** Conflicts with times, and whether Outlook answered live; empty when not checked. */
  conflicts: HostConflict[];
  checkedLive: boolean;
  /** The page; set once the availability check ran. */
  loaded: LoadedEventType | null;
};

async function loadBookingState(db: Db, bookingId: string): Promise<BookingState | null> {
  const [b] = await db<BookingState[]>`
    select b.id, b.event_type_id, b.status::text as status, b.start_at, b.end_at, b.import_source, b.flagged_reason,
           coalesce(et.team_id, pet.team_id) as page_team_id, et.name as page_name
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    left join app.event_types pet on pet.id = et.parent_event_type_id
    where b.id = ${bookingId}
  `;
  return b ?? null;
}

/**
 * The actor's swap role on a page, ignoring the booking's state and the target: an active
 * admin, or a team admin (team_admins row, not app.is_team_admin()) of the page's team.
 */
async function pageSwapRole(db: Db, actorId: string, pageTeamId: string | null): Promise<SwapCallerRole | null> {
  const [r] = await db<{ role: SwapCallerRole | null }[]>`
    select case
      when exists (select 1 from app.users where id = ${actorId} and role = 'admin' and is_active) then 'admin'
      when exists (
        select 1 from app.team_admins ta join app.users a on a.id = ta.user_id and a.is_active
        where ta.team_id = ${pageTeamId}::uuid and ta.user_id = ${actorId}
      ) then 'team_admin'
    end as role
  `;
  return r?.role ?? null;
}

/** The target user, with their active member row on the page's team. */
async function loadTarget(db: Db, userId: string, pageTeamId: string | null): Promise<TargetRow | null> {
  const orgOn = await outlookOrgConnectionOn();
  const [t] = await db<TargetRow[]>`
    select u.id, u.name, u.is_active, app.calendar_connected(u.id, ${orgOn}) as calendar_ok, tm.id as team_member_id
    from app.users u
    left join app.team_members tm on tm.team_id = ${pageTeamId}::uuid and tm.user_id = u.id and tm.status = 'active'
    where u.id = ${userId}
    limit 1
  `;
  return t ?? null;
}

async function loadHostRows(db: Db, bookingId: string): Promise<HostRow[]> {
  return db<HostRow[]>`
    select user_id, role::text as role, active, reassigned_at, graph_event_id
    from app.booking_hosts where booking_id = ${bookingId}
    order by (role = 'primary') desc, user_id
  `;
}

/**
 * Drops one live block that matches the booking's start and end exactly: the booking's own
 * Outlook event, still on the calendar of a target who was on the booking before. Used only
 * while ownEventMayRemain holds; every other block counts.
 */
function withoutOwnEvent(blocks: BusyBlock[], startMs: number, endMs: number): BusyBlock[] {
  const i = blocks.findIndex((b) => b.start === startMs && b.end === endMs);
  return i < 0 ? blocks : blocks.filter((_, j) => j !== i);
}

/**
 * Whether a former host's own Outlook copy of the booking can still be on their calendar: the
 * job that removes it has not succeeded. A removed host's event goes with a graph_event_delete
 * job for them (a swapped primary's runs a minute after the swap; a dead one leaves the event
 * in place). A swapped collective co-host's copy goes when an upsert of the primary's event
 * enqueued at or after their removal rewrites the attendee list. Otherwise the copy is gone,
 * and a block at the booking's exact time is another meeting.
 */
async function ownEventMayRemain(db: Db, bookingId: string, former: HostRow): Promise<boolean> {
  const [r] = await db<{ remains: boolean }[]>`
    select exists (
             select 1 from app.jobs
             where booking_id = ${bookingId} and kind = 'graph_event_delete' and payload ->> 'userId' = ${former.user_id}
               and status <> 'succeeded'
           )
           or (
             ${former.role}::text = 'collective'
             and exists (
               select 1 from app.jobs
               where booking_id = ${bookingId} and kind = 'graph_event_upsert' and created_at >= ${former.reassigned_at}::timestamptz
             )
             and not exists (
               select 1 from app.jobs
               where booking_id = ${bookingId} and kind = 'graph_event_upsert' and created_at >= ${former.reassigned_at}::timestamptz
                 and status = 'succeeded'
             )
           ) as remains
  `;
  return r?.remains === true;
}

/**
 * The target's conflicts over the booking's blocked range (spec 2.2): live Outlook (cache on
 * failure, then outlook_not_verified), time off, BTC holds other than this booking, and the
 * target's own working hours. Mutates `p` (hardBlocks, conflicts, checkedLive, loaded).
 */
async function checkTarget(p: Prepared, opts: SwapOptions): Promise<void> {
  const sql = service();
  const loaded = await loadEventTypeForBooking(sql, p.booking);
  if (!loaded) throw refuse("not_found");
  p.loaded = loaded;
  const startMs = p.booking.start_at.getTime();
  const endMs = p.booking.end_at.getTime();
  const range = blockedRange(loaded, startMs, endMs);
  const to = p.target.id;

  let live: LiveBusyResult | null = null;
  try {
    live = await (opts.liveBusy ?? liveFreeBusyDetailed)([to], range.from, range.to, LIVE_BUSY_TIMEOUT_MS);
  } catch {
    live = null;
  }
  p.checkedLive = live?.source[to] === "live";
  // Without a live answer loadAvailability reads the cache itself (the app's own events left out).
  let liveBlocks = p.checkedLive ? (live?.blocks[to] ?? []) : null;
  const former = p.hosts.find((h) => h.user_id === to && !h.active);
  if (liveBlocks && former && (await ownEventMayRemain(sql, p.booking.id, former))) liveBlocks = withoutOwnEvent(liveBlocks, startMs, endMs);
  const liveBusy: Record<string, LiveBusyBlock[]> | null = liveBlocks
    ? { [to]: liveBlocks.map((b) => ({ start: new Date(b.start), end: new Date(b.end), showAs: b.showAs, isAllDay: b.isAllDay })) }
    : null;

  const poolHost = await loadPoolHost(sql, to, p.booking.page_team_id);
  if (!poolHost) {
    p.hardBlocks.push("target_inactive");
    return;
  }
  const ctx = await loadAvailability(sql, loaded, [poolHost], { from: startMs, to: endMs }, {
    liveBusy,
    excludeBookingId: p.booking.id,
    hostSchedules: true,
  });
  const explained = explainHostAvailability(
    ctx.hosts[0],
    { start: startMs, end: endMs },
    { start: range.from.getTime(), end: range.to.getTime() },
    { checkedLive: p.checkedLive },
  );
  p.hardBlocks.push(...explained.hardBlocks);
  p.conflicts = explained.conflicts;
}

/**
 * Permission, booking state, target and host resolution, then the availability check when
 * nothing blocks it. Throws SwapError for refusals that are not hard blocks: invalid_request,
 * not_found, forbidden (including an admin signed in as someone, A23) and from_required.
 */
async function prepare(actor: SwapActor, req: HostCheckRequest, opts: SwapOptions, now: Date): Promise<Prepared> {
  return prepareAuthorized(await authorize(actor, req), req, opts, now);
}

type Authorized = Pick<Prepared, "booking" | "role" | "manager" | "target">;

/** Input checks, permission (the caller's RLS, then the page role) and the target user. */
async function authorize(actor: SwapActor, req: HostCheckRequest): Promise<Authorized> {
  if (!uuid.safeParse(req.bookingId).success) throw refuse("not_found");
  if (!uuid.safeParse(req.toUserId).success) throw refuse("invalid_request", { fields: { toUserId: "Invalid UUID" } });
  if (req.fromUserId != null && !uuid.safeParse(req.fromUserId).success) {
    throw refuse("invalid_request", { fields: { fromUserId: "Invalid UUID" } });
  }
  if (actor.user.impersonator) throw refuse("forbidden", { impersonating: true }, IMPERSONATION_BLOCKED);

  // The permission check under the caller's row-level security (spec 2.3).
  const access = await withSessionUser(actor.user, async (tx) => {
    const [r] = await tx<{ readable: boolean; can_target: boolean; manager: boolean }[]>`
      select exists (select 1 from app.bookings where id = ${req.bookingId}) as readable,
             app.can_swap_booking_host(${req.bookingId}::uuid, ${req.toUserId}::uuid) as can_target,
             app.is_manager() as manager
    `;
    return r;
  });
  if (!access?.readable) throw refuse("not_found");

  const sql = service();
  const booking = await loadBookingState(sql, req.bookingId);
  if (!booking) throw refuse("not_found");
  const role = await pageSwapRole(sql, actor.user.id, booking.page_team_id);
  if (!role) throw refuse("forbidden");
  const target = await loadTarget(sql, req.toUserId, booking.page_team_id);
  if (!target) throw refuse("not_found");
  // Team admins pick active members of the page's team only (A2).
  if (role === "team_admin" && !target.team_member_id) throw refuse("forbidden");
  // app.can_swap_booking_host is false for imported bookings and inactive targets, which are
  // reported as hard blocks; any other refusal is a permission refusal.
  if (!access.can_target && !booking.import_source && target.is_active) throw refuse("forbidden");
  return { booking, role, manager: access.manager, target };
}

/** Booking state, the host to replace and, when nothing blocks it, the availability check. */
async function prepareAuthorized(auth: Authorized, req: HostCheckRequest, opts: SwapOptions, now: Date): Promise<Prepared> {
  const { booking, target } = auth;
  const sql = service();
  const p: Prepared = {
    ...auth,
    hosts: [],
    from: null,
    alreadyApplied: false,
    hardBlocks: [],
    conflicts: [],
    checkedLive: false,
    loaded: null,
  };
  if (booking.import_source) p.hardBlocks.push("imported");
  if (!LIVE_STATUSES.has(booking.status)) p.hardBlocks.push("not_live");
  if (booking.start_at.getTime() <= now.getTime()) p.hardBlocks.push("already_started");
  if (!target.is_active) p.hardBlocks.push("target_inactive");
  if (p.hardBlocks.length) return p;

  p.hosts = await loadHostRows(sql, booking.id);
  const active = p.hosts.filter((h) => h.active);
  if (req.fromUserId) {
    p.from = active.find((h) => h.user_id === req.fromUserId) ?? null;
    if (!p.from) {
      const gone = p.hosts.find((h) => h.user_id === req.fromUserId && !h.active && h.reassigned_at);
      if (gone && active.some((h) => h.user_id === target.id && h.role === gone.role)) {
        p.from = gone;
        p.alreadyApplied = true;
      } else p.hardBlocks.push("host_not_on_booking");
    }
  } else if (active.length === 1) p.from = active[0];
  else if (active.length > 1) throw refuse("from_required");
  else p.hardBlocks.push("host_not_on_booking");

  if (!p.alreadyApplied && active.some((h) => h.user_id === target.id)) p.hardBlocks.push("target_already_host");
  if (!target.calendar_ok) p.hardBlocks.push("target_no_calendar");
  if (p.hardBlocks.length || p.alreadyApplied) return p;

  await checkTarget(p, opts);
  return p;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * The request with its ids in lower case: z.uuid() accepts upper case, Postgres answers in lower
 * case, and the service compares ids as strings.
 */
function withLowerCaseIds<T extends HostCheckRequest>(req: T): T {
  const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);
  return { ...req, bookingId: lower(req.bookingId), toUserId: lower(req.toUserId), fromUserId: lower(req.fromUserId) } as T;
}

/** The availability check of one target (read-only; same permission as the swap). */
export async function checkHostAvailability(actor: SwapActor, input: HostCheckRequest, opts: SwapOptions = {}): Promise<HostCheck> {
  const req = withLowerCaseIds(input);
  const p = await prepare(actor, req, opts, opts.now ?? new Date());
  // The target already holds the role this check would give them.
  const hardBlocks: HardBlock[] = p.alreadyApplied ? ["target_already_host"] : p.hardBlocks;
  return presentHostCheck(
    { hardBlocks, conflicts: p.conflicts, checkedLive: p.checkedLive },
    { role: p.role, manager: p.manager, surface: actor.surface },
  );
}

/**
 * Swaps one host (spec 2.1 and 2.4). Outside the transaction: permission, state, the host to
 * replace and the availability check (live Outlook); a conflict refuses unless the request is
 * forced by a caller who may override every conflict. In one service transaction, after
 * lockAssignment and the booking row lock: app.swap_host_role and the state again, the host to
 * replace still active (host_changed), time off re-read, then the rows, round-robin credit, the
 * outbox jobs and the audit entries. Returns the `reassignment` object of the REST answer.
 */
export async function swapBookingHost(actor: SwapActor, input: SwapRequest, opts: SwapOptions = {}): Promise<Reassignment> {
  const req = withLowerCaseIds(input);
  const now = opts.now ?? new Date();
  const force = req.force === true;
  if (force && actor.surface === "mcp") {
    throw refuse("invalid_request", { fields: { force: "MCP cannot force a host change." } }, MCP_CANNOT_FORCE_MESSAGE);
  }
  const reason = force ? forceReason(req.reason) : null;
  if (force && !reason) throw refuse("invalid_request", { fields: { reason: "Give a reason of 3 to 500 characters to assign anyway." } });
  const key = req.idempotencyKey ?? null;
  if (key !== null && (key.length < IDEMPOTENCY_KEY_MIN || key.length > IDEMPOTENCY_KEY_MAX)) {
    throw refuse("invalid_request", { fields: { idempotencyKey: "Use 8 to 200 characters." } });
  }
  const request: StoredRequest | null = key
    ? {
        requestKey: apiIdempotencyKey(actor.user.id, key),
        actorUserId: actor.user.id,
        bookingId: req.bookingId,
        toUserId: req.toUserId,
        fromUserId: req.fromUserId ?? null,
        force,
        reason,
      }
    : null;

  const auth = await authorize(actor, req);
  // A repeat answers with the stored result even if the hosts changed since (spec 2.1 item 7).
  if (request) {
    const replay = await findReplay(service(), request);
    if (replay) return replay;
  }
  try {
    const p = await prepareAuthorized(auth, req, opts, now);
    if (!p.alreadyApplied) {
      const block = firstHardBlock(p.hardBlocks);
      if (block) throw refuse(block);
      unavailableUnlessForced(p, p.conflicts, p.role, force, actor.surface);
    }

    const sql = service();
    const loaded = p.loaded ?? (await loadEventTypeForBooking(sql, p.booking));
    if (!loaded) throw refuse("not_found");
    const swapId = opts.swapId ?? randomUUID();
    return (await sql.begin((tx) => swapInTransaction(tx, { actor, req, p, loaded, force, reason, swapId, now, request }))) as Reassignment;
  } catch (err) {
    // The same request may have committed meanwhile (two simultaneous repeats).
    if (request && err instanceof SwapError) {
      const replay = await findReplay(service(), request);
      if (replay) return replay;
    }
    throw err;
  }
}

const IDEMPOTENCY_KEY_MIN = 8;
const IDEMPOTENCY_KEY_MAX = 200;

/** What a request with an idempotency key asked for; compared with the stored swap on a repeat. */
type StoredRequest = {
  requestKey: string;
  /** The key is scoped to this caller, whose entries the lookup reads (audit_log_actor_idx). */
  actorUserId: string;
  bookingId: string;
  toUserId: string;
  fromUserId: string | null;
  force: boolean;
  reason: string | null;
};

/**
 * The swap an earlier request with the same key made, as a replay (replayed: true); throws
 * idempotency_conflict when that request differed: another booking, target or host to replace,
 * or, when the stored swap was forced, no force or another reason. A force that overrode
 * nothing was not a forced swap, so a repeat with or without it is the same request.
 */
async function findReplay(db: Db, request: StoredRequest): Promise<Reassignment | null> {
  const [e] = await db<(ReassignEntry & { entity_id: string; start_at: Date | null; event_type_id: string | null })[]>`
    select a.id, a.entity_id, a.actor_user_id, a.created_at, a.after, b.start_at, b.event_type_id
    from app.audit_log a
    left join app.bookings b on b.id = app.try_uuid(a.entity_id)
    where a.actor_user_id = ${request.actorUserId} and a.entity_type = 'booking' and a.action = 'booking.reassign'
      and a.after ->> 'requestKey' = ${request.requestKey}
    order by a.created_at, a.id
    limit 1
  `;
  if (!e?.after) return null;
  const a = e.after as {
    swapId: string;
    fromUserId: string;
    toUserId: string;
    role: "primary" | "collective";
    forced: boolean;
    overriddenConflictCodes: Reassignment["overriddenConflicts"];
    checkedLive: boolean;
  };
  let same = e.entity_id === request.bookingId && a.toUserId === request.toUserId && (!request.fromUserId || request.fromUserId === a.fromUserId);
  if (same && a.forced) {
    const [detail] = await db<{ reason: string | null }[]>`
      select after ->> 'reason' as reason from app.audit_log
      where entity_type = 'booking_swap' and entity_id = ${a.swapId} and action = 'booking_swap.detail'
      limit 1
    `;
    same = request.force && request.reason === (detail?.reason ?? null);
  }
  if (!same) throw refuse("idempotency_conflict");
  return {
    id: a.swapId,
    changed: true,
    replayed: true,
    appliedSwap: null,
    fromUserId: a.fromUserId,
    toUserId: a.toUserId,
    role: a.role,
    forced: a.forced === true,
    checkedLive: a.checkedLive === true,
    overriddenConflicts: Array.isArray(a.overriddenConflictCodes) ? a.overriddenConflictCodes : [],
    repNoShowCheckExempt: swapExemptFromRepNoShowCheck({ forced: a.forced === true, now: e.created_at, startAt: e.start_at ?? e.created_at }),
    salesforceOwner: e.event_type_id
      ? await earlierOwnerSync(db, { bookingId: e.entity_id, eventTypeId: e.event_type_id, swapId: a.swapId, role: a.role })
      : { status: "not_applicable", reason: a.role === "primary" ? "disabled" : "not_primary" },
  };
}

/** Refuses with host_unavailable unless the check is free or forced by a caller who may override it all. */
function unavailableUnlessForced(p: Prepared, conflicts: HostConflict[], role: SwapCallerRole, force: boolean, surface: SwapSurface): void {
  const check = presentHostCheck({ hardBlocks: [], conflicts, checkedLive: p.checkedLive }, { role, manager: p.manager, surface });
  if (check.free || (force && check.canForce)) return;
  throw refuse(
    "host_unavailable",
    { checkedLive: check.checkedLive, conflicts: check.conflicts, canForce: check.canForce },
    surface === "mcp" ? MCP_CANNOT_FORCE_MESSAGE : undefined,
  );
}

/** Time off read again inside the transaction replaces the time off of the earlier check. */
function withFreshTimeOff(conflicts: HostConflict[], timeOff: { start: number; end: number }[]): HostConflict[] {
  const timed = [
    ...conflicts.filter((c) => "start" in c && c.code !== "time_off"),
    ...timeOff.map((r) => ({ code: "time_off" as const, start: new Date(r.start).toISOString(), end: new Date(r.end).toISOString() })),
  ].sort((a, b) => Date.parse((a as { start: string }).start) - Date.parse((b as { start: string }).start));
  return [...timed, ...conflicts.filter((c) => !("start" in c))];
}

type SwapTx = {
  actor: SwapActor;
  req: SwapRequest;
  p: Prepared;
  loaded: LoadedEventType;
  force: boolean;
  reason: string | null;
  swapId: string;
  now: Date;
  request: StoredRequest | null;
};

async function swapInTransaction(tx: Tx, t: SwapTx): Promise<Reassignment> {
  const { actor, p, loaded, swapId, now } = t;
  const bookingId = p.booking.id;
  const to = p.target.id;
  if (t.request) {
    // Serializes repeats of one key; the lookup runs inside the locked transaction.
    await tx`select pg_advisory_xact_lock(hashtext(${`swap_request:${t.request.requestKey}`}))`;
  }
  await lockAssignment(tx, loaded);
  const [b] = await tx<{ status: string; start_at: Date; end_at: Date; import_source: string | null; flagged_reason: string | null; event_type_id: string }[]>`
    select status::text as status, start_at, end_at, import_source, flagged_reason, event_type_id
    from app.bookings where id = ${bookingId} for update
  `;
  if (!b) throw refuse("not_found");
  if (t.request) {
    const replay = await findReplay(tx, t.request);
    if (replay) return replay;
  }
  if (b.import_source) throw refuse("imported");
  if (!LIVE_STATUSES.has(b.status)) throw refuse("not_live");
  if (b.start_at.getTime() <= now.getTime()) throw refuse("already_started");
  // The role decides what may be overridden; re-checked after the locks (spec 2.3).
  const [r] = await tx<{ role: SwapCallerRole | null; target_active: boolean }[]>`
    select app.swap_host_role(${actor.user.id}, ${bookingId}, ${to}) as role,
           coalesce((select is_active from app.users where id = ${to}), false) as target_active
  `;
  if (!r.role) throw refuse(r.target_active ? "forbidden" : "target_inactive");
  const role = r.role;

  const hosts = await loadHostRows(tx, bookingId);
  const active = hosts.filter((h) => h.active);
  const from = hosts.find((h) => h.user_id === p.from?.user_id);
  if (!from) throw refuse("host_changed");
  if (!from.active && from.reassigned_at && active.some((h) => h.user_id === to && h.role === from.role)) {
    return alreadyApplied(tx, { p, from, startAt: b.start_at });
  }
  // Found already made before the locks, so the availability check never ran: the hosts changed since.
  if (p.alreadyApplied) throw refuse("host_changed");
  if (!from.active) throw refuse("host_changed");
  if (active.some((h) => h.user_id === to)) throw refuse("target_already_host");
  const orgOn = await outlookOrgConnectionOn();
  const [cal] = await tx<{ ok: boolean }[]>`select app.calendar_connected(${to}::uuid, ${orgOn}) as ok`;
  if (!cal.ok) throw refuse("target_no_calendar");

  const range = blockedRange(loaded, b.start_at.getTime(), b.end_at.getTime());
  const timeOff = (await loadTimeOffRanges(tx, [to], range.from, range.to)).get(to) ?? [];
  const conflicts = withFreshTimeOff(p.conflicts, timeOff);
  unavailableUnlessForced(p, conflicts, role, t.force, actor.surface);
  const forced = t.force && conflicts.length > 0;

  const beforeNames = await hostNames(tx, active.map((h) => h.user_id));
  const hadRow = hosts.some((h) => h.user_id === to);
  try {
    await tx.savepoint(async (sp) => {
      // The primary key is (booking_id, user_id): a target who was on the booking before gets a fresh row.
      await sp`delete from app.booking_hosts where booking_id = ${bookingId} and user_id = ${to} and not active`;
      await insertBookingHosts(
        sp,
        bookingId,
        [{ userId: to, teamMemberId: p.target.team_member_id ?? undefined, role: from.role, assignment: forced ? "swap_forced" : "swap" }],
        range,
      );
    });
  } catch (err) {
    if (pgCode(err) === EXCLUSION_VIOLATION) throw refuse("host_double_booked");
    throw err;
  }
  // reassigned_at fires the booking.reassigned webhook (one per swap).
  await tx`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${bookingId} and user_id = ${from.user_id}`;
  const primaryChanged = from.role === "primary";
  if (primaryChanged) await clearOldTeamsLink(tx, bookingId);
  if (b.status === "flagged") await tx`update app.bookings set status = 'confirmed', flagged_reason = null where id = ${bookingId}`;
  // Round-robin credit for a team member's first assignment of this booking only (A6).
  if (p.target.team_member_id && !hadRow) await recordRoundRobin(tx, p.target.team_member_id);

  const overriddenConflicts = forced ? collapseConflictCodes(conflicts) : [];
  await enqueueHostSwapped(tx, {
    bookingId,
    swapId,
    actorUserId: actor.user.id,
    from: { userId: from.user_id, role: from.role, graphEventId: from.graph_event_id },
    toUserId: to,
    startMs: b.start_at.getTime(),
    adminPost: await adminPostText(tx, { p, role, actor, forced, overriddenConflicts, fromUserId: from.user_id, startAt: b.start_at }),
    now: now.getTime(),
  });
  const salesforceOwner = await enqueueOwnerSyncForSwap(tx, {
    bookingId,
    eventTypeId: b.event_type_id,
    primaryChanged,
    imported: false,
    swapId,
  });

  await writeBookingAudit(tx, {
    action: "booking.reassign",
    bookingId,
    actorUserId: actor.user.id,
    before: { hosts: beforeNames },
    after: {
      swapId,
      manual: true,
      fromUserId: from.user_id,
      toUserId: to,
      role: from.role,
      forced,
      overriddenConflictCodes: overriddenConflicts,
      checkedLive: p.checkedLive,
      previousStatus: b.status,
      previousFlaggedReason: b.flagged_reason,
      ...(t.request ? { requestKey: t.request.requestKey } : {}),
    },
  });
  if (forced) {
    // The reason and the conflict times are for admins only (A4).
    await writeAdminOnlyAudit(tx, {
      action: "booking_swap.detail",
      entityId: swapId,
      actorUserId: actor.user.id,
      after: { bookingId, reason: t.reason, conflicts },
    });
  }

  return {
    id: swapId,
    changed: true,
    replayed: false,
    appliedSwap: null,
    fromUserId: from.user_id,
    toUserId: to,
    role: from.role,
    forced,
    checkedLive: p.checkedLive,
    overriddenConflicts,
    repNoShowCheckExempt: swapExemptFromRepNoShowCheck({ forced, now, startAt: b.start_at }),
    salesforceOwner,
  };
}

/**
 * The admin channel text of a swap (spec 9): every forced swap, and a team admin assigning the
 * booking to themselves. No invitee details and no reason. Null when no post is due.
 */
async function adminPostText(
  tx: Tx,
  input: {
    p: Prepared;
    role: SwapCallerRole;
    actor: SwapActor;
    forced: boolean;
    overriddenConflicts: ReturnType<typeof collapseConflictCodes>;
    fromUserId: string;
    startAt: Date;
  },
): Promise<string | null> {
  const selfAssigned = input.role === "team_admin" && input.p.target.id === input.actor.user.id;
  if (!input.forced && !selfAssigned) return null;
  const [fromName, toName] = await hostNames(tx, [input.fromUserId, input.p.target.id]);
  const bookingUrl = `${env().APP_BASE_URL}/bookings/${input.p.booking.id}`;
  const pageName = input.p.booking.page_name;
  if (input.forced) {
    return forcedSwapAdminText({
      pageName,
      startAt: input.startAt,
      fromName,
      toName,
      actorName: input.actor.user.name,
      overriddenConflictCodes: input.overriddenConflicts,
      bookingUrl,
    });
  }
  return selfAssignAdminText({ pageName, startAt: input.startAt, teamAdminName: input.actor.user.name, fromName, bookingUrl });
}

type ReassignEntry = { id: string; actor_user_id: string | null; created_at: Date; after: Record<string, unknown> | null };

/** The latest booking.reassign entry of the booking, as the swap that applied its current host. */
async function latestReassign(db: Db, bookingId: string): Promise<ReassignEntry | null> {
  const [e] = await db<ReassignEntry[]>`
    select id, actor_user_id, created_at, after from app.audit_log
    where entity_type = 'booking' and entity_id = ${bookingId} and action = 'booking.reassign'
    order by created_at desc, id desc
    limit 1
  `;
  return e ?? null;
}

/**
 * The Salesforce owner sync of an earlier swap, for answers that enqueue nothing: queued when
 * its job exists; otherwise the plan's reason now, or "disabled" when the plan would queue
 * today (the switch or a page setting changed since).
 */
async function earlierOwnerSync(
  db: Db,
  input: { bookingId: string; eventTypeId: string; swapId: string; role: "primary" | "collective" },
): Promise<SalesforceOwnerEnqueue> {
  if (input.role !== "primary") return { status: "not_applicable", reason: "not_primary" };
  const key = ownerSyncJobKey({ bookingId: input.bookingId, trigger: "swap", requestId: input.swapId });
  const [job] = await db<{ id: string }[]>`select id from app.jobs where kind = 'sf_lead_owner_sync' and idempotency_key = ${key}`;
  if (job) return { status: "queued", reason: null };
  const plan = await ownerSyncPlan(db, { eventTypeId: input.eventTypeId, primaryChanged: true, imported: false });
  return plan.status === "queued" ? { status: "not_applicable", reason: "disabled" } : plan;
}

/** changed: false (spec 2.1 item 6): the target already replaced `from` in that role. */
async function alreadyApplied(tx: Tx, input: { p: Prepared; from: HostRow; startAt: Date }): Promise<Reassignment> {
  const { p, from } = input;
  const entry = await latestReassign(tx, p.booking.id);
  const after = entry?.after ?? {};
  const appliedSwap: AppliedSwap | null = entry
    ? {
        id: typeof after.swapId === "string" ? after.swapId : entry.id,
        actorUserId: entry.actor_user_id,
        at: entry.created_at.toISOString(),
        forced: after.forced === true,
      }
    : null;
  const id = appliedSwap?.id ?? randomUUID();
  return {
    id,
    changed: false,
    replayed: false,
    appliedSwap,
    fromUserId: from.user_id,
    toUserId: p.target.id,
    role: from.role,
    forced: false,
    checkedLive: p.checkedLive,
    overriddenConflicts: [],
    repNoShowCheckExempt: swapExemptFromRepNoShowCheck({
      forced: appliedSwap?.forced ?? false,
      now: entry?.created_at ?? new Date(),
      startAt: input.startAt,
    }),
    salesforceOwner: await earlierOwnerSync(tx, { bookingId: p.booking.id, eventTypeId: p.booking.event_type_id, swapId: id, role: from.role }),
  };
}
