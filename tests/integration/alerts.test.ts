import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { createFakeSlack } from "../helpers/slack-fake";
import { withUser, type Sql } from "@/server/db/client";
import { logError } from "@/server/errors/log";
import { runJobs } from "@/server/jobs/worker";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { PermanentJobError, type JobRow } from "@/server/jobs/types";
import { emailHandlers, handleEmailSend } from "@/server/email/jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";
import { cancelPendingReminders } from "@/server/booking/side-effects";
import { createSlackClient } from "@/server/slack/client";
import { runAlerts, type AlertTarget } from "@/server/alerts/run";
import { createAlertHandlers } from "@/server/alerts/jobs";
import { retryDeadJob } from "@/server/alerts/retry";
import { CANCELLED_REMINDER_ERRORS } from "@/server/alerts/rules";
import { listRetryableDeadJobs, loadDeadJobCounts } from "@/server/ui/overview";
import { GET as alertsCron } from "@/app/api/cron/alerts/route";
import { MASS_REMOVAL_ALERT, REVIEW_BOOKINGS_ALERT, STALE_ALERT, upsertOpenAlert } from "@/server/sync/apply";

let sql: Sql;
const sent: OutgoingEmail[] = [];
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  sent.length = 0;
  setEmailTransport(async (e) => {
    sent.push(e);
    return { id: "re_test", skipped: false };
  });
});
afterEach(() => {
  setEmailTransport(null);
});

const SLACK: AlertTarget = { channel: "CADMIN01", slackConfigured: true };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000);
const ctx = { log: () => {} };

type DeadJob = { kind: string; lastError?: string | null; bookingId?: string | null; payload?: Record<string, unknown>; attempts?: number; diedAt?: Date };

