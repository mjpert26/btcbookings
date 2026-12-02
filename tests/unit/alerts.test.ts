import { describe, expect, it } from "vitest";
import {
  deadJobLines,
  escapeSlack,
  formatAlertMessage,
  MAX_ENTRIES,
  safeText,
  syncAlertSummary,
  type AlertBatch,
  type DeadJobAlert,
} from "@/server/alerts/format";
import { CANCELLED_REMINDER_ERRORS, isCancelledReminder, RETRYABLE_DEAD_KINDS } from "@/server/alerts/rules";

const BASE = "https://book.example.test";
const NOW = new Date("2026-12-02T15:00:00Z");
const opts = { baseUrl: BASE, productName: "BTC Scheduling", now: NOW };
const empty: AlertBatch = { errors: [], deadJobs: [], brokenConnections: [], staleSyncs: [], syncAlerts: [] };

let n = 0;
function dead(over: Partial<DeadJobAlert> = {}): DeadJobAlert {
  n++;
  return {
    jobId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    kind: "graph_event_upsert",
    lastError: null,
    bookingId: null,
    userId: null,
    userName: null,
    hostEmailed: false,
    ...over,
  };
}

describe("escapeSlack and safeText", () => {
  it("escapes Slack control characters", () => {
    expect(escapeSlack("a <b> & c")).toBe("a &lt;b&gt; &amp; c");
  });

  it("redacts emails, tokens and phone numbers, flattens whitespace and truncates", () => {
    const text = safeText("failed for jane@example.com\n with Bearer abcdef123456 and xoxb-123-456 call 555-123-4567");
    expect(text).not.toContain("jane@example.com");
    expect(text).not.toContain("abcdef123456");
    expect(text).not.toContain("xoxb-123");
    expect(text).not.toContain("555-123-4567");
    expect(text).not.toContain("\n");
    expect(safeText("x".repeat(500), 50)).toHaveLength(50);
  });
});

