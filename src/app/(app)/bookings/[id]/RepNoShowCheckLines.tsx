import { Suspense, type ReactNode } from "react";
import { withSessionUser } from "@/server/db/client";
import { checkEvidenceSummary, loadRepNoShowCheckView } from "@/server/no-shows/rep-view";
import { REP_NO_SHOW_OUTCOME_LABELS, REP_NO_SHOW_REASON_LABELS } from "@/lib/launch-reasons";
import { formatDateTime } from "@/lib/format";
import type { BookingSlotProps } from "./slot-types";

const outcomeLabel = (o: string) => (REP_NO_SHOW_OUTCOME_LABELS as Record<string, string>)[o] ?? o;
const reasonLabel = (r: string) => (REP_NO_SHOW_REASON_LABELS as Record<string, string>)[r] ?? r;

/**
 * Admin-only lines of the Salesforce card about the rep no-show check (spec 6.6): last
 * outcome and reason, evidence summary and Task status.
 */
export function RepNoShowCheckLines(props: BookingSlotProps): ReactNode {
  // The lines stream in once their rows are loaded, so the rest of the page does not wait for it.
  return (
    <Suspense fallback={null}>
      <RepNoShowCheckLinesContent {...props} />
    </Suspense>
  );
}

/** Loads the lines under the viewer's row-level security. */
export async function RepNoShowCheckLinesContent({ booking, user }: BookingSlotProps): Promise<ReactNode> {
  if (user.role !== "admin" || booking.importSource) return null;
  const view = await withSessionUser(user, (tx) => loadRepNoShowCheckView(tx, booking.id));
  if (!view) return null;
  const zone = user.timezone;
  const lines = checkEvidenceSummary(view.evidence, zone);
  const meta = [
    view.checkedAt ? `Checked ${formatDateTime(view.checkedAt, zone)}` : `Due ${formatDateTime(view.dueAt, zone)}`,
    view.attempt > 1 ? `re-check ${view.attempt}` : null,
    view.mode && view.mode !== "off" ? `${view.mode} mode` : null,
  ].filter(Boolean);
  return (
    <section aria-labelledby="rep-check-h" className="mt-3 space-y-1 border-t border-border pt-3">
      <h3 id="rep-check-h" className="font-medium text-navy">
        Rep no-show check
      </h3>
      <p>
        {outcomeLabel(view.outcome)}
        {view.reason ? ` · ${reasonLabel(view.reason)}` : ""}
      </p>
      <p className="text-xs text-muted">{meta.join(" · ")}</p>
      {lines.length ? (
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-muted">
          {lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      ) : null}
      {view.task ? <p>Salesforce Task: {view.task}</p> : null}
    </section>
  );
}
