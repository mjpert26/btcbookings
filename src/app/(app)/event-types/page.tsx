import type { Metadata } from "next";
import Link from "next/link";
import { requireUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge } from "@/components/ui/Badge";
import { ButtonLink } from "@/components/ui/Button";
import { EmptyState } from "@/components/ui/EmptyState";
import { Notice } from "@/components/ui/Toast";
import { CopyButton } from "@/components/app/CopyButton";
import { formatMinutes, LOCATION_LABELS } from "@/lib/format";
import { PAGES_ADMIN_ONLY } from "@/lib/event-types";
import { can } from "@/lib/permissions";
import { teamVisibleTo } from "@/server/teams/access";
import { ADMINS_ONLY_NOTICE } from "./_access";

export const metadata: Metadata = { title: "Event types" };

type Row = {
  id: string;
  name: string;
  slug: string;
  language: string;
  parent_event_type_id: string | null;
  is_active: boolean;
  is_listed: boolean;
  durations: number[];
  location_type: string;
  scheduling_mode: string;
  team_id: string | null;
  team_name: string | null;
  team_slug: string | null;
  owner_user_id: string | null;
  owner_name: string | null;
  owner_slug: string | null;
  upcoming: number;
  /**
   * Whether `upcoming` counts every booking of the page. RLS lets a plain team member read only
   * the bookings they host, so on their team's pages the count is of their own bookings.
   */
  upcoming_all: boolean;
};

/**
 * A booking page card. Admins (manage) open the editor from it. Everyone else (managers, agents
 * and team admins) sees the same card without links into the editor, with copy buttons for the
 * English page and, while it is on, its Spanish variant. A variant that is off is marked Off:
 * its public address shows a not found page until it is turned on.
 */
function EventTypeCard({ et, variants, publicPath, manage }: { et: Row; variants: Row[]; publicPath: string; manage: boolean }) {
  const spanish = variants.find((v) => v.language === "es" && v.is_active);
  return (
    <li
      className={`group relative flex flex-col rounded-brand border border-border bg-surface shadow-sm ${manage ? "transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md" : ""}`}
    >
      <div aria-hidden="true" className={`h-1.5 rounded-t-brand ${et.is_active ? "bg-gradient-to-r from-primary to-sky" : "bg-border"}`} />
      <div className="flex flex-1 flex-col gap-3 p-5">
        <div className="flex items-start justify-between gap-2">
          <h3 className="text-base font-semibold">
            {manage ? (
              <Link href={`/event-types/${et.id}`} className="after:absolute after:inset-0 hover:text-primary">
                {et.name}
              </Link>
            ) : (
              et.name
            )}
          </h3>
          <div className="flex shrink-0 flex-wrap justify-end gap-1">
            <Badge tone="primary">{et.language.toUpperCase()}</Badge>
            {variants.map((v) =>
              v.is_active ? (
                <Badge key={v.id} tone="warning">
                  {v.language.toUpperCase()}
                </Badge>
              ) : (
                <Badge key={v.id} title={`The ${v.language.toUpperCase()} variant is off and does not accept bookings.`}>
                  {`${v.language.toUpperCase()} off`}
                </Badge>
              ),
            )}
          </div>
        </div>
        <p className="text-sm text-muted">
          {et.durations.map(formatMinutes).join(" / ")} · {LOCATION_LABELS[et.location_type] ?? et.location_type}
          {et.scheduling_mode !== "individual" ? ` · ${et.scheduling_mode === "round_robin" ? "Round-robin" : "Collective"}` : ""}
        </p>
        <div className="flex flex-wrap gap-1.5">
          {et.is_active ? <Badge tone="success">Accepting bookings</Badge> : <Badge>Off</Badge>}
          {!et.is_listed ? <Badge>Unlisted</Badge> : null}
          {et.upcoming ? <Badge tone="navy">{et.upcoming_all ? `${et.upcoming} upcoming` : `${et.upcoming} upcoming with you`}</Badge> : null}
        </div>
        <p className="mt-auto truncate font-mono text-xs text-muted">{publicPath}</p>
      </div>
      <div className="relative z-10 flex flex-wrap items-center gap-2 border-t border-border px-5 py-3">
        <CopyButton text={publicPath} />
        {manage && variants.length ? (
          <Link href={`/event-types/${et.id}/variants`} className="text-sm font-semibold text-primary hover:underline">
            Variants
          </Link>
        ) : null}
        {!manage && spanish ? <CopyButton text={`${publicPath}/es`} label="Copy Spanish link" /> : null}
      </div>
    </li>
  );
}

