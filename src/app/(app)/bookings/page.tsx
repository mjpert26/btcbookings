import type { Metadata } from "next";
import Link from "next/link";
import { DateTime } from "luxon";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { LinkTabs } from "@/components/ui/Tabs";
import { Card } from "@/components/ui/Card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { Input, Select } from "@/components/ui/Field";
import { Button, ButtonLink } from "@/components/ui/Button";
import { formatDate, formatTime } from "@/lib/format";
import { can } from "@/lib/permissions";
import { teamVisibleTo } from "@/server/teams/access";
import { noShowFilterSchema, noShowFilterSql, type NoShowFilter } from "@/server/no-shows/summary";

export const metadata: Metadata = { title: "Bookings" };

const STATUSES = ["confirmed", "flagged", "cancelled", "rescheduled"] as const;
const PAGE_SIZE = 50;

/**
 * The No-show filter (spec 6.6). The list runs under row-level security, so rep no-shows in
 * record mode match only for managers and admins. "Rep no-show disputed" is offered to and
 * accepted from admins and managers only.
 */
const NO_SHOW_OPTIONS: { value: NoShowFilter; label: string; readAllOnly?: boolean }[] = [
  { value: "any", label: "Any no-show" },
  { value: "merchant", label: "Merchant no-show" },
  { value: "rep", label: "Rep no-show" },
  { value: "rep_disputed", label: "Rep no-show disputed", readAllOnly: true },
  { value: "none", label: "No no-show" },
];

const filterSchema = z.object({
  tab: z.enum(["upcoming", "past"]).catch("upcoming"),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().catch(undefined),
  eventType: z.string().uuid().optional().catch(undefined),
  status: z.enum(STATUSES).optional().catch(undefined),
  noShow: noShowFilterSchema.optional().catch(undefined),
  /**
   * Narrows the "rep" no-show filter to notify-mode or record-mode (shadow) rows, so the links
   * from /admin/no-shows match their counts. Admins and managers only.
   */
  repMode: z.enum(["notify", "record"]).optional().catch(undefined),
  /** The current primary host (links from /admin/no-shows). */
  host: z.string().uuid().optional().catch(undefined),
  team: z.string().uuid().optional().catch(undefined),
  page: z.coerce.number().int().min(1).max(1000).catch(1),
});

type Row = {
  id: string;
  start_at: Date;
  end_at: Date;
  status: string;
  invitee_name: string;
  invitee_email: string;
  event_type_name: string;
  language: string;
  hosts: string | null;
  /** Active no-show rows the viewer can read: "merchant", "rep:notify" or "rep:record". */
  no_shows: string[];
};

const NO_SHOW_LABELS: Record<string, string> = {
  merchant: "Merchant no-show",
  "rep:notify": "Rep no-show",
  "rep:record": "Rep no-show (shadow record)",
};

/**
 * The No-show badge next to the status. Rows come from the list query under row-level security,
 * so a record-mode rep row (shown as a shadow record) appears only for managers and admins.
 */
function NoShowBadge({ kinds }: { kinds: string[] }) {
  const labels = kinds.map((k) => NO_SHOW_LABELS[k]).filter(Boolean);
  if (!labels.length) return null;
  return (
    <Badge tone="danger" title={labels.join(", ")}>
      No-show<span className="sr-only">: {labels.join(", ")}</span>
    </Badge>
  );
}