describe("formatAlertMessage", () => {
  it("returns null when there is nothing to report", () => {
    expect(formatAlertMessage(empty, opts)).toBeNull();
  });

  it("lists new errors with a link to Admin > Errors and caps the list", () => {
    const errors = Array.from({ length: MAX_ENTRIES + 3 }, (_, i) => ({
      source: "job",
      route: "graph_event_upsert",
      errorName: "GraphError",
      message: `Outlook said no ${i} to bob@example.com`,
    }));
    const text = formatAlertMessage({ ...empty, errors }, opts)!;
    expect(text).toContain(`<${BASE}/admin/errors|Admin &gt; Errors>`);
    expect(text).toContain("• job graph_event_upsert: GraphError: Outlook said no 0 to [email]");
    expect(text).toContain("…and 3 more errors");
    expect(text).not.toContain("bob@example.com");
  });

  it("groups dead delta syncs into one line that counts jobs and mailboxes", () => {
    const deadJobs = [
      dead({ kind: "graph_delta_sync", userId: "u1", userName: "Ann Lee", lastError: "timed out" }),
      dead({ kind: "graph_delta_sync", userId: "u1", userName: "Ann Lee", lastError: "timed out" }),
      dead({ kind: "graph_delta_sync", userId: "u2", userName: "Bob Ray", lastError: "timed out" }),
    ];
    const lines = deadJobLines(deadJobs, BASE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("Outlook calendar sync (graph_delta_sync): 3 jobs dead for 2 mailboxes (Ann Lee, Bob Ray).");
    expect(lines[0]).toContain('Last error: "timed out".');
  });

  it("names at most five mailboxes", () => {
    const deadJobs = Array.from({ length: 7 }, (_, i) => dead({ kind: "graph_delta_sync", userId: `u${i}`, userName: `User ${i}` }));
    const [line] = deadJobLines(deadJobs, BASE);
    expect(line).toContain("7 jobs dead for 7 mailboxes (User 0, User 1, User 2, User 3, User 4, +2 more)");
  });

  it("writes one line per other kind with booking links, distinct errors and hosts emailed", () => {
    const b1 = "11111111-1111-4111-8111-111111111111";
    const b2 = "22222222-2222-4222-8222-222222222222";
    const deadJobs = [
      dead({ bookingId: b1, lastError: "Outlook connection unavailable for amy@example.com", hostEmailed: true }),
      dead({ bookingId: b2, lastError: "Graph 500", hostEmailed: true }),
      dead({ kind: "email_send", bookingId: b1, lastError: "Resend validation_error" }),
    ];
    const lines = deadJobLines(deadJobs, BASE);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toBe(
      `• graph_event_upsert: 2 jobs dead. Last error: "Graph 500" (+1 other error). Bookings: <${BASE}/bookings/${b1}|11111111>, <${BASE}/bookings/${b2}|22222222>. 2 hosts were emailed.`,
    );
    expect(lines[1]).toBe(`• email_send: 1 job dead. Last error: "Resend validation_error". Booking: <${BASE}/bookings/${b1}|11111111>.`);
    expect(lines.join("\n")).not.toContain("amy@example.com");
  });

  it("reports broken connections and stale syncs without contact details", () => {
    const text = formatAlertMessage(
      {
        ...empty,
        brokenConnections: [{ userName: "Ann Lee", slug: "ann-lee", reason: "AADSTS700082: expired for ann@bigthinkcapital.com", emailed: true }],
        staleSyncs: [
          { userName: "Bob Ray", slug: "bob-ray", lastSyncedAt: new Date(NOW.getTime() - 3.5 * 3600_000) },
          { userName: "Cy <Admin>", slug: "cy", lastSyncedAt: null },
        ],
      },
      opts,
    )!;
    expect(text).toContain("*Outlook connections that broke*");
    expect(text).toContain("• Ann Lee (/ann-lee): their pages offer no times and team pages skip them until they reconnect. A reconnect email was sent.");
    expect(text).toContain("• Bob Ray (/bob-ray): last synced 3 h ago.");
    expect(text).toContain("• Cy &lt;Admin&gt; (/cy): never synced.");
    expect(text).not.toContain("ann@bigthinkcapital.com");
    expect(text.startsWith(":rotating_light: *BTC Scheduling alerts*")).toBe(true);
  });

  it("lists queue sync alerts with a link to each team's sync page and no free text from the detail", () => {
    const team = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const text = formatAlertMessage(
      {
        ...empty,
        syncAlerts: [
          {
            kind: "mass_removal_blocked",
            teamId: team,
            teamName: "Funding <Advisors>",
            detail: { reason: "threshold", thresholdPct: 30, counts: { removals: 7, currentActiveQueueMembers: 10 }, note: "ann@bigthinkcapital.com" },
          },
          { kind: "sync_stale", teamId: team, teamName: "Funding <Advisors>", detail: { staleMinutes: 30, lastHeardAt: "2026-12-02T13:00:00Z" } },
          { kind: "removed_member_bookings", teamId: null, teamName: null, detail: { count: 1, bookingIds: ["b1"] } },
        ],
      },
      opts,
    )!;
    expect(text).toContain(`*Queue sync alerts* (<${BASE}/admin/sync|Admin &gt; Sync status>)`);
    expect(text).toContain(
      `• <${BASE}/admin/teams/${team}/sync|Funding &lt;Advisors&gt;>: Sync blocked: 7 of 10 queue members would be removed (threshold 30%). Approve or resolve it on the team's sync page.`,
    );
    expect(text).toContain("No queue snapshot received in over 30 minutes.");
    expect(text).toContain("• No team: A member removed from the queue still hosts 1 upcoming booking, kept by the team's removal policy. Reassign or cancel them.");
    expect(text).not.toContain("ann@bigthinkcapital.com");
    expect(text).not.toContain("b1");
  });

  it("summarizes every queue sync alert kind, and unknown kinds by name", () => {
    expect(syncAlertSummary("mass_removal_blocked", { reason: "empty_queue", counts: { removals: 4 } })).toBe(
      "Sync blocked: a linked queue returned no members (4 removals pending). Approve or resolve it on the team's sync page.",
    );
    expect(syncAlertSummary("mass_removal_blocked", {})).toBe("Sync blocked: too many queue members would be removed. Approve or resolve it on the team's sync page.");
    expect(syncAlertSummary("push_removal_budget_exceeded", { recentPushRemovals: 5, budget: 5, windowMinutes: 60 })).toBe(
      "Push removals stopped: 5 in 60 minutes (limit 5). Further removals wait for the queue snapshot and its safety rail.",
    );
    expect(syncAlertSummary("removed_member_bookings", { count: 3 })).toContain("still hosts 3 upcoming bookings");
    expect(syncAlertSummary("sync_stale", { staleMinutes: "x" })).toBe("No queue snapshot received recently. Salesforce queue changes are not reaching the team.");
    expect(syncAlertSummary("new_<kind>", {})).toBe("new &lt;kind&gt;.");
  });

  it("caps the queue sync alerts section", () => {
    const syncAlerts = Array.from({ length: MAX_ENTRIES + 2 }, () => ({ kind: "sync_stale", teamId: null, teamName: null, detail: {} }));
    const text = formatAlertMessage({ ...empty, syncAlerts }, opts)!;
    expect(text.match(/• No team/g)).toHaveLength(MAX_ENTRIES);
    expect(text).toContain("• …and 2 more alerts");
  });
});

describe("rules", () => {
  it("treats only reminders cancelled on purpose as not failed", () => {
    expect(isCancelledReminder("email_send", "booking cancelled")).toBe(true);
    expect(isCancelledReminder("sms_send", "host removed")).toBe(true);
    expect(isCancelledReminder("slack_dm_send", "booking cancelled")).toBe(true);
    expect(isCancelledReminder("email_send", "Resend validation_error")).toBe(false);
    expect(isCancelledReminder("email_send", null)).toBe(false);
    expect(isCancelledReminder("graph_event_upsert", "booking cancelled")).toBe(false);
    expect(CANCELLED_REMINDER_ERRORS).toEqual(["booking cancelled", "host removed"]);
  });

  it("allows retries of Outlook event and email jobs only", () => {
    expect([...RETRYABLE_DEAD_KINDS].sort()).toEqual(["email_send", "graph_event_delete", "graph_event_upsert"]);
  });
});
