import "server-only";
import { withUser, type Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { IMPORT_SOURCE } from "@/server/import/calendly/map";

/**
 * Go-live controls for imported booking pages. Imported event types start inactive; an admin
 * activates the ones that were active in Calendly (import_meta.active) per rep, per team or
 * all at once, and can pause them again. Team pages whose Calendly hosts could not be matched
 * (import_meta.needsHosts) wait until hosts are assigned. Going live for everything at once
 * skips pages that no host with a healthy Outlook connection could take, because such pages
 * offer no times; per rep and per team, those pages go live and are reported. Going live records
 * import_meta.released_at; until then only admins can activate a page (trigger
 * event_types_guard_imported). Runs as the signed-in admin under RLS and audits every change
 * in the same transaction.
 *
 * Personal pages merged into a shared meeting type (migration 20261209140100) are not taken
 * live themselves: their owner's assignment to the meeting type is. An assignment counts as an
 * imported page that was active in Calendly when import_ready is set; going live for a rep or for
 * everyone turns it on, pausing turns it off. The meeting type itself stays as it is.
 */

export type Actor = { id: string };

export type CutoverScope = { kind: "all" } | { kind: "team"; teamId: string } | { kind: "user"; userId: string };

export type ImportedPagesRow = {
  kind: "team" | "user";
  id: string;
  name: string;
  slug: string;
  /** Pages that were active in Calendly and are not live here yet. */
  ready: number;
  /** Team pages that cannot go live until hosts are assigned. */
  needsHosts: number;
  live: number;
  /** Hosts with a healthy Outlook connection, and all hosts. */
  connected: number;
  hosts: number;
  /** Ready pages without a connected host (hostConnected). "Take everything live" skips them. */
  readyNotConnected: number;
};

export type GoLiveResult = {
  /** Pages taken live. */
  live: number;
  /** Scope "all" only: ready pages left inactive because no host is connected, by page kind. */
  skipped: { personal: number; team: number };
  /** Rep or team scope: pages taken live although no host is connected. They offer no times yet. */
  liveWithoutCalendar: number;
};

export class CutoverForbiddenError extends Error {
  constructor() {
    super("Admin access required");
    this.name = "CutoverForbiddenError";
  }
}

async function assertAdmin(tx: Tx): Promise<void> {
  const [r] = await tx<{ ok: boolean }[]>`select app.is_admin() as ok`;
  if (!r?.ok) throw new CutoverForbiddenError();
}

/** Pages that may go live: active in Calendly, not archived, and (for team pages) with hosts to offer. */
function eligible(tx: Tx) {
  return tx`
    coalesce((et.import_meta ->> 'active')::boolean, false)
    and et.archived_at is null
    and not (
      coalesce((et.import_meta ->> 'needsHosts')::boolean, false)
      and not exists (select 1 from app.event_type_hosts h where h.event_type_id = et.id)
    )
  `;
}

/**
 * Whether the page can offer times: for a personal page its owner, for a team page at least
 * one of its hosts (every active member when it lists none), is active and has a healthy
 * Outlook connection. A collective page needs every required host in that pool connected,
 * and at least one required host. Mirrors loadPool() and the slot rules of the booking engine.
 */
function hostConnected(tx: Tx) {
  return tx`
    case when et.team_id is null then exists (
      select 1 from app.users u
      join app.calendar_connections cc on cc.user_id = u.id and cc.status = 'healthy'
      where u.id = et.owner_user_id and u.is_active
    ) when et.scheduling_mode = 'collective' then coalesce((
      select bool_and(coalesce(cc.status = 'healthy', false)) filter (where coalesce(h.is_required, true))
      from app.team_members tm
      join app.users u on u.id = tm.user_id and u.is_active
      left join app.event_type_hosts h on h.event_type_id = et.id and h.team_member_id = tm.id
      left join app.calendar_connections cc on cc.user_id = u.id
      where tm.team_id = et.team_id and tm.status = 'active'
        and (h.team_member_id is not null or not exists (select 1 from app.event_type_hosts h2 where h2.event_type_id = et.id))
    ), false) else exists (
      select 1 from app.team_members tm
      join app.users u on u.id = tm.user_id and u.is_active
      join app.calendar_connections cc on cc.user_id = u.id and cc.status = 'healthy'
      where tm.team_id = et.team_id and tm.status = 'active'
        and (
          exists (select 1 from app.event_type_hosts h where h.event_type_id = et.id and h.team_member_id = tm.id)
          or not exists (select 1 from app.event_type_hosts h where h.event_type_id = et.id)
        )
    ) end
  `;
}

export async function listImportedPages(actor: Actor): Promise<ImportedPagesRow[]> {
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    return tx<ImportedPagesRow[]>`
      with imported as (
        select et.id, et.team_id, et.owner_user_id, et.is_active, (${eligible(tx)}) as eligible,
               (${hostConnected(tx)}) as host_connected,
               coalesce((et.import_meta ->> 'needsHosts')::boolean, false)
                 and not exists (select 1 from app.event_type_hosts h where h.event_type_id = et.id) as needs_hosts
        from app.event_types et
        where et.import_source = ${IMPORT_SOURCE} and et.merged_into_event_type_id is null
      ),
      -- Assignments that stand for merged imported personal pages.
      assigned as (
        select a.user_id, a.is_active, a.import_ready,
               exists (select 1 from app.calendar_connections cc where cc.user_id = a.user_id and cc.status = 'healthy') as host_connected
        from app.event_type_assignments a
        join app.event_types et on et.id = a.event_type_id and et.merge_key is not null
      ),
      -- Hosts of a team's imported pages: their assigned hosts, or every active member when a
      -- page has no host list (it uses the whole team).
      team_hosts as (
        select distinct i.team_id, tm.user_id
        from imported i
        join app.team_members tm on tm.team_id = i.team_id and tm.status = 'active' and tm.user_id is not null
        where exists (select 1 from app.event_type_hosts h where h.event_type_id = i.id and h.team_member_id = tm.id)
           or not exists (select 1 from app.event_type_hosts h where h.event_type_id = i.id)
      )
      select 'team' as kind, t.id, t.name, t.slug,
             count(*) filter (where i.eligible and not i.is_active)::int as ready,
             count(*) filter (where i.needs_hosts)::int as "needsHosts",
             count(*) filter (where i.is_active)::int as live,
             (select count(*) from team_hosts th
                join app.calendar_connections cc on cc.user_id = th.user_id and cc.status = 'healthy'
              where th.team_id = t.id)::int as connected,
             (select count(*) from team_hosts th where th.team_id = t.id)::int as hosts,
             count(*) filter (where i.eligible and not i.is_active and not i.host_connected)::int as "readyNotConnected"
      from imported i join app.teams t on t.id = i.team_id
      group by t.id, t.name, t.slug
      union all
      select 'user' as kind, u.id, u.name, u.slug,
             count(*) filter (where p.eligible and not p.is_active)::int,
             0,
             count(*) filter (where p.is_active)::int,
             (case when bool_or(cc.status = 'healthy') then 1 else 0 end)::int,
             1,
             count(*) filter (where p.eligible and not p.is_active and not p.host_connected)::int
      from (
        select i.owner_user_id as user_id, i.eligible, i.is_active, i.host_connected from imported i where i.owner_user_id is not null
        union all
        select a.user_id, a.import_ready, a.is_active, a.host_connected from assigned a
      ) p
      join app.users u on u.id = p.user_id
      left join app.calendar_connections cc on cc.user_id = u.id
      group by u.id, u.name, u.slug
      order by kind, name
    `;
  });
}