export default async function BookingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser();
  const raw = await searchParams;
  const f = filterSchema.parse(Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v || undefined])));

  const zone = user.timezone;
  const fromAt = f.from ? DateTime.fromISO(f.from, { zone }).startOf("day").toJSDate() : null;
  const toAt = f.to ? DateTime.fromISO(f.to, { zone }).plus({ days: 1 }).startOf("day").toJSDate() : null;
  const upcoming = f.tab === "upcoming";
  const readAll = can(user.role, "pages.read_all");
  const readAllBookings = can(user.role, "bookings.read_all");
  const noShowOptions = NO_SHOW_OPTIONS.filter((o) => readAllBookings || !o.readAllOnly);
  const noShow = noShowOptions.some((o) => o.value === f.noShow) ? f.noShow : undefined;
  const repMode = readAllBookings && noShow === "rep" ? f.repMode : undefined;

  const { rows, eventTypes, total, hostName, teamName } = await withSessionUser(user, async (tx) => {
    const where = tx`
      where ${upcoming ? tx`b.end_at >= now()` : tx`b.end_at < now()`}
        ${fromAt ? tx`and b.start_at >= ${fromAt}` : tx``}
        ${toAt ? tx`and b.start_at < ${toAt}` : tx``}
        ${f.eventType ? tx`and b.event_type_id = ${f.eventType}` : tx``}
        ${f.status ? tx`and b.status = ${f.status}` : tx``}
        ${noShowFilterSql(tx, noShow)}
        ${
          repMode
            ? tx`and exists (
                select 1 from app.booking_no_shows nm
                where nm.booking_id = b.id and nm.kind = 'rep' and nm.undone_at is null and nm.mode = ${repMode}
              )`
            : tx``
        }
        ${
          f.host
            ? tx`and exists (
                select 1 from app.booking_hosts hf
                where hf.booking_id = b.id and hf.user_id = ${f.host} and hf.role = 'primary' and hf.reassigned_at is null
              )`
            : tx``
        }
        ${f.team ? tx`and exists (select 1 from app.event_types tf where tf.id = b.event_type_id and tf.team_id = ${f.team})` : tx``}
    `;
    const rows = await tx<Row[]>`
      select b.id, b.start_at, b.end_at, b.status, b.invitee_name, b.invitee_email, b.language,
             et.name as event_type_name,
             (select string_agg(u.name, ', ' order by bh.role, u.name)
                from app.booking_hosts bh join app.users u on u.id = bh.user_id
                where bh.booking_id = b.id and bh.reassigned_at is null) as hosts,
             array(select ns.kind || coalesce(':' || ns.mode, '')
                     from app.booking_no_shows ns
                    where ns.booking_id = b.id and ns.undone_at is null
                    order by ns.kind) as no_shows
      from app.bookings b
      join app.event_types et on et.id = b.event_type_id
      ${where}
      order by b.start_at ${upcoming ? tx`asc` : tx`desc`}
      limit ${PAGE_SIZE} offset ${(f.page - 1) * PAGE_SIZE}
    `;
    const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from app.bookings b ${where}`;
    // RLS lets every team member read the team's pages, whatever their membership status, so
    // for agents the filter applies the Teams rule (teamVisibleTo): their own pages, the pages
    // of teams they see on /teams, and the pages of bookings they can read, so a host who was
    // later paused can still filter their own bookings. An agent reads the bookings they host
    // and the bookings on their own pages and on pages of teams they administer (RLS,
    // can_read_booking); the last two are covered by the first two conditions, so the third
    // starts from the agent's own host rows. Managers and admins get every page.
    const eventTypes = await tx<{ id: string; name: string; language: string }[]>`
      select et.id, et.name, et.language
      from app.event_types et
      left join app.teams t on t.id = et.team_id
      where ${
        readAll
          ? tx`true`
          : tx`(
              et.owner_user_id = ${user.id}
              or (et.team_id is not null and ${teamVisibleTo(tx, user)})
              or (et.owner_user_id is null and et.team_id is null and app.is_assigned_to_event_type(et.id))
              or exists (
                select 1 from app.booking_hosts vh join app.bookings vb on vb.id = vh.booking_id
                where vh.user_id = ${user.id} and vb.event_type_id = et.id
              )
            )`
      }
      order by et.name, et.language
    `;
    // Names for the filter chips. Users and teams are readable by every signed-in user.
    const [hostName] = f.host ? await tx<{ name: string }[]>`select name from app.users where id = ${f.host}` : [];
    const [teamName] = f.team ? await tx<{ name: string }[]>`select name from app.teams where id = ${f.team}` : [];
    return { rows, eventTypes, total: n, hostName: hostName?.name ?? null, teamName: teamName?.name ?? null };
  });

  const qs = (over: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const merged = { tab: f.tab, from: f.from, to: f.to, eventType: f.eventType, status: f.status, noShow, repMode, host: f.host, team: f.team, ...over };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    return `/bookings?${p.toString()}`;
  };
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const chips = [
    repMode
      ? { key: "repMode", label: "Rep no-show mode", value: repMode === "record" ? "Shadow record" : "Notify", removeHref: qs({ repMode: undefined, page: undefined }) }
      : null,
    f.host ? { key: "host", label: "Primary host", value: hostName ?? "Unknown user", removeHref: qs({ host: undefined, page: undefined }) } : null,
    f.team ? { key: "team", label: "Team", value: teamName ?? "Unknown team", removeHref: qs({ team: undefined, page: undefined }) } : null,
  ].filter((c) => c !== null);

  return (
    <>
      <PageHeader title="Bookings" description="Meetings you host, plus bookings on booking pages and teams you manage." />
      <LinkTabs
        label="Booking time frame"
        tabs={[
          { href: qs({ tab: "upcoming", page: undefined }), label: "Upcoming", active: upcoming },
          { href: qs({ tab: "past", page: undefined }), label: "Past", active: !upcoming },
        ]}
      />

      <form method="get" action="/bookings" className="mb-4 grid grid-cols-1 gap-3 rounded-brand border border-border bg-surface p-4 sm:grid-cols-2 lg:grid-cols-3 lg:items-end 2xl:grid-cols-6" aria-label="Filter bookings">
        <input type="hidden" name="tab" value={f.tab} />
        {repMode ? <input type="hidden" name="repMode" value={repMode} /> : null}
        {f.host ? <input type="hidden" name="host" value={f.host} /> : null}
        {f.team ? <input type="hidden" name="team" value={f.team} /> : null}
        <Input label="From" type="date" name="from" defaultValue={f.from} />
        <Input label="To" type="date" name="to" defaultValue={f.to} />
        <Select
          label="Booking page"
          name="eventType"
          defaultValue={f.eventType ?? ""}
          placeholder="All booking pages"
          options={eventTypes.map((e) => ({ value: e.id, label: `${e.name}${e.language !== "en" ? ` (${e.language.toUpperCase()})` : ""}` }))}
        />
        <Select
          label="Status"
          name="status"
          defaultValue={f.status ?? ""}
          placeholder="Any status"
          options={STATUSES.map((s) => ({ value: s, label: s[0].toUpperCase() + s.slice(1) }))}
        />
        <Select label="No-show" name="noShow" defaultValue={noShow ?? ""} placeholder="All bookings" options={noShowOptions.map(({ value, label }) => ({ value, label }))} />
        <div className="flex gap-2">
          <Button type="submit" className="flex-1">
            Apply
          </Button>
          <ButtonLink href={`/bookings?tab=${f.tab}`} variant="secondary">
            Reset
          </ButtonLink>
        </div>
      </form>

      {chips.length ? (
        <ul aria-label="More filters" className="mb-4 flex flex-wrap gap-2">
          {chips.map((c) => (
            <li key={c.key} className="inline-flex items-center gap-2 rounded-full bg-surface px-3 py-1 text-sm text-ink ring-1 ring-inset ring-border">
              <span>
                {c.label}: <span className="font-semibold text-navy">{c.value}</span>
              </span>
              <Link href={c.removeHref} className="font-semibold text-primary hover:underline">
                Remove<span className="sr-only"> filter {c.label}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : null}

      {rows.length === 0 ? (
        <EmptyState title={upcoming ? "No upcoming bookings" : "No past bookings"} description="Try changing the filters, or share your booking page." />
      ) : (
        <Card>
          <Table caption={`${upcoming ? "Upcoming" : "Past"} bookings, ${total} total`}>
            <THead>
              <TR>
                <TH>When ({DateTime.now().setZone(zone).toFormat("ZZZZ")})</TH>
                <TH>Invitee</TH>
                <TH>Booking page</TH>
                <TH>Host</TH>
                <TH>Status</TH>
              </TR>
            </THead>
            <TBody>
              {rows.map((b) => (
                // The date link covers the whole row (after:inset-0), so any part of the row opens the booking.
                <TR key={b.id} className="relative cursor-pointer">
                  <TD className="whitespace-nowrap">
                    <Link href={`/bookings/${b.id}`} className="font-semibold text-primary after:absolute after:inset-0 after:content-[''] hover:underline">
                      {formatDate(b.start_at, zone)}
                    </Link>
                    <div className="text-muted">
                      {formatTime(b.start_at, zone)} – {formatTime(b.end_at, zone)}
                    </div>
                  </TD>
                  <TD>
                    <div className="font-medium text-navy">{b.invitee_name}</div>
                    <div className="text-muted">{b.invitee_email}</div>
                  </TD>
                  <TD>
                    {b.event_type_name}
                    {b.language !== "en" ? <span className="ml-1 text-xs font-semibold text-muted">({b.language.toUpperCase()})</span> : null}
                  </TD>
                  <TD>{b.hosts ?? "—"}</TD>
                  <TD>
                    <span className="flex flex-wrap items-center gap-1">
                      <StatusBadge status={b.status} />
                      <NoShowBadge kinds={b.no_shows} />
                    </span>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
          {pages > 1 ? (
            <nav aria-label="Pagination" className="flex items-center justify-between border-t border-border px-4 py-3 text-sm">
              <span className="text-muted">
                Page {f.page} of {pages}
              </span>
              <span className="flex gap-2">
                {f.page > 1 ? (
                  <ButtonLink href={qs({ page: String(f.page - 1) })} variant="secondary" size="sm">
                    Previous
                  </ButtonLink>
                ) : null}
                {f.page < pages ? (
                  <ButtonLink href={qs({ page: String(f.page + 1) })} variant="secondary" size="sm">
                    Next
                  </ButtonLink>
                ) : null}
              </span>
            </nav>
          ) : null}
        </Card>
      )}
    </>
  );
}
