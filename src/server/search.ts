import "server-only";
import type { Tx } from "@/server/db/client";
import { can, type Role } from "@/lib/permissions";
import { escapeLike, PAGES_LIMIT, PEOPLE_LIMIT, type SearchPage, type SearchPerson, type SearchResponse } from "@/lib/search";

export type SearchViewer = { id: string; role: Role };

/**
 * SQL condition: the booking page `et` (alias of app.event_types) is on the viewer's Booking
 * pages list. Admins: their own pages and every team page. Everyone else: pages they own, team
 * pages they host, and pages of teams where they have an active membership or are a team admin.
 * It must match the list in src/app/(app)/event-types/page.tsx (plan Task I5 checks this after
 * the launch-permissions merge). Run it in the viewer's RLS transaction.
 */
export function bookingPagesVisibleTo(tx: Tx, viewer: SearchViewer) {
  if (can(viewer.role, "pages.manage_all")) {
    return tx`(et.owner_user_id = ${viewer.id} or et.team_id is not null)`;
  }
  return tx`(
    et.owner_user_id = ${viewer.id}
    or exists (
      select 1 from app.event_type_hosts h
      join app.team_members m on m.id = h.team_member_id
      where h.event_type_id = et.id and m.user_id = ${viewer.id}
    )
    or exists (select 1 from app.team_members m where m.team_id = et.team_id and m.user_id = ${viewer.id} and m.status = 'active')
    or exists (select 1 from app.team_admins a where a.team_id = et.team_id and a.user_id = ${viewer.id})
  )`;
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
  const rows = await tx<{ id: string; name: string; slug: string; team_name: string | null; team_slug: string | null; owner_slug: string | null }[]>`
    select et.id, et.name, et.slug, t.name as team_name, t.slug as team_slug, u.slug as owner_slug
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    where et.parent_event_type_id is null
      and (et.name ilike ${like} or et.slug ilike ${like})
      and ${bookingPagesVisibleTo(tx, viewer)}
    order by et.name, t.name nulls first, et.id
    limit ${PAGES_LIMIT}
  `;
  const pages: SearchPage[] = rows.map((r) => ({
    id: r.id,
    name: r.name,
    publicPath: r.team_slug ? `/t/${r.team_slug}/${r.slug}` : `/${r.owner_slug}/${r.slug}`,
    teamName: r.team_name,
  }));
  return {
    people: people.map((p) => ({ id: p.id, name: p.name, email: p.email, role: p.role, active: p.active })),
    pages,
  };
}
