import { sanitizeText } from "@/server/errors/sanitize";
import { DELTA_KIND } from "@/server/alerts/rules";

/**
 * Builds the admin alert message posted to Slack. Pure: no database or network access.
 *
 * The message names hosts and links to admin and booking pages. It never contains invitee
 * details, tokens or secrets: every free-text value (error messages, last_error) passes
 * through sanitizeText(), which redacts emails, phone numbers, tokens and secrets.
 */

export type NewErrorAlert = { source: string; route: string | null; errorName: string; message: string };

export type DeadJobAlert = {
  jobId: string;
  kind: string;
  lastError: string | null;
  bookingId: string | null;
  /** The mailbox owner of a graph_delta_sync job. */
  userId: string | null;
  userName: string | null;
  /** FB-08: the host of a dead Outlook event job was emailed (host_outlook_failed). */
  hostEmailed: boolean;
};

export type BrokenConnectionAlert = { userName: string; slug: string; reason: string | null; emailed: boolean };

export type StaleSyncAlert = { userName: string; slug: string; lastSyncedAt: Date | null };

/** An open queue-sync alert (app.sync_alerts). detail is the row's detail column. */
export type QueueSyncAlert = { kind: string; teamId: string | null; teamName: string | null; detail: Record<string, unknown> };

export type AlertBatch = {
  errors: NewErrorAlert[];
  deadJobs: DeadJobAlert[];
  brokenConnections: BrokenConnectionAlert[];
  staleSyncs: StaleSyncAlert[];
  syncAlerts: QueueSyncAlert[];
};

/** Entries listed per section before "and N more". */
export const MAX_ENTRIES = 8;
/** Booking links listed per dead-job line. */
const MAX_BOOKING_LINKS = 5;
/** Mailbox owners named in the delta sync line. */
const MAX_NAMES = 5;
const MAX_TEXT = 160;

/** Escapes the characters Slack treats as markup in message text. */
export function escapeSlack(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Redacted, single-line, shortened and escaped free text. */
export function safeText(text: string, max = MAX_TEXT): string {
  const flat = sanitizeText(text).replace(/\s+/g, " ").trim();
  const short = flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
  return escapeSlack(short);
}

function link(url: string, label: string): string {
  return `<${url}|${escapeSlack(label)}>`;
}

function more(total: number, shown: number, noun: string): string | null {
  return total > shown ? `• …and ${total - shown} more ${noun}` : null;
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function errorLines(errors: NewErrorAlert[]): string[] {
  return errors.slice(0, MAX_ENTRIES).map((e) => {
    const where = [e.source, e.route].filter(Boolean).join(" ");
    return `• ${safeText(where, 80)}: ${safeText(e.errorName, 80)}: ${safeText(e.message)}`;
  });
}

function bookingLinks(baseUrl: string, ids: string[]): string {
  const unique = [...new Set(ids)];
  const shown = unique.slice(0, MAX_BOOKING_LINKS).map((id) => link(`${baseUrl}/bookings/${id}`, id.slice(0, 8)));
  const rest = unique.length - shown.length;
  return `${unique.length === 1 ? "Booking" : "Bookings"}: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** The most recent error of a group, and how many other distinct errors it had. */
function errorSummary(jobs: DeadJobAlert[]): string | null {
  const distinct = [...new Set(jobs.map((j) => (j.lastError ? safeText(j.lastError) : null)).filter((e): e is string => e !== null))];
  if (!distinct.length) return null;
  const last = distinct[distinct.length - 1];
  return `"${last}"${distinct.length > 1 ? ` (+${plural(distinct.length - 1, "other error")})` : ""}`;
}

/**
 * One line per job kind, in the order the kinds first appear. Dead graph_delta_sync jobs
 * become a single line that counts the jobs and names the mailboxes.
 */
export function deadJobLines(jobs: DeadJobAlert[], baseUrl: string): string[] {
  const byKind = new Map<string, DeadJobAlert[]>();
  for (const j of jobs) byKind.set(j.kind, [...(byKind.get(j.kind) ?? []), j]);
  const lines: string[] = [];
  for (const [kind, group] of byKind) {
    const parts: string[] = [];
    if (kind === DELTA_KIND) {
      const owners = new Map<string, string>();
      for (const j of group) owners.set(j.userId ?? "unknown", j.userName ?? "unknown user");
      const names = [...owners.values()];
      const shown = names.slice(0, MAX_NAMES).map((n) => escapeSlack(n));
      const rest = names.length - shown.length;
      parts.push(
        `• Outlook calendar sync (${kind}): ${plural(group.length, "job")} dead for ${plural(owners.size, "mailbox", "mailboxes")}` +
          ` (${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}).`,
      );
    } else {
      parts.push(`• ${escapeSlack(kind)}: ${plural(group.length, "job")} dead.`);
    }
    const summary = errorSummary(group);
    if (summary) parts.push(`Last error: ${summary}.`);
    const bookings = group.map((j) => j.bookingId).filter((id): id is string => Boolean(id));
    if (bookings.length) parts.push(`${bookingLinks(baseUrl, bookings)}.`);
    const emailed = group.filter((j) => j.hostEmailed).length;
    if (emailed) parts.push(`${emailed === 1 ? "The host was" : `${emailed} hosts were`} emailed.`);
    lines.push(parts.join(" "));
  }
  return lines;
}

function brokenLines(rows: BrokenConnectionAlert[]): string[] {
  return rows.slice(0, MAX_ENTRIES).map((c) => {
    const parts = [`• ${escapeSlack(c.userName)} (/${escapeSlack(c.slug)}): their pages offer no times and team pages skip them until they reconnect.`];
    if (c.emailed) parts.push("A reconnect email was sent.");
    if (c.reason) parts.push(`Reason: "${safeText(c.reason, 120)}".`);
    return parts.join(" ");
  });
}

function staleLines(rows: StaleSyncAlert[], now: Date): string[] {
  return rows.slice(0, MAX_ENTRIES).map((s) => {
    const when = s.lastSyncedAt
      ? `last synced ${Math.max(1, Math.floor((now.getTime() - s.lastSyncedAt.getTime()) / 3600_000))} h ago`
      : "never synced";
    return `• ${escapeSlack(s.userName)} (/${escapeSlack(s.slug)}): ${when}.`;
  });
}

/** A finite number from an alert's detail, or null. */
function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * One sentence for a queue-sync alert. Only numbers and known values are read from the
 * detail, so no free text from the database reaches Slack.
 */
export function syncAlertSummary(kind: string, detail: Record<string, unknown>): string {
  const counts = (detail.counts ?? {}) as Record<string, unknown>;
  switch (kind) {
    case "mass_removal_blocked": {
      const removals = count(counts.removals);
      const active = count(counts.currentActiveQueueMembers);
      const pct = count(detail.thresholdPct);
      const what =
        detail.reason === "empty_queue"
          ? `a linked queue returned no members${removals !== null ? ` (${plural(removals, "removal")} pending)` : ""}`
          : removals !== null && active !== null
            ? `${removals} of ${active} queue members would be removed${pct !== null ? ` (threshold ${pct}%)` : ""}`
            : "too many queue members would be removed";
      return `Sync blocked: ${what}. Approve or resolve it on the team's sync page.`;
    }
    case "sync_stale": {
      const minutes = count(detail.staleMinutes);
      return `No queue snapshot received${minutes !== null ? ` in over ${minutes} minutes` : " recently"}. Salesforce queue changes are not reaching the team.`;
    }
    case "removed_member_bookings": {
      const n = count(detail.count);
      return `A member removed from the queue still hosts ${n !== null ? plural(n, "upcoming booking") : "upcoming bookings"}, kept by the team's removal policy. Reassign or cancel them.`;
    }
    case "push_removal_budget_exceeded": {
      const recent = count(detail.recentPushRemovals);
      const budget = count(detail.budget);
      const window = count(detail.windowMinutes);
      const what = recent !== null && budget !== null ? `: ${recent} in ${window !== null ? `${window} minutes` : "the window"} (limit ${budget})` : "";
      return `Push removals stopped${what}. Further removals wait for the queue snapshot and its safety rail.`;
    }
    default:
      return `${escapeSlack(kind.replace(/_/g, " "))}.`;
  }
}

