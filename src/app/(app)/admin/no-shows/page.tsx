import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { requireCapability } from "@/server/auth/session";
import { loadNoShowReport } from "@/server/no-shows/report";
import { reportBookingsHref, type NoShowReportRow } from "@/lib/no-show-report";
import { REP_NO_SHOW_REASON_LABELS } from "@/lib/launch-reasons";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card, CardHeader } from "@/components/ui/Card";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/Table";
import { EmptyState } from "@/components/ui/EmptyState";
import { Input, Select } from "@/components/ui/Field";
import { Button, ButtonLink } from "@/components/ui/Button";

export const metadata: Metadata = { title: "No-shows" };

/**
 * The no-show report (spec 6.6): per rep, the meetings that ended in the range and what the rep
 * no-show checks and the merchant marks made of them. Admins and managers (bookings.read_all),
 * read only; the admin layout already limits /admin to them. Data is read under the viewer's
 * row-level security (src/server/no-shows/report.ts).
 */
export default async function NoShowsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireCapability("bookings.read_all");
  const raw = await searchParams;
  const input = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, (Array.isArray(v) ? v[0] : v) || undefined]));
  const { range, team, teams, report } = await loadNoShowReport(user, input);
  const showShadow = report.totals.shadow > 0;

  const href: RowHref = (row, noShow, repMode) =>
    row.repUserId ? reportBookingsHref({ from: range.from, to: range.to, host: row.repUserId, team: team?.id, noShow, repMode }) : null;

  return (
    <>
      <PageHeader
        title="No-shows"
        description="Merchant and rep no-shows per rep for meetings that ended in the date range, from the rep no-show checks and the merchant no-show marks. Read only."
      />

      <form method="get" action="/admin/no-shows" className="mb-4 grid grid-cols-1 gap-3 rounded-brand border border-border bg-surface p-4 sm:grid-cols-2 lg:grid-cols-4 lg:items-end" aria-label="Filter the no-show report">
        <Input label="From" type="date" name="from" defaultValue={range.from} />
        <Input label="To" type="date" name="to" defaultValue={range.to} />
        <Select label="Team" name="team" defaultValue={team?.id ?? ""} placeholder="All teams" options={teams.map((t) => ({ value: t.id, label: t.name }))} />
        <div className="flex gap-2">
          <Button type="submit" className="flex-1">
            Apply
          </Button>
          <ButtonLink href="/admin/no-shows" variant="secondary">
            Reset
          </ButtonLink>
        </div>
      </form>

      {report.rows.length === 0 ? (
        <EmptyState title="No meetings ended in this range" description="Try a wider date range or another team." />
      ) : (
        <Card>
          <CardHeader
            title="No-shows per rep"
            description={`${range.from} to ${range.to}${team ? `, ${team.name}` : ", all teams"}. Each meeting counts for the rep who was its primary host when it was checked.`}
          />
          <Table caption={`No-shows per rep, ${report.totals.meetingsEnded} meetings ended`}>
            <THead>
              <TR>
                <TH>Rep</TH>
                <TH className="text-right">Meetings ended</TH>
                <TH className="text-right">Evaluated</TH>
                <TH className="text-right">Rep no-shows</TH>
                {showShadow ? <TH className="text-right">Shadow records</TH> : null}
                <TH className="text-right">Rate</TH>
                <TH className="text-right">Open disputes</TH>
                <TH className="text-right">Cleared</TH>
                <TH className="text-right">Merchant no-shows</TH>
                <TH>Not evaluated</TH>
                <TH className="text-right">Cancelled after start</TH>
                <TH className="text-right">Forced or late</TH>
                <TH className="text-right">Late actions</TH>
              </TR>
            </THead>
            <TBody>
              {report.rows.map((row) => (
                <ReportRow key={row.repUserId ?? "none"} row={row} showShadow={showShadow} href={href} />
              ))}
            </TBody>
            <tfoot className="border-t border-border font-semibold">
              <ReportRow row={report.totals} showShadow={showShadow} href={() => null} />
            </tfoot>
          </Table>
        </Card>
      )}

      <div className="mt-4 max-w-3xl space-y-1 text-sm text-muted">
        <p>
          Evaluated meetings are those the check decided: held, or a rep no-show. The rate is rep no-shows, shadow records included, divided by evaluated
          meetings. Forced or late counts meetings whose host got them with Assign anyway or less than 2 hours before the start.
        </p>
        <p>
          Shadow records are rep no-shows recorded while checks run in record mode; reps are not told about them. Cleared records no longer count. Late actions are
          Salesforce changes the rep made after the check window.
        </p>
        <p>
          A count opens the bookings it counts. A rep&apos;s name opens all of their past bookings in the range, including bookings cancelled before the start and
          imported bookings, which the report does not count.
        </p>
      </div>
    </>
  );
}

type RowHref = (row: NoShowReportRow, noShow?: string, repMode?: "notify" | "record") => string | null;

function ReportRow({ row, showShadow, href }: { row: NoShowReportRow; showShadow: boolean; href: RowHref }) {
  const count = (n: number, noShow?: string, repMode?: "notify" | "record"): ReactNode => {
    const to = n > 0 ? href(row, noShow, repMode) : null;
    return to ? (
      <Link href={to} className="font-semibold text-primary hover:underline">
        {n}
      </Link>
    ) : (
      n
    );
  };
  const repHref = href(row);
  return (
    <TR>
      <TH scope="row" className="whitespace-nowrap font-medium text-navy">
        {repHref ? (
          <Link href={repHref} className="text-primary hover:underline" aria-label={`All past bookings of ${row.repName} in the range`}>
            {row.repName}
          </Link>
        ) : (
          row.repName
        )}
      </TH>
      <TD className="text-right tabular-nums">{row.meetingsEnded}</TD>
      <TD className="text-right tabular-nums">{row.evaluated}</TD>
      <TD className="text-right tabular-nums">{count(row.repNoShows, "rep", "notify")}</TD>
      {showShadow ? <TD className="text-right tabular-nums">{count(row.shadow, "rep", "record")}</TD> : null}
      <TD className="text-right tabular-nums">{row.rate === null ? "—" : `${Math.round(row.rate * 100)}%`}</TD>
      <TD className="text-right tabular-nums">{count(row.openDisputes, "rep_disputed")}</TD>
      <TD className="text-right tabular-nums">{row.cleared}</TD>
      <TD className="text-right tabular-nums">{count(row.merchantNoShows, "merchant")}</TD>
      <TD>
        <span className="tabular-nums">{row.notEvaluatedTotal}</span>
        {row.notEvaluated.length ? (
          <ul className="mt-1 space-y-0.5 text-xs font-normal text-muted">
            {row.notEvaluated.map((n) => (
              <li key={n.reason}>
                {REP_NO_SHOW_REASON_LABELS[n.reason as keyof typeof REP_NO_SHOW_REASON_LABELS] ?? n.reason}: {n.count}
              </li>
            ))}
          </ul>
        ) : null}
      </TD>
      <TD className="text-right tabular-nums">{row.cancelledAfterStart}</TD>
      <TD className="text-right tabular-nums">{row.forcedOrLate}</TD>
      <TD className="text-right tabular-nums">{row.lateActions}</TD>
    </TR>
  );
}
