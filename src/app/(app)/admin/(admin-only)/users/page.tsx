import type { Metadata } from "next";
import { outlookOrgConnectionOn } from "@/server/graph/org-access";
import { requireAdmin } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Avatar } from "@/components/ui/Avatar";
import { StatusDot } from "@/components/ui/StatusDot";
import { FilterChips } from "@/components/ui/FilterChips";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { Input } from "@/components/ui/Field";
import { Button } from "@/components/ui/Button";
import { ActionButton } from "@/components/app/ActionButton";
import { formatRelative } from "@/lib/format";
import { decideLinkRequestAction, syncHeadshotsAction } from "../../_actions/users";
import { listPendingLinkRequests } from "@/server/auth/link-requests";
import { upcomingHostedBookings } from "@/server/auth/admin";
import { salesforceUserLinks } from "@/server/salesforce/user-links";
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import { canBeImpersonated } from "@/lib/impersonation";
import {
  countUserFilters,
  matchesUserFilter,
  outlookState,
  parseUserFilter,
  parseUserSearch,
  USER_FILTER_LABEL,
  USER_FILTERS,
  userFilterParam,
  type CalendarStatus,
} from "@/lib/users-filter";
import { UserRowActions } from "./UserRowActions";

export const metadata: Metadata = { title: "Users" };

type UserRow = {
  id: string;
  name: string;
  email: string;
  role: Role;
  is_active: boolean;
  last_login_at: Date | null;
  photo_url: string | null;
  calendar: CalendarStatus;
  seeded: boolean;
};

const ROLE_TONE = { admin: "navy", manager: "primary", user: "neutral" } as const;