/** Inserts a job that is already dead. diedAt sets updated_at (the touch trigger only runs on update). */
async function deadJob(j: DeadJob): Promise<string> {
  const [row] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, status, attempts, max_attempts, last_error, booking_id, updated_at)
    values (${j.kind}, ${sql.json((j.payload ?? {}) as never)}, 'dead', ${j.attempts ?? 8}, ${j.attempts ?? 8},
            ${j.lastError ?? "boom"}, ${j.bookingId ?? null}, ${j.diedAt ?? new Date()})
    returning id
  `;
  return row.id;
}

async function oldError(): Promise<void> {
  await sql`
    insert into app.error_log (fingerprint, source, error_name, message, first_seen_at, last_seen_at)
    values (${randomBytes(32).toString("hex")}, 'route', 'Error', 'old problem', ${hoursAgo(48)}, ${hoursAgo(1)})
  `;
}

const alertJobs = () =>
  sql<{ id: string; payload: { text: string } }[]>`select id, payload from app.jobs where kind = 'slack_admin_alert' and status = 'pending' order by created_at`;
const emailJobs = (template: string) =>
  sql<{ payload: { recipient: { userId: string }; bookingId: string }; idempotency_key: string }[]>`
    select payload, idempotency_key from app.jobs where kind = 'email_send' and payload ->> 'template' = ${template} order by created_at
  `;

async function host(over: { name?: string } = {}) {
  const u = await makeUser(sql, { name: over.name });
  await sql`insert into app.user_settings (user_id, notify_host_by_email) values (${u.id}, false) on conflict (user_id) do update set notify_host_by_email = false`;
  return u;
}

async function upcomingBooking(hostId: string, status: "confirmed" | "cancelled" = "confirmed", days = 3): Promise<string> {
  const et = await makeIndividualEventType(sql, hostId);
  const start = inDays(days);
  return makeBooking(sql, { eventTypeId: et, start, end: new Date(start.getTime() + 1800_000), status, hosts: [{ userId: hostId }] });
}

describe("alert selection", () => {
  it("reports new errors, dead jobs, broken connections and stale syncs, and leaves out what is not new or not a failure", async () => {
    await logError(new Error("Outlook said no to jane@example.com"), { source: "job", route: "graph_event_upsert" });
    await oldError();
    await logError(new Error("resolved already"), { source: "route", route: "/x" });
    await sql`update app.error_log set resolved_at = now() where message = 'resolved already'`;

    const rep = await host({ name: "Ann Host" });
    const booking = await upcomingBooking(rep.id);
    await deadJob({ kind: "graph_event_upsert", bookingId: booking, payload: { bookingId: booking }, lastError: "Graph 500 for jane@example.com", attempts: 14 });
    await deadJob({ kind: "email_send", bookingId: booking, payload: { template: "booking_reminder", bookingId: booking }, lastError: "booking cancelled" });
    await deadJob({ kind: "sms_send", bookingId: booking, lastError: "host removed" });
    await deadJob({ kind: "slack_admin_alert", payload: { text: "x" }, lastError: "not_in_channel" });
    await deadJob({ kind: "sf_lead_create", bookingId: booking, diedAt: hoursAgo(30) });
    const deltaA = await makeUser(sql, { name: "Delta A" });
    const deltaB = await makeUser(sql, { name: "Delta B" });
    await deadJob({ kind: "graph_delta_sync", payload: { userId: deltaA.id }, lastError: "timed out" });
    await deadJob({ kind: "graph_delta_sync", payload: { userId: deltaA.id }, lastError: "timed out" });
    await deadJob({ kind: "graph_delta_sync", payload: { userId: deltaB.id }, lastError: "timed out" });

    const broken = await makeUser(sql, { name: "Broken Rep", calendar: "broken" });
    await sql`update app.calendar_connections set broken_at = now(), last_error = 'AADSTS700082 expired' where user_id = ${broken.id}`;
    const oldBroken = await makeUser(sql, { calendar: "broken" });
    await sql`update app.calendar_connections set broken_at = ${hoursAgo(72)} where user_id = ${oldBroken.id}`;
    const gone = await makeUser(sql, { calendar: "broken" });
    await sql`update app.calendar_connections set broken_at = now() where user_id = ${gone.id}`;
    await sql`update app.users set is_active = false where id = ${gone.id}`;

    const stale = await makeUser(sql, { name: "Stale Rep" });
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(2)}, status_changed_at = ${hoursAgo(3)} where user_id = ${stale.id}`;
    const reconnected = await makeUser(sql, { name: "Reconnected Rep" });
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(48)}, status_changed_at = ${hoursAgo(0.2)} where user_id = ${reconnected.id}`;
    const fresh = await makeUser(sql, { name: "Fresh Rep" });
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(0.25)}, status_changed_at = ${hoursAgo(5)} where user_id = ${fresh.id}`;
    // Every other user above has a healthy connection created just now, so none is stale.
    await sql`update app.calendar_connections set last_synced_at = now() where user_id not in (${stale.id}, ${reconnected.id}, ${fresh.id}) and status = 'healthy'`;
    // The delta mailboxes last synced before their jobs died (a sync after a death means it recovered).
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(0.5)} where user_id in (${deltaA.id}, ${deltaB.id})`;

    const report = await runAlerts({ target: SLACK });
    expect(report).toEqual({
      skipped: null,
      errors: 1,
      deadJobs: 4,
      brokenConnections: 1,
      staleSyncs: 1,
      syncAlerts: 0,
      hostNotices: 1,
      reconnectEmails: 1,
      queued: true,
    });

    const [alert] = await alertJobs();
    const text = alert.payload.text;
    expect(text).toContain("*New errors*");
    expect(text).toContain("job graph_event_upsert: Error: Outlook said no to [email]");
    expect(text).not.toContain("old problem");
    expect(text).not.toContain("resolved already");
    expect(text).toContain(`• graph_event_upsert: 1 job dead. Last error: "Graph 500 for [email]". Booking: <http://localhost:3000/bookings/${booking}|${booking.slice(0, 8)}>. The host was emailed.`);
    expect(text).toContain("Outlook calendar sync (graph_delta_sync): 3 jobs dead for 2 mailboxes (Delta A, Delta B).");
    expect(text).not.toContain("email_send");
    expect(text).not.toContain("sms_send");
    expect(text).not.toContain("slack_admin_alert");
    expect(text).not.toContain("sf_lead_create");
    expect(text).toContain("Broken Rep (/");
    expect(text).toContain("A reconnect email was sent.");
    expect(text).toContain('Reason: "AADSTS700082 expired".');
    expect(text).toContain("Stale Rep (/");
    expect(text).not.toContain("Reconnected Rep");
    expect(text).not.toContain("Fresh Rep");
    expect(text).not.toContain("jane@example.com");
    expect(text).not.toContain(rep.email);

    const reconnect = await sql<{ payload: { userId: string } }[]>`select payload from app.jobs where kind = 'outlook_reconnect_email'`;
    expect(reconnect.map((r) => r.payload.userId)).toEqual([broken.id]);
  });

  it("reports each condition once and later reports only what is new", async () => {
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    await deadJob({ kind: "graph_event_upsert", bookingId: booking, payload: { bookingId: booking } });
    await logError(new Error("first"), { source: "cron", route: "/api/cron/x" });

    expect((await runAlerts({ target: SLACK })).deadJobs).toBe(1);
    const second = await runAlerts({ target: SLACK });
    expect(second).toMatchObject({ errors: 0, deadJobs: 0, brokenConnections: 0, staleSyncs: 0, syncAlerts: 0, hostNotices: 0, queued: false });
    // A repeat of the same error groups into the open entry and is not new.
    await logError(new Error("first"), { source: "cron", route: "/api/cron/x" });
    expect((await runAlerts({ target: SLACK })).errors).toBe(0);

    const other = await deadJob({ kind: "email_send", bookingId: booking, payload: { template: "booking_confirmed", bookingId: booking, recipient: "invitee" } });
    const third = await runAlerts({ target: SLACK });
    expect(third).toMatchObject({ deadJobs: 1, queued: true });
    const jobs = await alertJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1].payload.text).toContain("email_send: 1 job dead");
    expect(jobs[1].payload.text).not.toContain("graph_event_upsert");
    expect(other).toBeTruthy();
  });

  it("skips Slack quietly when the channel or the bot token is unset, emails hosts once, and reports the conditions once Slack is set", async () => {
    const broken = await makeUser(sql, { calendar: "broken" });
    await sql`update app.calendar_connections set broken_at = now() where user_id = ${broken.id}`;
    const noChannel = await runAlerts({ target: { channel: null, slackConfigured: true } });
    expect(noChannel).toMatchObject({ brokenConnections: 1, reconnectEmails: 1, queued: false });
    expect(await alertJobs()).toHaveLength(0);

    await logError(new Error("later"), { source: "route", route: "/y" });
    const noToken = await runAlerts({ target: { channel: "C1", slackConfigured: false } });
    expect(noToken).toMatchObject({ errors: 1, brokenConnections: 1, reconnectEmails: 0, queued: false });
    expect(await alertJobs()).toHaveLength(0);
    expect(await sql`select 1 from app.jobs where kind = 'outlook_reconnect_email'`).toHaveLength(1);
    expect(await sql`select 1 from app.alert_state`).toHaveLength(0);

    // Configured later: what happened within the lookback while Slack was unset is reported, once.
    const configured = await runAlerts({ target: SLACK });
    expect(configured).toMatchObject({ errors: 1, brokenConnections: 1, reconnectEmails: 0, queued: true });
    const [alert] = await alertJobs();
    expect(alert.payload.text).toContain("later");
    expect(await runAlerts({ target: SLACK })).toMatchObject({ errors: 0, brokenConnections: 0, queued: false });
  });

  it("reports a stale sync again after it recovers and stalls again", async () => {
    const u = await makeUser(sql, { name: "Slow Rep" });
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(2)}, status_changed_at = ${hoursAgo(9)} where user_id = ${u.id}`;
    expect((await runAlerts({ target: SLACK })).staleSyncs).toBe(1);
    expect((await runAlerts({ target: SLACK })).staleSyncs).toBe(0);
    await sql`update app.calendar_connections set last_synced_at = now() where user_id = ${u.id}`;
    expect((await runAlerts({ target: SLACK })).staleSyncs).toBe(0);
    expect(await sql`select key from app.alert_state where category = 'delta_stale'`).toHaveLength(0);
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(1.5)} where user_id = ${u.id}`;
    expect((await runAlerts({ target: SLACK })).staleSyncs).toBe(1);
  });

  it("reports a mailbox whose delta syncs keep dying once per failure streak, and not after it recovered", async () => {
    const u = await makeUser(sql, { name: "Failing Mailbox" });
    // Last synced 30 minutes ago, so the connection is not reported as stale yet.
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(0.5)}, status_changed_at = ${hoursAgo(9)} where user_id = ${u.id}`;
    const delta = (diedAt = new Date()) => deadJob({ kind: "graph_delta_sync", payload: { userId: u.id }, attempts: 3, lastError: "timed out", diedAt });

    await delta();
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 1, queued: true });
    // The 15-minute cron starts a new job, which dies the same way: not reported again.
    await delta();
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 0, queued: false });
    await delta();
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 0, queued: false });

    // A sync succeeds, then a later one dies: a new streak, reported again. The deaths
    // before the successful sync are not counted in it.
    await sql`update app.calendar_connections set last_synced_at = now() where user_id = ${u.id}`;
    await delta(new Date(Date.now() + 1000));
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 1, queued: true });

    // A job that died before the mailbox synced again has recovered and is not reported.
    const other = await makeUser(sql, { name: "Recovered Mailbox" });
    await deadJob({ kind: "graph_delta_sync", payload: { userId: other.id }, attempts: 3, diedAt: hoursAgo(0.5) });
    await sql`update app.calendar_connections set last_synced_at = now() where user_id = ${other.id}`;
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 0, queued: false });
    const texts = (await alertJobs()).map((j) => j.payload.text);
    expect(texts).toHaveLength(2);
    for (const text of texts) expect(text).toContain("Outlook calendar sync (graph_delta_sync): 1 job dead for 1 mailbox (Failing Mailbox).");
  });

  it("reports a connection that breaks again after a reconnect", async () => {
    const u = await makeUser(sql, { calendar: "broken" });
    await sql`update app.calendar_connections set broken_at = ${hoursAgo(1)} where user_id = ${u.id}`;
    expect((await runAlerts({ target: SLACK })).brokenConnections).toBe(1);
    await sql`update app.calendar_connections set status = 'healthy', broken_at = null, last_synced_at = now() where user_id = ${u.id}`;
    expect((await runAlerts({ target: SLACK })).brokenConnections).toBe(0);
    await sql`update app.calendar_connections set status = 'broken', broken_at = now() where user_id = ${u.id}`;
    expect(await runAlerts({ target: SLACK })).toMatchObject({ brokenConnections: 1, reconnectEmails: 1 });
    expect(await sql`select 1 from app.jobs where kind = 'outlook_reconnect_email'`).toHaveLength(2);
  });

  it("reports queue sync alerts once each, through the same Slack alert, and not when resolved or old", async () => {
    const [team] = await sql<{ id: string }[]>`insert into app.teams (name, slug) values ('Funding Advisors', 'funding-advisors') returning id`;
    const raise = (kind: string, detail: Record<string, unknown>) => sql.begin((tx) => upsertOpenAlert(tx, team.id, kind, detail));

    const blocked = await raise(MASS_REMOVAL_ALERT, { reason: "threshold", thresholdPct: 30, counts: { removals: 7, currentActiveQueueMembers: 10 } });
    await raise(STALE_ALERT, { staleMinutes: 30 });
    // Resolved before the run, and raised before the lookback: neither is reported.
    await sql`insert into app.sync_alerts (team_id, kind, detail, resolved_at) values (${team.id}, ${REVIEW_BOOKINGS_ALERT}, '{"count": 2}', now())`;
    await sql`insert into app.sync_alerts (team_id, kind, detail, created_at) values (${team.id}, 'push_removal_budget_exceeded', '{}', ${hoursAgo(30)})`;

    expect(await runAlerts({ target: SLACK })).toMatchObject({ syncAlerts: 2, queued: true });
    const [first] = await alertJobs();
    expect(first.payload.text).toContain("*Queue sync alerts* (<http://localhost:3000/admin/sync|Admin &gt; Sync status>)");
    expect(first.payload.text).toContain(
      `• <http://localhost:3000/admin/teams/${team.id}/sync|Funding Advisors>: Sync blocked: 7 of 10 queue members would be removed (threshold 30%).`,
    );
    expect(first.payload.text).toContain(`• <http://localhost:3000/admin/teams/${team.id}/sync|Funding Advisors>: No queue snapshot received in over 30 minutes.`);
    expect(first.payload.text).not.toContain("upcoming booking");
    expect(first.payload.text).not.toContain("Push removals");

    // The open alert seen again by the next snapshot keeps its id: not reported again.
    expect(await raise(MASS_REMOVAL_ALERT, { reason: "threshold", thresholdPct: 30, counts: { removals: 8, currentActiveQueueMembers: 10 } })).toBe(blocked);
    expect(await runAlerts({ target: SLACK })).toMatchObject({ syncAlerts: 0, queued: false });

    // Resolved, then raised again: a new alert, reported again.
    await sql`update app.sync_alerts set resolved_at = now() where id = ${blocked}`;
    await raise(MASS_REMOVAL_ALERT, { reason: "empty_queue", counts: { removals: 10 } });
    expect(await runAlerts({ target: SLACK })).toMatchObject({ syncAlerts: 1, queued: true });
    const jobs = await alertJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1].payload.text).toContain("Sync blocked: a linked queue returned no members (10 removals pending).");
    expect(jobs[1].payload.text).not.toContain("No queue snapshot");
    expect(await sql`select key from app.alert_state where category = 'sync_alert'`).toHaveLength(3);
  });

  it("does nothing while another run holds the lock", async () => {
    await logError(new Error("held"), { source: "route", route: "/z" });
    await sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('alerts:run', 0))`;
      expect((await runAlerts({ target: SLACK })).skipped).toBe("busy");
    });
    expect((await runAlerts({ target: SLACK })).errors).toBe(1);
  });

  it("drops one-off entries after the retention period but keeps stale-sync entries", async () => {
    await sql`
      insert into app.alert_state (key, category, created_at) values
        ('error:old', 'error', now() - interval '9 days'),
        ('error:new', 'error', now() - interval '1 day'),
        ('delta_stale:keep', 'delta_stale', now() - interval '30 days')
    `;
    const u = await makeUser(sql);
    await sql`update app.calendar_connections set last_synced_at = ${hoursAgo(5)}, status_changed_at = ${hoursAgo(9)} where user_id = ${u.id}`;
    await sql`update app.alert_state set key = ${`delta_stale:${u.id}`} where key = 'delta_stale:keep'`;
    await runAlerts({ target: SLACK });
    const keys = (await sql<{ key: string }[]>`select key from app.alert_state order by key`).map((r) => r.key);
    expect(keys).toEqual(["delta_stale:" + u.id, "error:new"].sort());
  });

  it("matches the errors cancelPendingReminders writes", async () => {
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    for (const recipient of ["invitee", { userId: rep.id }]) {
      await sql`
        insert into app.jobs (kind, payload, booking_id)
        values ('email_send', ${sql.json({ template: "booking_reminder", bookingId: booking, recipient } as never)}, ${booking})
      `;
    }
    await cancelPendingReminders(sql, booking, { userId: rep.id });
    await cancelPendingReminders(sql, booking);
    const errors = await sql<{ last_error: string }[]>`select distinct last_error from app.jobs where status = 'dead'`;
    expect(errors.map((e) => e.last_error).sort()).toEqual([...CANCELLED_REMINDER_ERRORS].sort());
    expect((await runAlerts({ target: SLACK })).deadJobs).toBe(0);
  });
});

describe("FB-08: hosts are told when their Outlook event job dies", () => {
  type OutlookNotice = { payload: { recipient: { userId: string }; bookingId: string; outlook: { operation: string; jobId: string } }; idempotency_key: string };
  const outlookNotices = async () => (await emailJobs("host_outlook_failed")) as unknown as OutlookNotice[];
  const bookingLink = (id: string) => `http://localhost:3000/bookings/${id}`;

  it("emails the dedicated alert for a failed create and a failed removal of a cancelled booking, whatever the host's setting", async () => {
    const a = await host({ name: "Upsert Host" });
    const b = await host({ name: "Delete Host" });
    const live = await upcomingBooking(a.id);
    const cancelled = await upcomingBooking(b.id, "cancelled");
    const upsertJob = await deadJob({ kind: "graph_event_upsert", bookingId: live, payload: { bookingId: live }, lastError: "Outlook connection unavailable" });
    await deadJob({ kind: "graph_event_delete", bookingId: cancelled, payload: { bookingId: cancelled, userId: b.id, graphEventId: "AAMk1" } });

    const report = await runAlerts({ target: SLACK });
    expect(report.hostNotices).toBe(2);
    const notices = await outlookNotices();
    expect(notices.map((n) => n.payload.recipient.userId).sort()).toEqual([a.id, b.id].sort());
    expect(notices.find((n) => n.payload.recipient.userId === a.id)!.payload.outlook).toEqual({ operation: "create", jobId: upsertJob });
    expect(notices.map((n) => n.idempotency_key).sort()).toEqual(
      [`${live}:host_notice:outlook_create_failed:${a.id}`, `${cancelled}:host_notice:outlook_remove_failed:${b.id}`].sort(),
    );
    expect(await emailJobs("host_booking_notice")).toHaveLength(0);
    const [alert] = await alertJobs();
    expect(alert.payload.text).toContain("graph_event_upsert: 1 job dead");
    expect(alert.payload.text).toContain("graph_event_delete: 1 job dead");
    expect(alert.payload.text.match(/The host was emailed\./g)).toHaveLength(2);

    await runJobs(emailHandlers, { sql, deadlineMs: 5000 });
    expect(sent.map((e) => e.to).sort()).toEqual([a.email, b.email].sort());
    const created = sent.find((e) => e.to === a.email)!;
    expect(created.subject).toMatch(/^Outlook could not update your calendar: .+ with Jane Invitee on /);
    expect(created.html).toContain("Outlook could not update your calendar");
    expect(created.text).toContain("could not add this meeting to your Outlook calendar");
    expect(created.text).toContain("Adding the meeting to your Outlook calendar");
    expect(created.text).toContain("Jane Invitee");
    expect(created.html).toContain(bookingLink(live));
    expect(created.text).toContain("An admin can retry the Outlook change from the booking page.");
    expect(created.text).toContain("whatever their notification settings");
    expect(created.html).not.toContain("jane@example.com");
    const removed = sent.find((e) => e.to === b.email)!;
    expect(removed.subject).toMatch(/^Outlook could not update your calendar: /);
    expect(removed.text).toContain("This meeting was cancelled, but BTC Scheduling could not remove it from your Outlook calendar.");
    expect(removed.text).toContain("Removing the meeting from your Outlook calendar");
    expect(removed.html).toContain(bookingLink(cancelled));
  });

  it("reports an upsert the worker gave up on because the host's connection is broken", async () => {
    const h = await host({ name: "Broken Host" });
    const booking = await upcomingBooking(h.id);
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${h.id}`;
    await sql`insert into app.jobs (kind, payload, booking_id) values ('graph_event_upsert', ${sql.json({ bookingId: booking })}, ${booking})`;
    expect(mainWorkerKinds).toEqual(expect.arrayContaining(["slack_admin_alert", "outlook_reconnect_email"]));
    await runJobs(jobHandlers, { sql, kinds: ["graph_event_upsert"], deadlineMs: 5000 });
    const [job] = await sql<{ status: string }[]>`select status from app.jobs where kind = 'graph_event_upsert'`;
    expect(job.status).toBe("dead");

    const report = await runAlerts({ target: SLACK });
    expect(report).toMatchObject({ deadJobs: 1, hostNotices: 1, errors: 1, queued: true });
    const [alert] = await alertJobs();
    expect(alert.payload.text).toContain('graph_event_upsert: 1 job dead. Last error: "Outlook connection unavailable');
  });

  it("tells a host removed from a live booking that the meeting is still on their calendar, without a booking link they cannot open", async () => {
    const removed = await host({ name: "Removed Host" });
    const stays = await host({ name: "New Host" });
    const et = await makeIndividualEventType(sql, stays.id);
    const start = inDays(3);
    const live = await makeBooking(sql, {
      eventTypeId: et,
      start,
      end: new Date(start.getTime() + 1800_000),
      hosts: [{ userId: stays.id }, { userId: removed.id, role: "collective", graphEventId: "AAMk-old" }],
    });
    // Round-robin reassignment or collective removal: inactive, and no longer able to read the booking.
    await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${live} and user_id = ${removed.id}`;
    await deadJob({ kind: "graph_event_delete", bookingId: live, payload: { bookingId: live, userId: removed.id, graphEventId: "AAMk-old" } });
    // A delete for a host who is still an active host of a live booking no longer applies.
    await deadJob({ kind: "graph_event_delete", bookingId: live, payload: { bookingId: live, userId: stays.id, graphEventId: null } });

    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 2, hostNotices: 1 });
    const [notice] = await outlookNotices();
    expect(notice.payload.recipient.userId).toBe(removed.id);
    expect(notice.payload.outlook.operation).toBe("remove");

    await runJobs(emailHandlers, { sql, deadlineMs: 5000 });
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(removed.email);
    expect(sent[0].text).toContain("You no longer host this meeting, but BTC Scheduling could not remove it from your Outlook calendar.");
    expect(sent[0].text).toContain("An admin can retry the Outlook change from the Admin overview.");
    expect(sent[0].html).not.toContain(bookingLink(live));
    expect(sent[0].html).toContain("http://localhost:3000/dashboard");
  });

  it("emails a failed update of an event already on the calendar, and a failed removal of the old time of a rescheduled booking", async () => {
    const h = await host();
    const et = await makeIndividualEventType(sql, h.id);
    const start = inDays(3);
    const booking = await makeBooking(sql, {
      eventTypeId: et,
      start,
      end: new Date(start.getTime() + 1800_000),
      hosts: [{ userId: h.id, graphEventId: "AAMk-existing" }],
    });
    await deadJob({ kind: "graph_event_upsert", bookingId: booking, payload: { bookingId: booking } });
    const moved = await upcomingBooking(h.id, "confirmed", 4);
    await sql`update app.bookings set status = 'rescheduled' where id = ${moved}`;
    await sql`update app.booking_hosts set active = false where booking_id = ${moved}`;
    await deadJob({ kind: "graph_event_delete", bookingId: moved, payload: { bookingId: moved, userId: h.id, graphEventId: "AAMk-moved" } });

    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 2, hostNotices: 2, queued: true });
    expect((await outlookNotices()).map((n) => n.payload.outlook.operation).sort()).toEqual(["remove", "update"]);
    await runJobs(emailHandlers, { sql, deadlineMs: 5000 });
    const texts = sent.map((e) => e.text).join("\n");
    expect(texts).toContain("could not update this meeting on your Outlook calendar. The event on your calendar may show old details");
    expect(texts).toContain("Updating the meeting on your Outlook calendar");
    expect(texts).toContain("This meeting moved to another time, but BTC Scheduling could not remove the old time from your Outlook calendar.");
    const [alert] = await alertJobs();
    expect(alert.payload.text).toContain("graph_event_upsert: 1 job dead");
  });

  it("does not email about a dead upsert that a newer upsert of the booking repaired or is still repairing", async () => {
    const h = await host();
    const et = await makeIndividualEventType(sql, h.id);
    const start = inDays(3);
    const booking = await makeBooking(sql, { eventTypeId: et, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: h.id, graphEventId: "AAMk-new" }] });
    const dead = await deadJob({ kind: "graph_event_upsert", bookingId: booking, payload: { bookingId: booking } });
    await sql`update app.jobs set created_at = now() - interval '1 hour' where id = ${dead}`;
    // The reconcile cron re-queued the upsert and it created the event before the alerts ran.
    const [newer] = await sql<{ id: string }[]>`
      insert into app.jobs (kind, payload, status, booking_id, created_at)
      values ('graph_event_upsert', ${sql.json({ bookingId: booking })}, 'succeeded', ${booking}, now() - interval '30 minutes')
      returning id`;
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 1, hostNotices: 0 });
    expect(await outlookNotices()).toHaveLength(0);

    // While a newer upsert is still open, nothing is sent either; if it dies, its own death is reported.
    const other = await upcomingBooking(h.id, "confirmed", 5);
    const otherDead = await deadJob({ kind: "graph_event_upsert", bookingId: other, payload: { bookingId: other } });
    await sql`update app.jobs set created_at = now() - interval '1 hour' where id = ${otherDead}`;
    await sql`insert into app.jobs (kind, payload, status, booking_id) values ('graph_event_upsert', ${sql.json({ bookingId: other })}, 'failed', ${other})`;
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 1, hostNotices: 0 });

    // An email queued before the newer upsert succeeded is skipped when it runs.
    const email = {
      id: randomUUID(),
      idempotency_key: null,
      payload: { template: "host_outlook_failed", bookingId: booking, recipient: { userId: h.id }, outlook: { operation: "update", jobId: dead } },
    };
    expect(await handleEmailSend(email, ctx, { sql })).toEqual({ result: { skipped: "outlook_job_recovered" } });
    await sql`update app.jobs set status = 'failed' where id = ${newer.id}`;
    expect(await handleEmailSend(email, ctx, { sql })).toMatchObject({ result: { sent: true } });
  });

  it("does not email for ended bookings or a second death of the same booking, and skips the email once the job was retried", async () => {
    const h = await host();
    const ended = await upcomingBooking(h.id, "confirmed", -2);
    await deadJob({ kind: "graph_event_upsert", bookingId: ended, payload: { bookingId: ended } });
    expect((await runAlerts({ target: SLACK })).hostNotices).toBe(0);

    const again = await upcomingBooking(h.id, "confirmed", 5);
    const first = await deadJob({ kind: "graph_event_upsert", bookingId: again, payload: { bookingId: again } });
    expect((await runAlerts({ target: SLACK })).hostNotices).toBe(1);
    await deadJob({ kind: "graph_event_upsert", bookingId: again, payload: { bookingId: again }, attempts: 3 });
    expect(await runAlerts({ target: SLACK })).toMatchObject({ deadJobs: 1, hostNotices: 0 });
    expect(await outlookNotices()).toHaveLength(1);

    // An admin retried the job and it succeeded before the email went out.
    await sql`update app.jobs set status = 'succeeded' where id = ${first}`;
    const [email] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
      select id, payload, idempotency_key from app.jobs where kind = 'email_send' and payload ->> 'template' = 'host_outlook_failed'`;
    expect(await handleEmailSend(email, ctx, { sql })).toEqual({ result: { skipped: "outlook_job_recovered" } });
    expect(sent).toHaveLength(0);
  });
});

describe("alert job handlers", () => {
  function job(kind: string, payload: Record<string, unknown>): JobRow {
    return { id: randomUUID(), kind, payload, attempts: 1, max_attempts: 8, idempotency_key: null, booking_id: null, team_id: null };
  }

  it("posts the alert text to the admin channel", async () => {
    const fake = createFakeSlack();
    const handlers = createAlertHandlers({ client: () => createSlackClient({ token: "xoxb-test", fetch: fake.fetch }), channel: async () => "CADMIN01" });
    const out = await handlers.slack_admin_alert(job("slack_admin_alert", { text: "hello admins" }), ctx);
    expect(out).toEqual({ result: { posted: true, ts: "1700000000.000100" } });
    const [call] = fake.callsTo("chat.postMessage");
    expect(call.args).toMatchObject({ channel: "CADMIN01", text: "hello admins" });
  });

  it("skips when the channel or token is unset and stops on errors that cannot succeed", async () => {
    const fake = createFakeSlack();
    const client = () => createSlackClient({ token: "xoxb-test", fetch: fake.fetch });
    const noChannel = createAlertHandlers({ client, channel: async () => null });
    expect(await noChannel.slack_admin_alert(job("slack_admin_alert", { text: "x" }), ctx)).toEqual({ result: { skipped: "channel_not_set" } });
    const { SlackNotConfiguredError } = await import("@/server/slack/client");
    const noToken = createAlertHandlers({
      client: () => {
        throw new SlackNotConfiguredError();
      },
      channel: async () => "C1",
    });
    expect(await noToken.slack_admin_alert(job("slack_admin_alert", { text: "x" }), ctx)).toEqual({ result: { skipped: "slack_not_configured" } });
    expect(fake.calls).toHaveLength(0);

    const handlers = createAlertHandlers({ client, channel: async () => "C1" });
    fake.settings.postMessageError = "not_in_channel";
    await expect(handlers.slack_admin_alert(job("slack_admin_alert", { text: "x" }), ctx)).rejects.toBeInstanceOf(PermanentJobError);
    fake.settings.postMessageError = "fatal_error";
    const transient = handlers.slack_admin_alert(job("slack_admin_alert", { text: "x" }), ctx);
    await expect(transient).rejects.toThrow(/fatal_error/);
    await expect(transient).rejects.not.toBeInstanceOf(PermanentJobError);
  });

  it("emails a reconnect link while the connection is broken", async () => {
    const handlers = createAlertHandlers();
    const u = await makeUser(sql, { name: "Ann Rep", calendar: "broken" });
    await handlers.outlook_reconnect_email(job("outlook_reconnect_email", { userId: u.id }), ctx);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe(u.email);
    expect(sent[0].subject).toBe("Reconnect Outlook to BTC Scheduling");
    expect(sent[0].html).toContain("http://localhost:3000/api/auth/login?reconnect=1&amp;returnTo=%2Fdashboard");
    expect(sent[0].text).toContain("Hi Ann Rep");

    await sql`update app.calendar_connections set status = 'healthy' where user_id = ${u.id}`;
    expect(await handlers.outlook_reconnect_email(job("outlook_reconnect_email", { userId: u.id }), ctx)).toEqual({ result: { skipped: "not_broken" } });
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${u.id}`;
    await sql`update app.users set is_active = false where id = ${u.id}`;
    expect(await handlers.outlook_reconnect_email(job("outlook_reconnect_email", { userId: u.id }), ctx)).toEqual({ result: { skipped: "user_inactive" } });
    expect(sent).toHaveLength(1);
  });
});