function syncAlertLines(rows: QueueSyncAlert[], baseUrl: string): string[] {
  return rows.slice(0, MAX_ENTRIES).map((a) => {
    const team = a.teamId ? link(`${baseUrl}/admin/teams/${a.teamId}/sync`, a.teamName ?? "Team") : "No team";
    return `• ${team}: ${syncAlertSummary(a.kind, a.detail)}`;
  });
}

/**
 * The Slack message for one cron run, or null when there is nothing new to report.
 * Sections: new errors, dead jobs, broken Outlook connections, stale Outlook syncs, queue
 * sync alerts.
 */
export function formatAlertMessage(batch: AlertBatch, opts: { baseUrl: string; productName: string; now: Date }): string | null {
  const { baseUrl } = opts;
  const sections: string[] = [];
  if (batch.errors.length) {
    sections.push(
      [
        `*New errors* (${link(`${baseUrl}/admin/errors`, "Admin > Errors")})`,
        ...errorLines(batch.errors),
        more(batch.errors.length, MAX_ENTRIES, "errors"),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (batch.deadJobs.length) {
    sections.push([`*Jobs that went dead* (${link(`${baseUrl}/admin`, "Admin overview")})`, ...deadJobLines(batch.deadJobs, baseUrl)].join("\n"));
  }
  if (batch.brokenConnections.length) {
    sections.push(
      [
        `*Outlook connections that broke* (${link(`${baseUrl}/admin`, "Admin overview")})`,
        ...brokenLines(batch.brokenConnections),
        more(batch.brokenConnections.length, MAX_ENTRIES, "connections"),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (batch.staleSyncs.length) {
    sections.push(
      [
        `*Outlook sync stale for more than 1 hour* (healthy connections)`,
        ...staleLines(batch.staleSyncs, opts.now),
        more(batch.staleSyncs.length, MAX_ENTRIES, "connections"),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (batch.syncAlerts.length) {
    sections.push(
      [
        `*Queue sync alerts* (${link(`${baseUrl}/admin/sync`, "Admin > Sync status")})`,
        ...syncAlertLines(batch.syncAlerts, baseUrl),
        more(batch.syncAlerts.length, MAX_ENTRIES, "alerts"),
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  if (!sections.length) return null;
  return [`:rotating_light: *${escapeSlack(opts.productName)} alerts*`, ...sections].join("\n\n");
}
