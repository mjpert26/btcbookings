import "server-only";
import { z } from "zod";
import { service, withSessionUser, type Db } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { liveFreeBusyDetailed, type LiveBusyResult } from "@/server/graph/busy";
import { LAUNCH_API_MESSAGES } from "@/server/api/errors";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import type { HardBlock, HostCheck, Reassignment, SwapCallerRole, SwapErrorCode, SwapSurface } from "@/lib/host-swap";
import { explainHostAvailability, type BusyBlock, type HostConflict } from "@/server/scheduling";
import { loadAvailability, loadEventTypeById, loadPoolHost, type LoadedEventType } from "@/server/booking/load";
import { blockedRange } from "@/server/booking/engine";
import type { LiveBusyBlock } from "@/server/booking/types";
import { presentHostCheck } from "@/server/booking/swap-rules";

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

type TargetRow = { id: string; name: string; is_active: boolean; calendar_status: string | null; team_member_id: string | null };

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
  const [t] = await db<TargetRow[]>`
    select u.id, u.name, u.is_active, cc.status::text as calendar_status, tm.id as team_member_id
    from app.users u
    left join app.calendar_connections cc on cc.user_id = u.id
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
 * Outlook event, still on the calendar of a target who was on the booking before (its delete
 * runs a minute after the swap). Every other block counts.
 */
function withoutOwnEvent(blocks: BusyBlock[], startMs: number, endMs: number): BusyBlock[] {
  const i = blocks.findIndex((b) => b.start === startMs && b.end === endMs);
  return i < 0 ? blocks : blocks.filter((_, j) => j !== i);
}

/**
 * The target's conflicts over the booking's blocked range (spec 2.2): live Outlook (cache on
 * failure, then outlook_not_verified), time off, BTC holds other than this booking, and the
 * target's own working hours. Mutates `p` (hardBlocks, conflicts, checkedLive, loaded).
 */
async function checkTarget(p: Prepared, opts: SwapOptions): Promise<void> {
  const sql = service();
  const loaded = await loadEventTypeById(sql, p.booking.event_type_id);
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
  if (liveBlocks && p.hosts.some((h) => h.user_id === to)) liveBlocks = withoutOwnEvent(liveBlocks, startMs, endMs);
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

  const p: Prepared = {
    booking,
    role,
    manager: access.manager,
    target,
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
  if (target.calendar_status !== "healthy") p.hardBlocks.push("target_no_calendar");
  if (p.hardBlocks.length || p.alreadyApplied) return p;

  await checkTarget(p, opts);
  return p;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The availability check of one target (read-only; same permission as the swap). */
export async function checkHostAvailability(actor: SwapActor, req: HostCheckRequest, opts: SwapOptions = {}): Promise<HostCheck> {
  const p = await prepare(actor, req, opts, opts.now ?? new Date());
  // The target already holds the role this check would give them.
  const hardBlocks: HardBlock[] = p.alreadyApplied ? ["target_already_host"] : p.hardBlocks;
  return presentHostCheck(
    { hardBlocks, conflicts: p.conflicts, checkedLive: p.checkedLive },
    { role: p.role, manager: p.manager, surface: actor.surface },
  );
}

/** Swaps one host. Returns the `reassignment` object of the REST answer. */
export async function swapBookingHost(actor: SwapActor, req: SwapRequest, opts: SwapOptions = {}): Promise<Reassignment> {
  void actor;
  void req;
  void opts;
  throw new Error("swapBookingHost is implemented by work package B");
}