describe("retrying dead jobs", () => {
  it("re-queues a dead Outlook upsert for an admin, with an audit entry, and reports it again if it dies again", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    const id = await deadJob({ kind: "graph_event_upsert", bookingId: booking, payload: { bookingId: booking }, attempts: 14, lastError: "Graph 503" });
    expect((await runAlerts({ target: SLACK })).deadJobs).toBe(1);

    const res = await retryDeadJob(admin, id);
    expect(res).toEqual({ id, kind: "graph_event_upsert", bookingId: booking, status: "pending", attempts: 14, maxAttempts: 28 });
    const [row] = await sql<{ status: string; run_at: Date; max_attempts: number }[]>`select status, run_at, max_attempts from app.jobs where id = ${id}`;
    expect(row.status).toBe("pending");
    expect(row.run_at.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    const [audit] = await sql<{ actor_user_id: string; action: string; entity_id: string; before: Record<string, unknown>; after: Record<string, unknown> }[]>`
      select actor_user_id, action, entity_id, before, after from app.audit_log where action = 'job.retry'
    `;
    expect(audit).toMatchObject({
      actor_user_id: admin.id,
      entity_id: id,
      before: { status: "dead", maxAttempts: 14, lastError: "Graph 503" },
      after: { status: "pending", kind: "graph_event_upsert", attempts: 14, maxAttempts: 28, bookingId: booking },
    });

    await sql`update app.jobs set status = 'dead', attempts = 28 where id = ${id}`;
    const again = await runAlerts({ target: SLACK });
    expect(again.deadJobs).toBe(1);
    // The host was told after the first death already.
    expect(again.hostNotices).toBe(0);
  });

  it("refuses non-admins, other kinds, jobs that are not dead and cancelled reminders, without changes or audit entries", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const user = await makeUser(sql);
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    const upsert = await deadJob({ kind: "graph_event_upsert", bookingId: booking });
    const sf = await deadJob({ kind: "sf_lead_create", bookingId: booking });
    const reminder = await deadJob({ kind: "email_send", bookingId: booking, lastError: "booking cancelled" });
    const email = await deadJob({ kind: "email_send", bookingId: booking, lastError: "Resend 500" });
    await sql`update app.jobs set status = 'failed' where id = ${email}`;

    const code = async (p: Promise<unknown>) => {
      try {
        await p;
        return "ok";
      } catch (err) {
        return (err as { code?: string }).code;
      }
    };
    expect(await code(retryDeadJob(user, upsert))).toBe("42501");
    expect(await code(retryDeadJob(admin, sf))).toBe("22023");
    expect(await code(retryDeadJob(admin, reminder))).toBe("55000");
    expect(await code(retryDeadJob(admin, email))).toBe("55000");
    expect(await code(retryDeadJob(admin, randomUUID()))).toBe("P0002");

    const statuses = await sql<{ status: string }[]>`select status from app.jobs where id in (${upsert}, ${sf}, ${reminder}) `;
    expect(statuses.every((s) => s.status === "dead")).toBe(true);
    expect(await sql`select 1 from app.audit_log where action = 'job.retry'`).toHaveLength(0);
  });

  it("runs a retried email job through the worker", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    const id = await deadJob({
      kind: "email_send",
      bookingId: booking,
      payload: { template: "host_booking_notice", bookingId: booking, recipient: { userId: rep.id } },
      lastError: "Resend 500",
    });
    await retryDeadJob(admin, id);
    await runJobs(emailHandlers, { sql, deadlineMs: 5000 });
    const [row] = await sql<{ status: string }[]>`select status from app.jobs where id = ${id}`;
    expect(row.status).toBe("succeeded");
    expect(sent.map((e) => e.to)).toEqual([rep.email]);
  });
});