export default async function UsersPage({ searchParams }: { searchParams: Promise<{ q?: string | string[]; role?: string | string[] }> }) {
  const user = await requireAdmin();
  const sp = await searchParams;
  const q = parseUserSearch(sp.q);
  const filter = parseUserFilter(sp.role);
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

  const orgOn = await outlookOrgConnectionOn();
  const { users, adminCount, linkRequests, upcoming, sfLinks } = await withSessionUser(user, async (tx) => {
    const users = await tx<UserRow[]>`
      select u.id, u.name, u.email, u.role, u.is_active, u.last_login_at, u.photo_url,
             case when cc.status = 'healthy' then 'healthy'
                  when app.calendar_connected(u.id, ${orgOn}) then 'organization'
                  else cc.status::text end as calendar,
             exists (select 1 from app.admin_seeds s where s.email = u.email) as seeded
      from app.users u left join app.calendar_connections cc on cc.user_id = u.id
      ${q ? tx`where u.name ilike ${like} or u.email ilike ${like}` : tx``}
      order by u.role desc, u.name
      limit 500
    `;
    const [{ n }] = await tx<{ n: number }[]>`select count(*)::int as n from app.users where role = 'admin' and is_active`;
    const linkRequests = await listPendingLinkRequests(tx);
    const upcoming = await upcomingHostedBookings(tx, users.map((u) => u.id));
    // Salesforce User overrides (spec 3.2); admin-only under row-level security.
    const sfLinks = await salesforceUserLinks(tx, users.map((u) => u.id));
    return { users, adminCount: n, linkRequests, upcoming, sfLinks };
  });

  // The chips count the users that match the search text; the table shows the chosen chip's users.
  const rows = users.map((u) => {
    const hosting = upcoming.get(u.id) ?? 0;
    return { ...u, hosting, filterRow: { role: u.role, isActive: u.is_active, calendar: u.calendar, upcoming: hosting } };
  });
  const counts = countUserFilters(rows.map((r) => r.filterRow));
  const shown = rows.filter((r) => matchesUserFilter(r.filterRow, filter));

  return (
    <>
      <PageHeader
        title="Users"
        description="Roles, Outlook connections and access for everyone who signs in. Photos are copied from Salesforce every day."
        actions={
          <ActionButton action={syncHeadshotsAction} variant="secondary" pendingLabel="Syncing headshots…">
            Sync headshots now
          </ActionButton>
        }
      />
      {linkRequests.length ? (
        <Card className="mb-6">
          <CardHeader
            title="Sign-ins waiting for confirmation"
            description="These people signed in with a Microsoft account whose name matches an account imported from Calendly, but whose email does not. Confirm only when the imported account belongs to the person who signed in. Rejecting gives them a new, empty account at their next sign-in."
          />
          <CardBody flush>
            <Table caption={`Pending confirmations (${linkRequests.length})`} stickyActions>
              <THead>
                <TR>
                  <TH>Signed in as</TH>
                  <TH>Imported account</TH>
                  <TH>Last attempt</TH>
                  <TH>
                    <span className="sr-only">Actions</span>
                  </TH>
                </TR>
              </THead>
              <TBody>
                {linkRequests.map((r) => (
                  <TR key={r.id}>
                    <TD>
                      <div className="font-semibold text-navy">{r.name}</div>
                      <div className="text-xs text-muted">{r.email}</div>
                    </TD>
                    <TD>
                      <div className="font-semibold text-navy">{r.imported_name}</div>
                      <div className="text-xs text-muted">{r.imported_email}</div>
                      <span className="mt-1 flex flex-wrap gap-1">
                        {r.imported_role !== "user" ? <Badge tone="navy">{ROLE_LABEL[r.imported_role as keyof typeof ROLE_LABEL] ?? r.imported_role}</Badge> : null}
                        {r.team_admin_of > 0 ? <Badge tone="primary">Team admin of {r.team_admin_of}</Badge> : null}
                      </span>
                    </TD>
                    <TD className="text-muted">
                      {formatRelative(r.last_requested_at)}
                      {r.attempts > 1 ? <span className="text-xs"> ({r.attempts} attempts)</span> : null}
                    </TD>
                    <TD>
                      <span className="flex flex-wrap justify-end gap-1.5">
                        <ActionButton action={decideLinkRequestAction} hidden={{ requestId: r.id, decision: "approve" }} size="sm" variant="subtle" pendingLabel="Saving…">
                          Confirm and link
                          <span className="sr-only"> {r.email}</span>
                        </ActionButton>
                        <ActionButton action={decideLinkRequestAction} hidden={{ requestId: r.id, decision: "reject" }} size="sm" variant="secondary" pendingLabel="Saving…">
                          Not the same person
                          <span className="sr-only"> {r.email}</span>
                        </ActionButton>
                      </span>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardBody>
        </Card>
      ) : null}
      {/* The chips and the search share a row when both fit (1280 px with the sidebar); otherwise the search wraps below. */}
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <FilterChips
          label="Filter by role"
          param="role"
          basePath="/admin/users"
          params={{ q: q || null }}
          selected={userFilterParam(filter)}
          chips={USER_FILTERS.map((f) => ({ value: userFilterParam(f), label: USER_FILTER_LABEL[f], count: counts[f] }))}
        />
        <form method="get" role="search" className="flex w-full items-end gap-2 sm:w-auto">
          {filter !== "all" ? <input type="hidden" name="role" value={filter} /> : null}
          <Input label="Search users" name="q" type="search" defaultValue={q} placeholder="Name or email" wrapperClassName="w-full sm:w-64" />
          <Button type="submit" variant="secondary">
            Search
          </Button>
        </form>
      </div>
      {/* Named and focusable, so focus has somewhere to go when a role change empties the filtered list (see Menu). */}
      <Card aria-label="User list" tabIndex={-1} data-focus-fallback>
        {shown.length ? (
          <Table caption={`Users (${shown.length})`} stickyActions>
            <THead>
              <TR>
                <TH>User</TH>
                <TH>Role</TH>
                <TH>Outlook</TH>
                <TH>
                  Upcoming<span className="sr-only"> bookings</span>
                </TH>
                <TH className="whitespace-nowrap">Last sign-in</TH>
                <TH>
                  <span className="sr-only">Actions</span>
                </TH>
              </TR>
            </THead>
            <TBody>
              {shown.map((u) => {
                // adminCount counts active admins only; an inactive admin is never the last one.
                const lastAdmin = u.role === "admin" && u.is_active && adminCount <= 1;
                const outlook = outlookState(u.calendar);
                // TR sets align-top; vertical-align on the cells themselves overrides it.
                return (
                  <TR key={u.id} className="[&>td]:align-middle">
                    <TD>
                      <div className="flex items-center gap-3">
                        <Avatar name={u.name} photoUrl={u.photo_url} muted={!u.is_active} />
                        <div className="min-w-0">
                          <div className="font-semibold text-navy">
                            {u.name} {u.id === user.id ? <span className="text-xs font-normal text-muted">(you)</span> : null}
                          </div>
                          <div className="truncate text-xs text-muted">{u.email}</div>
                        </div>
                      </div>
                    </TD>
                    <TD>
                      <span className="flex flex-wrap items-center gap-1">
                        <Badge tone={ROLE_TONE[u.role]}>{ROLE_LABEL[u.role]}</Badge>
                        {!u.is_active ? <Badge tone="danger">Inactive</Badge> : null}
                        {u.seeded ? (
                          <Badge tone="primary" title="Promoted to admin on every sign-in">
                            Seeded
                          </Badge>
                        ) : null}
                        {lastAdmin ? <Badge title="At least one admin must remain">Last admin</Badge> : null}
                        {sfLinks.has(u.id) ? (
                          <Badge tone="neutral" title={`Salesforce user ${sfLinks.get(u.id)!.sfUserId}`}>
                            Salesforce user set
                          </Badge>
                        ) : null}
                      </span>
                    </TD>
                    <TD>
                      <StatusDot tone={outlook.tone} className="whitespace-nowrap">
                        {outlook.label}
                      </StatusDot>
                    </TD>
                    <TD>
                      <span className="inline-flex items-center gap-2">
                        <span className="font-semibold tabular-nums text-navy">{u.hosting}</span>
                        {u.hosting && !u.is_active ? (
                          <Badge tone="warning" title="Reassign or cancel the bookings of an inactive user.">
                            Reassign
                          </Badge>
                        ) : null}
                      </span>
                    </TD>
                    <TD className="whitespace-nowrap text-muted">{formatRelative(u.last_login_at)}</TD>
                    <TD>
                      <UserRowActions
                        user={{ id: u.id, name: u.name, role: u.role, isActive: u.is_active, upcoming: u.hosting, sfUserId: sfLinks.get(u.id)?.sfUserId ?? null }}
                        isSelf={u.id === user.id}
                        lastAdmin={lastAdmin}
                        canSignInAs={u.id !== user.id && canBeImpersonated({ role: u.role, isActive: u.is_active })}
                      />
                    </TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
        ) : (
          <p className="px-5 py-10 text-center text-sm text-muted">No users match this filter{q ? " and search" : ""}.</p>
        )}
      </Card>
      <p className="mt-3 text-xs text-muted">Demoting a seeded admin removes their seed. Emails listed in the ADMIN_EMAILS setting are promoted again at their next sign-in.</p>
    </>
  );
}