export default async function EventTypesPage({ searchParams }: { searchParams: Promise<{ deleted?: string; notice?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  // Only admins create and change booking pages. Admins and managers see every page; agents
  // and team admins see their own pages and the pages of the teams they see on /teams (an
  // active membership or a team admin row). RLS admits all of these rows (event_types_select).
  const manage = can(user.role, "pages.manage_all");
  const readAll = can(user.role, "pages.read_all");
  const rows = await withSessionUser(user, (tx) => tx<Row[]>`
    select et.id, et.name, et.slug, et.language, et.parent_event_type_id, et.is_active, et.is_listed, et.durations,
           et.location_type, et.scheduling_mode, et.team_id, t.name as team_name, t.slug as team_slug,
           et.owner_user_id, u.name as owner_name, u.slug as owner_slug,
           (select count(*)::int from app.bookings b where b.event_type_id = et.id and b.status in ('confirmed', 'flagged') and b.start_at > now()) as upcoming,
           (${readAll}::boolean or et.owner_user_id = ${user.id} or (et.team_id is not null and app.is_team_admin(et.team_id))) as upcoming_all
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    where ${readAll ? tx`true` : tx`(et.owner_user_id = ${user.id} or (et.team_id is not null and ${teamVisibleTo(tx, user)}))`}
    order by t.name nulls first, u.name nulls first, et.name, et.language
  `);

  const parents = rows.filter((r) => !r.parent_event_type_id || !rows.some((p) => p.id === r.parent_event_type_id));
  const variantsOf = (id: string) => rows.filter((r) => r.parent_event_type_id === id);
  const mine = parents.filter((r) => !r.team_id && r.owner_user_id === user.id);
  const teamGroups = new Map<string, { name: string; slug: string; items: Row[] }>();
  for (const r of parents.filter((r) => r.team_id)) {
    const g = teamGroups.get(r.team_id!) ?? { name: r.team_name ?? "", slug: r.team_slug ?? "", items: [] };
    g.items.push(r);
    teamGroups.set(r.team_id!, g);
  }
  // Other users' personal pages (admins and managers), by owner.
  const ownerGroups = new Map<string, { name: string; slug: string; items: Row[] }>();
  for (const r of parents.filter((r) => !r.team_id && r.owner_user_id && r.owner_user_id !== user.id)) {
    const g = ownerGroups.get(r.owner_user_id!) ?? { name: r.owner_name ?? "", slug: r.owner_slug ?? "", items: [] };
    g.items.push(r);
    ownerGroups.set(r.owner_user_id!, g);
  }

  return (
    <>
      <PageHeader
        title="Event types"
        description={
          manage
            ? "Your booking pages, team pages and other users' pages. Only admins create and change booking pages."
            : readAll
              ? "Every booking page, by team and owner. Copy a link to share a page; only admins create and change booking pages."
              : "Your booking pages and the pages of the teams you are on. Copy a link to share a page; an admin makes any changes."
        }
        actions={manage ? <ButtonLink href="/event-types/new">New event type</ButtonLink> : undefined}
      />
      {sp.deleted ? (
        <Notice tone="success" className="mb-6">
          Event type deleted.
        </Notice>
      ) : null}
      {sp.notice === ADMINS_ONLY_NOTICE && !manage ? (
        <Notice tone="info" className="mb-6">
          {PAGES_ADMIN_ONLY} Copy a link below to share a page, and ask an admin for any changes.
        </Notice>
      ) : null}

      <section aria-labelledby="mine-h" className="mb-10">
        <h2 id="mine-h" className="mb-3 text-lg font-semibold">
          Your event types
        </h2>
        {mine.length === 0 ? (
          manage ? (
            <EmptyState title="No event types yet" description="Create your first booking page to start sharing your availability." action={<ButtonLink href="/event-types/new">Create event type</ButtonLink>} />
          ) : (
            <EmptyState title="No event types yet" description="An admin creates booking pages. Ask an admin when you need one." />
          )
        ) : (
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {mine.map((et) => (
              <EventTypeCard key={et.id} et={et} variants={variantsOf(et.id)} publicPath={`/${user.slug}/${et.slug}`} manage={manage} />
            ))}
          </ul>
        )}
      </section>

      {[...teamGroups.entries()].map(([teamId, g]) => (
        <section key={teamId} aria-labelledby={`team-${teamId}`} className="mb-10">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 id={`team-${teamId}`} className="text-lg font-semibold">
              {g.name}
            </h2>
            {manage ? (
              <ButtonLink href={`/event-types/new?team=${teamId}`} variant="ghost" size="sm">
                New team event type
              </ButtonLink>
            ) : null}
          </div>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {g.items.map((et) => (
              <EventTypeCard key={et.id} et={et} variants={variantsOf(et.id)} publicPath={`/t/${g.slug}/${et.slug}`} manage={manage} />
            ))}
          </ul>
        </section>
      ))}

      {[...ownerGroups.entries()].map(([ownerId, g]) => (
        <section key={ownerId} aria-labelledby={`owner-${ownerId}`} className="mb-10">
          <h2 id={`owner-${ownerId}`} className="mb-3 text-lg font-semibold">
            {g.name} <span className="text-sm font-normal text-muted">(personal pages)</span>
          </h2>
          <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {g.items.map((et) => (
              <EventTypeCard key={et.id} et={et} variants={variantsOf(et.id)} publicPath={`/${g.slug}/${et.slug}`} manage={manage} />
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}