describe("failure visibility", () => {
  it("counts dead jobs per kind for the last 7 days and lists the retryable ones", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const booking = await upcomingBooking(rep.id);
    const other = await upcomingBooking(rep.id, "confirmed", 6);
    await deadJob({ kind: "graph_event_upsert", bookingId: other });
    await deadJob({ kind: "graph_event_upsert", bookingId: booking });
    // A newer upsert for the same booking (the reconcile cron) replaces the first one in the list.
    await sql`insert into app.jobs (kind, payload, status, booking_id) values ('graph_event_upsert', '{}', 'succeeded', ${other})`;
    await deadJob({ kind: "graph_delta_sync", payload: { userId: rep.id } });
    await deadJob({ kind: "sf_lead_create", bookingId: booking });
    await deadJob({ kind: "email_send", bookingId: booking, lastError: "booking cancelled" });
    await deadJob({ kind: "email_send", bookingId: booking, diedAt: hoursAgo(24 * 8) });

    const { counts, list } = await withUser(admin.id, async (tx) => ({ counts: await loadDeadJobCounts(tx), list: await listRetryableDeadJobs(tx) }));
    expect(counts).toEqual([
      { kind: "graph_event_upsert", dead: 2 },
      { kind: "graph_delta_sync", dead: 1 },
      { kind: "sf_lead_create", dead: 1 },
    ]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ kind: "graph_event_upsert", bookingId: booking, inviteeName: "Jane Invitee", attempts: 8 });

    const user = await makeUser(sql);
    expect(await withUser(user.id, (tx) => loadDeadJobCounts(tx))).toEqual([]);
  });

  it("shows the latest Outlook upsert job of a booking to people who can read the booking", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const stranger = await makeUser(sql);
    const booking = await upcomingBooking(rep.id);
    await sql`insert into app.jobs (kind, payload, status, booking_id, created_at) values ('graph_event_upsert', '{}', 'succeeded', ${booking}, now() - interval '1 hour')`;
    const dead = await deadJob({ kind: "graph_event_upsert", bookingId: booking, lastError: "Outlook connection unavailable" });

    const state = (userId: string) => withUser(userId, (tx) => tx<{ id: string; status: string; last_error: string }[]>`select * from app.booking_outlook_upsert_job(${booking})`);
    expect(await state(rep.id)).toEqual([expect.objectContaining({ id: dead, status: "dead", last_error: "Outlook connection unavailable" })]);
    expect(await state(admin.id)).toHaveLength(1);
    expect(await state(stranger.id)).toEqual([]);
    expect(await withUser(stranger.id, (tx) => tx`select id from app.jobs`)).toEqual([]);
  });

  it("shows the latest failed Outlook removal of each host to people who can read the booking", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const other = await host();
    const stranger = await makeUser(sql);
    const booking = await upcomingBooking(rep.id, "cancelled");
    const del = (userId: string, status: string, lastError: string | null, minutesAgo: number) => sql`
      insert into app.jobs (kind, payload, status, last_error, booking_id, created_at)
      values ('graph_event_delete', ${sql.json({ bookingId: booking, userId, graphEventId: "AAMk" })}, ${status}, ${lastError}, ${booking},
              now() - make_interval(mins => ${minutesAgo}))
      returning id`;
    // rep: an old dead attempt, then a newer one that also died.
    await del(rep.id, "dead", "older", 30);
    const [latest] = await del(rep.id, "dead", "Graph 503", 5);
    // other: died, then a later delete succeeded.
    await del(other.id, "dead", "gone", 30);
    await del(other.id, "succeeded", null, 5);

    const failures = (userId: string) =>
      withUser(userId, (tx) => tx<{ id: string; user_id: string; last_error: string }[]>`select id, user_id, last_error from app.booking_outlook_delete_failures(${booking})`);
    expect(await failures(admin.id)).toEqual([{ id: latest.id, user_id: rep.id, last_error: "Graph 503" }]);
    expect(await failures(stranger.id)).toEqual([]);
  });

  it("hides and refuses a dead removal once the host is an active host of the live booking again", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const rep = await host();
    const left = await host();
    // The booking came back to rep (round-robin): rep's upsert adopted the old tagged event.
    const et = await makeIndividualEventType(sql, rep.id);
    const start = inDays(3);
    const booking = await makeBooking(sql, {
      eventTypeId: et,
      start,
      end: new Date(start.getTime() + 1800_000),
      hosts: [{ userId: rep.id, graphEventId: "AAMk-live" }, { userId: left.id, role: "collective", graphEventId: "AAMk-left" }],
    });
    await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${booking} and user_id = ${left.id}`;
    const stale = await deadJob({ kind: "graph_event_delete", bookingId: booking, payload: { bookingId: booking, userId: rep.id, graphEventId: "AAMk-live" } });
    const applies = await deadJob({ kind: "graph_event_delete", bookingId: booking, payload: { bookingId: booking, userId: left.id, graphEventId: "AAMk-left" } });

    const failures = await withUser(admin.id, (tx) => tx<{ id: string; user_id: string }[]>`select id, user_id from app.booking_outlook_delete_failures(${booking})`);
    expect(failures).toEqual([{ id: applies, user_id: left.id }]);
    const list = await withUser(admin.id, (tx) => listRetryableDeadJobs(tx));
    expect(list.map((j) => j.id)).toEqual([applies]);

    await expect(retryDeadJob(admin, stale)).rejects.toMatchObject({ code: "55000" });
    const [row] = await sql<{ status: string }[]>`select status from app.jobs where id = ${stale}`;
    expect(row.status).toBe("dead");
    expect(await retryDeadJob(admin, applies)).toMatchObject({ status: "pending" });

    // Once the booking is cancelled the removal applies again.
    await sql`update app.bookings set status = 'cancelled' where id = ${booking}`;
    expect(await retryDeadJob(admin, stale)).toMatchObject({ status: "pending" });
  });

  it("records when a connection's status changes, not when other columns change", async () => {
    const u = await makeUser(sql);
    await sql`update app.calendar_connections set status_changed_at = ${hoursAgo(5)} where user_id = ${u.id}`;
    const at = async () => (await sql<{ t: Date }[]>`select status_changed_at as t from app.calendar_connections where user_id = ${u.id}`)[0].t;
    const set = await at();
    await sql`update app.calendar_connections set last_synced_at = now(), last_error = null where user_id = ${u.id}`;
    await sql`update app.calendar_connections set status = 'healthy' where user_id = ${u.id}`;
    expect((await at()).getTime()).toBe(set.getTime());
    await sql`update app.calendar_connections set status = 'broken' where user_id = ${u.id}`;
    expect(Date.now() - (await at()).getTime()).toBeLessThan(60_000);

    const v = await makeUser(sql, { calendar: null });
    await sql`insert into app.calendar_connections (user_id) values (${v.id})`;
    const [row] = await sql<{ t: Date | null }[]>`select status_changed_at as t from app.calendar_connections where user_id = ${v.id}`;
    expect(row.t).not.toBeNull();
  });

  it("serves the alerts cron only with the cron secret", async () => {
    const denied = await alertsCron(new Request("http://localhost:3000/api/cron/alerts"));
    expect(denied.status).toBe(401);
    await logError(new Error("cron visible"), { source: "route", route: "/c" });
    const res = await alertsCron(new Request("http://localhost:3000/api/cron/alerts", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect(res.status).toBe(200);
    // The test environment sets a bot token but no admin channel, so nothing is queued.
    expect(await res.json()).toMatchObject({ skipped: null, errors: 1, queued: false });
  });
});
