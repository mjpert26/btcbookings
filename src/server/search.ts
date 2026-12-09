import "server-only";
import type { Tx } from "@/server/db/client";
import { can, type Role } from "@/lib/permissions";
import { teamVisibleTo } from "@/server/teams/access";
import { bookingPageHref, escapeLike, PAGES_LIMIT, PEOPLE_LIMIT, type SearchPage, type SearchPerson, type SearchResponse } from "@/lib/search";

export type SearchViewer = { id: string; role: Role };

/**
 * SQL condition: the booking page `et` (alias of app.event_types) is visible to the viewer. The
 * Booking pages list (src/app/(app)/event-types/page.tsx) and quick search both use it, so search
 * never offers a page the list does not show and finds every page it does.
 *
 * Managers and admins (pages.read_all) see every page. Agents, team admins included, see the
 * pages they own, the shared meeting types assigned to them, and the pages of the teams they see
 * on /teams: an active membership or a team
 * admin row (teamVisibleTo()). Pending or paused members, and hosts without such a membership,
 * do not get a team's pages. RLS on app.event_types admits more (any team member), so this
 * condition, not RLS, decides. Pass the session user and run it in that user's transaction.
 */
export function bookingPagesVisibleTo(tx: Tx, viewer: SearchViewer) {
  // Personal pages merged into a shared meeting type are history: no list or search shows them.
  if (can(viewer.role, "pages.read_all")) return tx`et.merged_into_event_type_id is null`;
  return tx`(et.merged_into_event_type_id is null and (
    et.owner_user_id = ${viewer.id}
    or (et.team_id is not null and ${teamVisibleTo(tx, viewer, tx`et.team_id`)})
    or (et.owner_user_id is null and et.team_id is null and exists (
      select 1 from app.event_type_assignments a where a.event_type_id = et.id and a.user_id = ${viewer.id}
    ))
  ))`;
}

/**
 * Quick search results for the viewer, in the viewer's RLS transaction (withSessionUser). People
 * only with users.manage. Returns only what the dialog shows: no Salesforce ids, weights or
 * internal flags.
 */
export async function searchFor(tx: Tx, viewer: SearchViewer, query: string): Promise<SearchResponse> {
  const like = `%${escapeLike(query)}%`;
  const people = can(viewer.role, "users.manage")
    ? await tx<SearchPerson[]>`
        select u.id, u.name, u.email::text as email, u.role, u.is_active as active
        from app.users u
        where u.name ilike ${like} or u.email ilike ${like}
        order by u.is_active desc, u.name, u.id
        limit ${PEOPLE_LIMIT}
      `
    : [];
  // A shared meeting type links to the viewer's own address when it is assigned to them.
  const rows = await tx<{ id: string; name: string; slug: string; team_name: string | null; team_slug: string | null; owner_slug: string | null }[]>`
    select et.id, et.name, et.slug, t.name as team_name, t.slug as team_slug, coalesce(u.slug, me.slug) as owner_slug
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    left join app.users me on me.id = ${viewer.id} and et.owner_user_id is null and et.team_id is null
      and exists (select 1 from app.event_type_assignments a where a.event_type_id = et.id and a.user_id = ${viewer.id})
    where et.parent_event_type_id is null
      and (et.name ilike ${like} or et.slug ilike ${like})
      and ${bookingPagesVisibleTo(tx, viewer)}
    order by et.name, t.name nulls first, et.id
    limit ${PAGES_LIMIT}
  `;
  const pages: SearchPage[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    publicPath: r.team_slug ? `/${r.team_slug}/${r.slug}` : r.owner_slug ? `/${r.owner_slug}/${r.slug}` : null,
    teamName: r.team_name,
    href: bookingPageHref(viewer.role, r.id),
  }));
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, email: p.email, role: p.role, active: p.active })),
    pages,
  };
}
