import type { Metadata } from "next";
import Link from "next/link";
import { requireUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { env } from "@/server/env";
import { bookingPagesVisibleTo } from "@/server/search";
import { PageHeader } from "@/components/ui/PageHeader";
import { ButtonLink } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { Icon } from "@/components/ui/icons";
import { Notice } from "@/components/ui/Toast";
import { BookingPageCard, ManagedBookingPageCard, type BookingPageCardData } from "@/components/app/BookingPageCard";
import { HashTargetFocus } from "@/components/app/HashTargetFocus";
import { PAGES_ADMIN_ONLY } from "@/lib/event-types";
import { can } from "@/lib/permissions";
import { bookingPageElementId } from "@/lib/search";
import { SMS_CHANNEL } from "@/lib/reminders";
import { filterArchived, showsArchived } from "@/lib/archive";
import { ADMINS_ONLY_NOTICE } from "./_access";

export const metadata: Metadata = { title: "Booking pages" };

type Row = {
  id: string;
  name: string;
  slug: string;
  language: string;
  parent_event_type_id: string | null;
  is_active: boolean;
  is_listed: boolean;
  /** Set on an archived page and its variants (hidden unless ?archived=1). */
  archived_at: Date | null;
  durations: number[];
  location_type: string;
  scheduling_mode: string;
  text_reminders: boolean;
  team_id: string | null;
  team_name: string | null;
  team_slug: string | null;
  owner_user_id: string | null;
  owner_name: string | null;
  owner_slug: string | null;
  /** Shared meeting types: assigned people (on first, by name), how many, how many on. */
  shared: boolean;
  people: string[] | null;
  people_total: number;
  people_on: number;
  /** Shared meeting types assigned to the viewer: the viewer's slug (their address). */
  my_slug: string | null;
  upcoming: number;
  /**
   * Whether `upcoming` counts every booking of the page. RLS lets a plain team member read only
   * the bookings they host, so on their team's pages the count is of their own bookings.
   */
  upcoming_all: boolean;
};

type Group = { key: string; heading: string; note?: string; teamId?: string; pages: BookingPageCardData[] };

const GRID = "grid grid-cols-1 gap-4 md:grid-cols-2";

/**
 * Booking pages (/event-types). Admins (pages.manage_all) manage every page: cards that open the
 * editor, New booking page and Variants. Everyone else views and copies: managers see every page
 * grouped by team and owner; agents and team admins see their own pages and the pages of the
 * teams they see on /teams, in one grid. Which pages appear is bookingPagesVisibleTo(), the rule
 * quick search uses too. `#page-<id>` (from quick search) focuses that page's card. Archived pages
 * are hidden; `?archived=1` lists only them.
 */
export default async function EventTypesPage({ searchParams }: { searchParams: Promise<{ deleted?: string; notice?: string; archived?: string }> }) {
  const user = await requireUser();
  const sp = await searchParams;
  const manage = can(user.role, "pages.manage_all");
  const readAll = can(user.role, "pages.read_all");
  const rows = await withSessionUser(user, (tx) => tx<Row[]>`
    select et.id, et.name, et.slug, et.language, et.parent_event_type_id, et.is_active, et.is_listed, et.archived_at, et.durations,
           et.location_type, et.scheduling_mode, ${SMS_CHANNEL} = any (et.merchant_reminder_channels) as text_reminders,
           et.team_id, t.name as team_name, t.slug as team_slug,
           et.owner_user_id, u.name as owner_name, u.slug as owner_slug,
           (et.owner_user_id is null and et.team_id is null) as shared,
           (select array_agg(pu.name order by a.is_active desc, pu.name) from app.event_type_assignments a join app.users pu on pu.id = a.user_id where a.event_type_id = et.id) as people,
           (select count(*)::int from app.event_type_assignments a where a.event_type_id = et.id) as people_total,
           (select count(*)::int from app.event_type_assignments a where a.event_type_id = et.id and a.is_active) as people_on,
           (select me.slug from app.event_type_assignments a join app.users me on me.id = a.user_id
             where a.event_type_id = et.id and a.user_id = ${user.id}) as my_slug,
           (select count(*)::int from app.bookings b where b.event_type_id = et.id and b.status in ('confirmed', 'flagged') and b.start_at > now()) as upcoming,
           (${readAll}::boolean or et.owner_user_id = ${user.id} or (et.team_id is not null and app.is_team_admin(et.team_id))) as upcoming_all
    from app.event_types et
    left join app.teams t on t.id = et.team_id
    left join app.users u on u.id = et.owner_user_id
    where ${bookingPagesVisibleTo(tx, user)}
    order by t.name nulls first, u.name nulls first, et.name, et.language
  `);

  const base = env().APP_BASE_URL.replace(/\/$/, "");
  const archivedView = showsArchived(sp);
  // A page is archived with its variants, so the filter applies to the family's English page.
  const { rows: parents, archivedCount } = filterArchived(
    rows.filter((r) => !r.parent_event_type_id || !rows.some((p) => p.id === r.parent_event_type_id)),
    archivedView,
  );
  const card = (r: Row): BookingPageCardData => {
    const variants = rows.filter((v) => v.parent_event_type_id === r.id);
    // A shared meeting type has an address per person: the viewer's own when it is assigned to them.
    const ownerSlug = r.team_id ? r.team_slug : r.shared ? r.my_slug : r.owner_slug;
    const publicUrl = ownerSlug ? `${base}/${ownerSlug}/${r.slug}` : null;
    return {
      id: r.id,
      name: r.name,
      teamName: r.team_id ? r.team_name : null,
      shared: r.shared ? { people: r.people ?? [], total: r.people_total, on: r.people_on } : null,
      durations: r.durations,
      locationType: r.location_type,
      schedulingMode: r.scheduling_mode,
      isActive: r.is_active,
      isListed: r.is_listed,
      textReminders: r.text_reminders,
      publicUrl,
      spanishUrl: publicUrl && variants.some((v) => v.language === "es" && v.is_active) ? `${publicUrl}/es` : null,
      variants: variants.map((v) => ({ id: v.id, language: v.language, isActive: v.is_active })),
      upcoming: r.upcoming,
      upcomingAll: r.upcoming_all,
      archived: Boolean(r.archived_at),
    };
  };

  // Yours: your personal pages and the meeting types assigned to you (with your own address).
  const mine = parents.filter((r) => (!r.team_id && r.owner_user_id === user.id) || (r.shared && r.my_slug)).map(card);
  // Every shared meeting type once, with its people (admins and managers).
  const meetingTypes = parents.filter((r) => r.shared).map(card);
  const teams = new Map<string, Group>();
  for (const r of parents.filter((r) => r.team_id)) {
    const g = teams.get(r.team_id!) ?? { key: `team-${r.team_id}`, heading: r.team_name ?? "", teamId: r.team_id!, pages: [] };
    g.pages.push(card(r));
    teams.set(r.team_id!, g);
  }
  // Other users' personal pages (admins and managers), by owner.
  const owners = new Map<string, Group>();
  for (const r of parents.filter((r) => !r.team_id && r.owner_user_id && r.owner_user_id !== user.id)) {
    const g = owners.get(r.owner_user_id!) ?? { key: `owner-${r.owner_user_id}`, heading: r.owner_name ?? "", note: "(personal pages)", pages: [] };
    g.pages.push(card(r));
    owners.set(r.owner_user_id!, g);
  }
  // Agents see few pages: one grid, their own first, each card marked Personal or with its team.
  const grouped = manage || readAll;

  return (
    <>
      <PageHeader
        title="Booking pages"
        description={
          manage
            ? "Your booking pages, team pages and other users' pages. Only admins create and change booking pages."
            : readAll
              ? "Every booking page, by team and owner. Copy a link to share a page; only admins create and change booking pages."
              : "Your booking pages and the pages of the teams you are on. Copy a link to share a page; an admin changes page settings."
        }
        actions={manage ? <ButtonLink href="/event-types/new">New booking page</ButtonLink> : undefined}
      />
      {archivedView ? (
        <p className="mb-6 text-sm">
          <Link href="/event-types" className="font-semibold text-primary hover:underline">
            Back to booking pages
          </Link>
          <span className="text-muted"> · Archived pages are off and hidden. An admin restores one from its editor.</span>
        </p>
      ) : archivedCount ? (
        <p className="mb-6 text-sm">
          <Link href="/event-types?archived=1" className="font-semibold text-primary hover:underline">
            Show archived ({archivedCount})
          </Link>
        </p>
      ) : null}
      {/* Keyed by the query, so it runs again after a navigation that only changes the query and the hash. */}
      <HashTargetFocus key={JSON.stringify(sp)} prefix={bookingPageElementId("")} />
      {sp.deleted ? (
        <Notice tone="success" className="mb-6">
          Booking page deleted.
        </Notice>
      ) : null}
      {sp.notice === ADMINS_ONLY_NOTICE && !manage ? (
        <Notice tone="info" className="mb-6">
          {PAGES_ADMIN_ONLY} Copy a link below to share a page, and ask an admin for any changes.
        </Notice>
      ) : null}

      {archivedView ? (
        parents.length === 0 ? (
          <EmptyState title="No archived booking pages" description="Archived booking pages appear here." />
        ) : (
          <section aria-labelledby="archived-h" className="mb-10">
            <h2 id="archived-h" className="mb-3 text-lg font-semibold">
              Archived booking pages
            </h2>
            <CardGrid pages={parents.map(card)} manage={manage} />
          </section>
        )
      ) : grouped ? (
        <>
          <section aria-labelledby="mine-h" className="mb-10">
            <h2 id="mine-h" className="mb-3 text-lg font-semibold">
              Your booking pages
            </h2>
            {mine.length === 0 && teams.size + owners.size + meetingTypes.length > 0 ? (
              <p className="text-sm text-muted">{manage ? "You have no booking pages of your own." : "You have no booking pages of your own. An admin creates booking pages."}</p>
            ) : mine.length === 0 ? (
              manage ? (
                <EmptyState
                  title="No booking pages yet"
                  description="Create a booking page to start sharing your availability."
                  action={<ButtonLink href="/event-types/new">Create booking page</ButtonLink>}
                />
              ) : (
                <EmptyState title="No booking pages yet" description="An admin creates booking pages. Ask an admin when you need one." />
              )
            ) : (
              <CardGrid pages={mine} manage={manage} />
            )}
          </section>
          {meetingTypes.length || manage ? (
            <section aria-labelledby="types-h" className="mb-10">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 id="types-h" className="text-lg font-semibold">
                  Meeting types{" "}
                  <span className="text-sm font-normal text-muted">(defined once, each person books at their own address)</span>
                </h2>
                {manage ? (
                  <ButtonLink href="/event-types/new?owner=shared" variant="ghost" size="sm">
                    New meeting type
                  </ButtonLink>
                ) : null}
              </div>
              {meetingTypes.length ? (
                <CardGrid pages={meetingTypes} manage={manage} />
              ) : (
                <p className="text-sm text-muted">No meeting types yet.</p>
              )}
            </section>
          ) : null}
          {[...teams.values(), ...owners.values()].map((g) => (
            <section key={g.key} aria-labelledby={`${g.key}-h`} className="mb-10">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 id={`${g.key}-h`} className="text-lg font-semibold">
                  {g.heading} {g.note ? <span className="text-sm font-normal text-muted">{g.note}</span> : null}
                </h2>
                {manage && g.teamId ? (
                  <ButtonLink href={`/event-types/new?team=${g.teamId}`} variant="ghost" size="sm">
                    New team booking page<span className="sr-only"> for {g.heading}</span>
                  </ButtonLink>
                ) : null}
              </div>
              <CardGrid pages={g.pages} manage={manage} />
            </section>
          ))}
        </>
      ) : mine.length + teams.size === 0 ? (
        <EmptyState title="No booking pages yet" description="An admin creates booking pages. Ask an admin when you need one." />
      ) : (
        <ul className={`${GRID} mb-6`}>
          {[...mine, ...[...teams.values()].flatMap((g) => g.pages)].map((p) => (
            <li key={p.id} className="flex">
              <BookingPageCard page={p} headingLevel={2} />
            </li>
          ))}
        </ul>
      )}

      {manage ? null : (
        <Card as="div" className="flex items-start gap-3 bg-primary-tint/40 px-5 py-4 text-sm text-navy">
          <Icon name="info" className="mt-0.5 text-primary" />
          <p>
            {readAll
              ? "You can view and share every page. Ask an admin to add a page or change who hosts it."
              : "You see only the teams you belong to. Ask an admin to add a page or change who hosts it."}
          </p>
        </Card>
      )}
    </>
  );
}

function CardGrid({ pages, manage }: { pages: BookingPageCardData[]; manage: boolean }) {
  return (
    <ul className={GRID}>
      {pages.map((p) => (
        <li key={p.id} className="flex">
          {manage ? <ManagedBookingPageCard page={p} /> : <BookingPageCard page={p} />}
        </li>
      ))}
    </ul>
  );
}