/** Assignments in scope for the cutover: merged imported pages' owners (never for a team scope). */
function assignmentScope(tx: Tx, scope: CutoverScope) {
  if (scope.kind === "team") return tx`false`;
  return tx`
    exists (select 1 from app.event_types et where et.id = a.event_type_id and et.merge_key is not null)
    ${scope.kind === "user" ? tx`and a.user_id = ${scope.userId}` : tx``}
  `;
}

function scopeFilter(tx: Tx, scope: CutoverScope) {
  if (scope.kind === "team") return tx`and et.team_id = ${scope.teamId}`;
  if (scope.kind === "user") return tx`and et.owner_user_id = ${scope.userId}`;
  return tx``;
}

/**
 * Activates imported pages in scope that were active in Calendly. For scope "all", pages
 * without a connected host (hostConnected) stay inactive and are counted as skipped. For one
 * rep or team they go live and are counted in liveWithoutCalendar, so the caller can warn.
 */
export async function goLiveImportedPages(actor: Actor, scope: CutoverScope): Promise<GoLiveResult> {
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    const candidates = await tx<{ id: string; team: boolean; connected: boolean }[]>`
      select et.id, et.team_id is not null as team, (${hostConnected(tx)}) as connected
      from app.event_types et
      where et.import_source = ${IMPORT_SOURCE} and not et.is_active and et.merged_into_event_type_id is null
        and ${eligible(tx)}
        ${scopeFilter(tx, scope)}
      for update of et
    `;
    const assignmentCandidates = await tx<{ event_type_id: string; user_id: string; connected: boolean }[]>`
      select a.event_type_id, a.user_id,
             exists (
               select 1 from app.users u join app.calendar_connections cc on cc.user_id = u.id and cc.status = 'healthy'
               where u.id = a.user_id and u.is_active
             ) as connected
      from app.event_type_assignments a
      where a.import_ready and not a.is_active and ${assignmentScope(tx, scope)}
      for update of a
    `;
    const requireConnected = scope.kind === "all";
    const take = requireConnected ? candidates.filter((c) => c.connected) : candidates;
    const skipped = requireConnected ? candidates.filter((c) => !c.connected) : [];
    const rows = take.length
      ? await tx<{ id: string }[]>`
          update app.event_types et
          set is_active = true, updated_at = now(),
              import_meta = coalesce(et.import_meta, '{}'::jsonb) || jsonb_build_object('released_at', now())
          where et.id = any(${take.map((c) => c.id)}::uuid[]) and not et.is_active
          returning et.id
        `
      : [];
    const takeAssignments = requireConnected ? assignmentCandidates.filter((c) => c.connected) : assignmentCandidates;
    const skippedAssignments = requireConnected ? assignmentCandidates.filter((c) => !c.connected) : [];
    const turnedOn = takeAssignments.length
      ? await tx<{ event_type_id: string; user_id: string }[]>`
          update app.event_type_assignments a set is_active = true
          from unnest(${takeAssignments.map((c) => c.event_type_id)}::uuid[], ${takeAssignments.map((c) => c.user_id)}::uuid[]) as x(event_type_id, user_id)
          where a.event_type_id = x.event_type_id and a.user_id = x.user_id and not a.is_active
          returning a.event_type_id, a.user_id
        `
      : [];
    const result: GoLiveResult = {
      live: rows.length + turnedOn.length,
      skipped: {
        personal: skipped.filter((c) => !c.team).length + skippedAssignments.length,
        team: skipped.filter((c) => c.team).length,
      },
      liveWithoutCalendar: requireConnected ? 0 : take.filter((c) => !c.connected).length + takeAssignments.filter((c) => !c.connected).length,
    };
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: "import.calendly.go_live",
      entityType: scope.kind === "team" ? "team" : scope.kind === "user" ? "user" : "import",
      entityId: scope.kind === "team" ? scope.teamId : scope.kind === "user" ? scope.userId : null,
      after: {
        scope: scope.kind,
        eventTypeIds: rows.map((r) => r.id),
        assignments: turnedOn.map((a) => ({ eventTypeId: a.event_type_id, userId: a.user_id })),
        skippedNotConnected: skipped.length + skippedAssignments.length,
        liveWithoutCalendar: result.liveWithoutCalendar,
      },
    });
    return result;
  });
}

