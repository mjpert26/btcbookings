import "server-only";
import { z } from "zod";
import { can, type Role } from "@/lib/permissions";
import type { Tx } from "@/server/db/client";

/**
 * Which teams an employee sees on the internal Teams pages (/teams and /teams/[id]/...), and
 * whose booking pages the Booking pages list and quick search show them.
 *
 * Admins and managers (pages.read_all) see every team. Agents see only the teams where they have
 * an active membership or are a team admin; any other team is not found, so its existence is not
 * revealed. RLS lets every employee read app.teams, so the rule is applied here, in the server
 * queries and page guards. Public booking pages do not use it.
 *
 * Pass the session user: while an admin is signed in as someone, that is the person, with their
 * role. Run the queries in that user's transaction (withSessionUser).
 */

export type TeamViewer = { id: string; role: Role };

export type TeamListItem = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  membership_source: string;
  /** The viewer's own membership status on the team, if any. */
  my_status: string | null;
  is_team_admin: boolean;
  active_members: number;
  total_members: number;
  /** Set when an admin archived the team (hidden from /teams unless ?archived=1). */
  archived_at: Date | null;
};

/** Admins and managers see every team. */
export function seesAllTeams(viewer: Pick<TeamViewer, "role">): boolean {
  return can(viewer.role, "pages.read_all");
}

/**
 * SQL condition that is true when the viewer may see the team whose id is `teamId`: by default
 * `t.id`, for queries that alias app.teams as `t`. The Booking pages list and quick search pass
 * `et.team_id` (bookingPagesVisibleTo() in src/server/search.ts).
 */
export function teamVisibleTo(tx: Tx, viewer: TeamViewer, teamId = tx`t.id`) {
  if (seesAllTeams(viewer)) return tx`true`;
  return tx`(
    exists (select 1 from app.team_members vm where vm.team_id = ${teamId} and vm.user_id = ${viewer.id} and vm.status = 'active')
    or exists (select 1 from app.team_admins va where va.team_id = ${teamId} and va.user_id = ${viewer.id})
  )`;
}

/**
 * The teams the viewer sees, by name, with member counts. The counts are read under RLS: the
 * viewer can read every member row of each listed team (managers and admins all teams, agents
 * the teams they belong to or manage).
 */
export async function listTeamsForViewer(tx: Tx, viewer: TeamViewer): Promise<TeamListItem[]> {
  return tx<TeamListItem[]>`
    select t.id, t.name, t.slug, t.description, t.membership_source, t.archived_at,
           (select tm.status from app.team_members tm where tm.team_id = t.id and tm.user_id = ${viewer.id} limit 1) as my_status,
           app.is_team_admin(t.id) as is_team_admin,
           (select count(*) from app.team_members c where c.team_id = t.id and c.status = 'active')::int as active_members,
           (select count(*) from app.team_members c where c.team_id = t.id)::int as total_members
    from app.teams t
    where ${teamVisibleTo(tx, viewer)}
    order by t.name
  `;
}

/** Whether the viewer may open the team's pages. False for unknown teams and malformed ids. */
export async function canViewTeam(tx: Tx, viewer: TeamViewer, teamId: string): Promise<boolean> {
  if (!z.string().uuid().safeParse(teamId).success) return false;
  const [row] = await tx<{ ok: boolean }[]>`
    select exists (select 1 from app.teams t where t.id = ${teamId} and ${teamVisibleTo(tx, viewer)}) as ok
  `;
  return Boolean(row?.ok);
}
