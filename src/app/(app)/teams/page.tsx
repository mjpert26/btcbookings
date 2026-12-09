import type { Metadata } from "next";
import Link from "next/link";
import { requireUser } from "@/server/auth/session";
import { withSessionUser } from "@/server/db/client";
import { listTeamsForViewer, seesAllTeams } from "@/server/teams/access";
import { PageHeader } from "@/components/ui/PageHeader";
import { Badge, StatusBadge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { filterArchived, showsArchived } from "@/lib/archive";

export const metadata: Metadata = { title: "Teams" };

const SOURCE_LABELS: Record<string, string> = {
  manual: "Manual roster",
  salesforce_queue: "Salesforce Queue",
  queue_plus_manual: "Queue + manual",
};

export default async function TeamsPage({ searchParams }: { searchParams: Promise<{ archived?: string }> }) {
  const user = await requireUser();
  const archivedView = showsArchived(await searchParams);
  // Agents see only the teams they are an active member or team admin of; managers and admins
  // see every team (src/server/teams/access.ts). Archived teams are hidden; ?archived=1 lists only them.
  const { rows: teams, archivedCount } = filterArchived(await withSessionUser(user, (tx) => listTeamsForViewer(tx, user)), archivedView);
  const seesAll = seesAllTeams(user);

  return (
    <>
      <PageHeader title="Teams" description="Teams share booking pages and distribute meetings by round-robin or collective scheduling." />
      {archivedView ? (
        <p className="mb-6 text-sm">
          <Link href="/teams" className="font-semibold text-primary hover:underline">
            Back to teams
          </Link>
          <span className="text-muted"> · Archived teams&apos; public pages are not found. An admin restores a team from its page.</span>
        </p>
      ) : archivedCount ? (
        <p className="mb-6 text-sm">
          <Link href="/teams?archived=1" className="font-semibold text-primary hover:underline">
            Show archived ({archivedCount})
          </Link>
        </p>
      ) : null}
      {teams.length === 0 ? (
        archivedView ? (
          <EmptyState title="No archived teams" description="Archived teams appear here." />
        ) : seesAll ? (
          <EmptyState title="No teams yet" description="Admins create teams and link them to Salesforce Queues." />
        ) : (
          <EmptyState title="You are not on a team yet" description="Teams you are an active member of, or manage, appear here." />
        )
      ) : (
        <ul className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
          {teams.map((t) => {
            return (
              <li key={t.id} className="relative flex flex-col gap-3 rounded-brand border border-border bg-surface p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-primary/40 hover:shadow-md">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="text-base font-semibold">
                    <Link href={`/teams/${t.id}`} className="after:absolute after:inset-0 hover:text-primary">
                      {t.name}
                    </Link>
                  </h2>
                  <span className="flex flex-wrap justify-end gap-1.5">
                    {t.archived_at ? <Badge tone="warning">Archived</Badge> : null}
                    {t.is_team_admin ? <Badge tone="navy">You manage</Badge> : null}
                  </span>
                </div>
                {t.description ? <p className="text-sm text-muted">{t.description}</p> : null}
                <div className="mt-auto flex flex-wrap items-center gap-1.5 text-sm">
                  <Badge>{SOURCE_LABELS[t.membership_source] ?? t.membership_source}</Badge>
                  <Badge tone="primary">
                    {t.active_members} active / {t.total_members} members
                  </Badge>
                  {t.my_status ? (
                    <span className="flex items-center gap-1 text-xs text-muted">
                      You: <StatusBadge status={t.my_status} />
                    </span>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
