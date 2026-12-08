import "server-only";
import type { SessionUser } from "@/server/auth/session";
import { service, withUser } from "@/server/db/client";
import { SwapError } from "@/server/booking/swap";
import { ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";
import { SWAP_SHORT_NOTICE_MS, swapExemptFromRepNoShowCheck } from "@/lib/no-show-rules";

/**
 * Data of the Change host dialog on the booking page (spec 2.7). The swap itself and its
 * availability check are src/server/booking/swap.ts (work package B); this module only decides
 * who sees the button, whom they can pick, and the notes the dialog shows.
 *
 * Permission is always checked under the user's row-level security with
 * app.can_swap_booking_host. The Salesforce owner plan reads admin-only settings, so it runs on
 * the service connection, and only after that check (amendment 5).
 */

export type ChangeHostHost = { userId: string; name: string; role: "primary" | "collective" };
export type ChangeHostCandidate = { userId: string; name: string; teamMember: boolean };

export type ChangeHostOptions = {
  /** "impersonating": show the button disabled with the impersonation hint (A23). */
  blocked: "impersonating" | null;
  /** Active hosts, primary first. */
  hosts: ChangeHostHost[];
  /** People this user may give the booking to: the page's active team members first. */
  candidates: ChangeHostCandidate[];
};

/**
 * Null when the button does not apply: the user is not an admin or a team admin of the page's
 * team, or the booking is not live, has started or was imported from Calendly.
 */
export async function loadChangeHostOptions(user: SessionUser, bookingId: string, now: Date = new Date()): Promise<ChangeHostOptions | null> {
  return withUser(user, async (tx) => {
    const [b] = await tx<{ status: string; start_at: Date; import_source: string | null; team_id: string | null; can_swap: boolean }[]>`
      select b.status, b.start_at, b.import_source, coalesce(et.team_id, pet.team_id) as team_id,
             app.can_swap_booking_host(b.id) as can_swap
      from app.bookings b
      left join app.event_types et on et.id = b.event_type_id
      left join app.event_types pet on pet.id = et.parent_event_type_id
      where b.id = ${bookingId}
    `;
    if (!b?.can_swap) return null;
    const live = b.status === "confirmed" || b.status === "flagged";
    if (!live || b.import_source !== null || b.start_at.getTime() <= now.getTime()) return null;
    if (user.impersonator) return { blocked: "impersonating", hosts: [], candidates: [] };

    const hosts = await tx<ChangeHostHost[]>`
      select bh.user_id as "userId", u.name, bh.role::text as role
      from app.booking_hosts bh join app.users u on u.id = bh.user_id
      where bh.booking_id = ${bookingId} and bh.active and bh.reassigned_at is null
      order by (bh.role = 'primary') desc, u.name
    `;
    const candidates = await tx<ChangeHostCandidate[]>`
      select u.id as "userId", u.name,
             exists (
               select 1 from app.team_members tm
               where tm.team_id = ${b.team_id} and tm.user_id = u.id and tm.status = 'active'
             ) as "teamMember"
      from app.users u
      where u.is_active
        and u.id <> all(${hosts.map((h) => h.userId)}::uuid[])
        and app.can_swap_booking_host(${bookingId}, u.id)
      order by 3 desc, u.name, u.id
    `;
    return { blocked: null, hosts: [...hosts], candidates: [...candidates] };
  });
}

export type ChangeHostNotes = {
  newHostName: string;
  /** The swap would enqueue a Salesforce Lead owner sync ("The Salesforce Lead owner will change to ..."). */
  salesforceOwnerChange: boolean;
  /** "late": the new host is not checked for a rep no-show even without forcing (A13). */
  repNoShowExempt: "late" | null;
  /** The meeting starts in less than 15 minutes. */
  shortNotice: boolean;
};

/**
 * The notes of the dialog for one choice. Throws SwapError forbidden when the user may not give
 * the booking to that person.
 */
export async function changeHostNotes(
  user: SessionUser,
  req: { bookingId: string; fromUserId: string; toUserId: string },
  now: Date = new Date(),
): Promise<ChangeHostNotes> {
  const allowed = await withUser(user, async (tx) => {
    const [r] = await tx<{ ok: boolean }[]>`select app.can_swap_booking_host(${req.bookingId}, ${req.toUserId}) as ok`;
    return r?.ok ?? false;
  });
  if (!allowed) throw new SwapError("forbidden", "You cannot give this booking to this person.");

  const sql = service();
  const [b] = await sql<{ start_at: Date; event_type_id: string; import_source: string | null; from_role: string | null; to_name: string | null }[]>`
    select b.start_at, b.event_type_id, b.import_source,
           (select bh.role::text from app.booking_hosts bh
             where bh.booking_id = b.id and bh.user_id = ${req.fromUserId} and bh.active and bh.reassigned_at is null) as from_role,
           (select u.name from app.users u where u.id = ${req.toUserId}) as to_name
    from app.bookings b where b.id = ${req.bookingId}
  `;
  if (!b) throw new SwapError("not_found", "Booking not found.");
  const plan = await ownerSyncPlan(sql, { eventTypeId: b.event_type_id, primaryChanged: b.from_role === "primary", imported: b.import_source !== null });
  return {
    newHostName: b.to_name ?? "",
    salesforceOwnerChange: plan.status === "queued",
    repNoShowExempt: swapExemptFromRepNoShowCheck({ forced: false, now, startAt: b.start_at }) ? "late" : null,
    shortNotice: b.start_at.getTime() - now.getTime() < SWAP_SHORT_NOTICE_MS,
  };
}