const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

/** Admin-facing summary of a go-live: what went live, what was skipped and why, and what offers no times yet. */
export function goLiveSummary(r: GoLiveResult): string {
  const skipped = r.skipped.personal + r.skipped.team;
  if (!r.live && !skipped) return "Nothing to take live.";
  const parts = [r.live ? `${pages(r.live)} live.` : "Nothing went live."];
  if (skipped) {
    const kinds = [r.skipped.personal ? `${r.skipped.personal} personal` : "", r.skipped.team ? `${r.skipped.team} team` : ""].filter(Boolean).join(", ");
    parts.push(`Skipped ${pages(skipped)} (${kinds}) because no host has connected Outlook. Take them live per rep or team once a host signs in.`);
  }
  if (r.liveWithoutCalendar) {
    parts.push(`Warning: ${pages(r.liveWithoutCalendar)} offer no times until a host connects Outlook.`);
  }
  return parts.join(" ");
}

/** Deactivates imported pages in scope. Returns how many were paused. */
export async function pauseImportedPages(actor: Actor, scope: CutoverScope): Promise<number> {
  return withUser(actor.id, async (tx) => {
    await assertAdmin(tx);
    // Paused pages return to the dormant state: only the cutover can take them live again.
    const rows = await tx<{ id: string }[]>`
      update app.event_types et
      set is_active = false, updated_at = now(), import_meta = coalesce(et.import_meta, '{}'::jsonb) - 'released_at'
      where et.import_source = ${IMPORT_SOURCE} and et.is_active
        ${scopeFilter(tx, scope)}
      returning et.id
    `;
    const paused = await tx<{ event_type_id: string; user_id: string }[]>`
      update app.event_type_assignments a set is_active = false
      where a.is_active and a.import_ready and ${assignmentScope(tx, scope)}
      returning a.event_type_id, a.user_id
    `;
    await writeAudit(tx, {
      actorUserId: actor.id,
      action: "import.calendly.pause",
      entityType: scope.kind === "team" ? "team" : scope.kind === "user" ? "user" : "import",
      entityId: scope.kind === "team" ? scope.teamId : scope.kind === "user" ? scope.userId : null,
      after: {
        scope: scope.kind,
        eventTypeIds: rows.map((r) => r.id),
        assignments: paused.map((a) => ({ eventTypeId: a.event_type_id, userId: a.user_id })),
      },
    });
    return rows.length + paused.length;
  });
}
