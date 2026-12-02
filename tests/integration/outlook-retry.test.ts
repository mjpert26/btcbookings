import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { graphError, installGraphMock, json, resetGraph, type GraphMock } from "../helpers/graph-mock";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { backoffSeconds, enqueue, KIND_MAX_ATTEMPTS } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/worker";
import { DeferJobError } from "@/server/jobs/types";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { graphHandlers, MIN_THROTTLED_RETRY_SECONDS, OUTLOOK_WRITE_GRAPH_LIMITS, reconcileMissingEvents } from "@/server/graph/jobs";
import { createBooking } from "@/server/booking/create";
import { rescheduleByInvitee } from "@/server/booking/manage";
import { reassignBooking } from "@/server/booking/jobs";
import { emailHandlers, handleEmailSend, TEAMS_LINK_WAIT_MS } from "@/server/email/jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";
import { GET as deltaCron } from "@/app/api/cron/graph-delta/route";
import { GET as remindersCron } from "@/app/api/cron/reminders/route";

let sql: Sql;
let mock: GraphMock;
const sent: OutgoingEmail[] = [];
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetGraph();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  mock = installGraphMock();
  sent.length = 0;
  setEmailTransport(async (e) => {
    sent.push(e);
    return { id: "re_test", skipped: false };
  });
});
afterEach(() => {
  resetGraph();
  setEmailTransport(null);
});

const JOIN = "https://teams.microsoft.com/l/meetup-join/xyz";
const ctx = { log: () => {} };
const cronReq = (path: string) =>
  new Request(`http://localhost:3000${path}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });

const inDays = (days: number) => new Date(Date.now() + days * 86_400_000);

async function upsertJobs(bookingId: string) {
  return sql<{ status: string; attempts: number; max_attempts: number; delay: number; idempotency_key: string }[]>`
    select status, attempts, max_attempts, extract(epoch from (run_at - now()))::float8 as delay, idempotency_key
    from app.jobs where kind = 'graph_event_upsert' and booking_id = ${bookingId}
    order by created_at
  `;
}

describe("Outlook event retries", () => {
  it("retries event writes for hours: 14 attempts with backoff", () => {
    expect(KIND_MAX_ATTEMPTS.graph_event_upsert).toBe(14);
    expect(KIND_MAX_ATTEMPTS.graph_event_delete).toBe(14);
    let shortest = 0;
    for (let attempt = 1; attempt < 14; attempt++) shortest += backoffSeconds(attempt, () => 0);
    expect(shortest / 3600).toBeGreaterThan(3.5);
  });

  it("waits at least a minute between attempts when Graph answers 503 with a short Retry-After", async () => {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start: inDays(3), end: new Date(inDays(3).getTime() + 1800_000), hosts: [{ userId: host.id }] });
    mock.on("GET", /\/me\/events\?/, graphError(503, "ServiceUnavailable", { "retry-after": "2" }));
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId }, idempotencyKey: `${bookingId}:upsert`, bookingId });

    for (let attempt = 1; attempt <= 3; attempt++) {
      await runJobs(graphHandlers, { sql, deadlineMs: 5000 });
      const [job] = await upsertJobs(bookingId);
      expect(job).toMatchObject({ status: "failed", attempts: attempt, max_attempts: 14 });
      expect(job.delay).toBeGreaterThan(MIN_THROTTLED_RETRY_SECONDS - 2);
      await sql`update app.jobs set run_at = now() where booking_id = ${bookingId}`;
    }
  });

  it("does not hold the main worker in long inline waits while Graph throttles event writes", async () => {
    expect(OUTLOOK_WRITE_GRAPH_LIMITS).toEqual({ maxInlineWaitSeconds: 5 });
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const start = inDays(3);
    const upsertId = await makeBooking(sql, { eventTypeId: et, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: host.id }] });
    const cancelled = await makeBooking(sql, { eventTypeId: et, start: inDays(4), end: new Date(inDays(4).getTime() + 1800_000), status: "cancelled", hosts: [{ userId: host.id }] });
    mock.on("GET", /\/me\/events\?/, graphError(429, "TooManyRequests", { "retry-after": "20" }));
    mock.on("DELETE", /\/me\/events\//, graphError(503, "ServiceUnavailable", { "retry-after": "20" }));
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId: upsertId }, bookingId: upsertId });
    await enqueue(sql, { kind: "graph_event_delete", payload: { bookingId: cancelled, userId: host.id, graphEventId: "AAMk-1" }, bookingId: cancelled });
    await runJobs(graphHandlers, { sql, deadlineMs: 5000 });

    // Each write fails at once with the Retry-After as its delay, instead of sleeping 3 x 20 seconds in the worker.
    expect(mock.sleeps).toEqual([]);
    const jobs = await sql<{ kind: string; status: string; delay: number }[]>`
      select kind, status, extract(epoch from (run_at - now()))::float8 as delay from app.jobs order by kind
    `;
    expect(jobs.map((j) => [j.kind, j.status])).toEqual([
      ["graph_event_delete", "failed"],
      ["graph_event_upsert", "failed"],
    ]);
    for (const j of jobs) expect(j.delay).toBeGreaterThan(MIN_THROTTLED_RETRY_SECONDS - 2);
  });

  it("honors a Retry-After longer than the floor", async () => {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start: inDays(3), end: new Date(inDays(3).getTime() + 1800_000), hosts: [{ userId: host.id }] });
    mock.on("GET", /\/me\/events\?/, graphError(429, "TooManyRequests", { "retry-after": "600" }));
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId }, bookingId });
    await runJobs(graphHandlers, { sql, deadlineMs: 5000 });
    const [job] = await upsertJobs(bookingId);
    expect(job.delay).toBeGreaterThan(590);
  });
});

describe("Outlook removals that no longer apply", () => {
  it("does not delete the event of a host who is an active host of the live booking again", async () => {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const start = inDays(3);
    const bookingId = await makeBooking(sql, { eventTypeId: et, start, end: new Date(start.getTime() + 1800_000), hosts: [{ userId: host.id, graphEventId: "AAMk-live" }] });
    mock.on("DELETE", /\/me\/events\//, new Response(null, { status: 204 }));
    // A delete queued when the host left the booking, still retrying after the booking came back to them.
    await enqueue(sql, { kind: "graph_event_delete", payload: { bookingId, userId: host.id, graphEventId: "AAMk-live" }, bookingId });
    await runJobs(graphHandlers, { sql, deadlineMs: 5000 });

    expect(mock.callsTo("DELETE", /\/me\/events\//)).toHaveLength(0);
    const [job] = await sql<{ status: string; result: Record<string, unknown> }[]>`select status, result from app.jobs where kind = 'graph_event_delete'`;
    expect(job).toMatchObject({ status: "succeeded", result: { skipped: "host_active_again" } });

    // The same delete runs once the booking is cancelled.
    await sql`update app.bookings set status = 'cancelled' where id = ${bookingId}`;
    await enqueue(sql, { kind: "graph_event_delete", payload: { bookingId, userId: host.id, graphEventId: "AAMk-live" }, bookingId });
    await runJobs(graphHandlers, { sql, deadlineMs: 5000 });
    expect(mock.callsTo("DELETE", /\/me\/events\/AAMk-live$/)).toHaveLength(1);
  });
});

describe("reconcileMissingEvents", () => {
  async function setup() {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    let slot = 0;
    const book = (over: { days?: number; status?: "confirmed" | "cancelled" | "flagged"; graphEventId?: string | null; userId?: string } = {}) => {
      // One hour apart, so a host's bookings never overlap.
      const start = new Date(inDays(over.days ?? 2).getTime() + ++slot * 3600_000);
      return makeBooking(sql, {
        eventTypeId: et,
        start,
        end: new Date(start.getTime() + 1800_000),
        status: over.status,
        hosts: [{ userId: over.userId ?? host.id, graphEventId: over.graphEventId ?? null }],
      });
    };
    return { book };
  }

  it("re-queues the upsert of confirmed future bookings without an Outlook event and no open job", async () => {
    const { book } = await setup();
    const missing = await book();
    const deadJob = await book();
    await sql`
      insert into app.jobs (kind, payload, status, attempts, idempotency_key, booking_id)
      values ('graph_event_upsert', ${sql.json({ bookingId: deadJob })}, 'dead', 14, ${`${deadJob}:upsert`}, ${deadJob})
    `;
    const res = await deltaCron(cronReq("/api/cron/graph-delta"));
    expect(await res.json()).toMatchObject({ reconciled: 2 });

    for (const id of [missing, deadJob]) {
      const open = (await upsertJobs(id)).filter((j) => j.status === "pending");
      expect(open).toHaveLength(1);
      expect(open[0].idempotency_key).toMatch(new RegExp(`^${id}:upsert:reconcile:\\d+$`));
      expect(open[0].max_attempts).toBe(14);
    }
    // The open jobs cover the bookings now; a second run adds nothing.
    expect(await reconcileMissingEvents()).toBe(0);
  });

  it("leaves alone bookings that are covered, past, not confirmed, imported or on a broken connection", async () => {
    const { book } = await setup();
    await book({ graphEventId: "evt-1" });
    await book({ days: -1 });
    await book({ status: "cancelled" });
    await book({ status: "flagged" });
    const queued = await book();
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId: queued }, idempotencyKey: `${queued}:upsert`, bookingId: queued });
    const running = await book();
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId: running }, idempotencyKey: `${running}:upsert`, bookingId: running });
    await sql`update app.jobs set status = 'running' where booking_id = ${running}`;
    const imported = await book();
    await sql`update app.bookings set import_source = 'calendly', import_ref = ${randomUUID()} where id = ${imported}`;
    const brokenHost = await makeUser(sql, { calendar: "broken" });
    await book({ userId: brokenHost.id });
    const noConnection = await makeUser(sql, { calendar: null });
    await book({ userId: noConnection.id });

    expect(await reconcileMissingEvents()).toBe(0);
    expect(await sql`select 1 from app.jobs where idempotency_key like '%:reconcile:%'`).toHaveLength(0);
  });

  it("re-queues a booking at most once per 6-hour window", async () => {
    const { book } = await setup();
    const id = await book();
    const now = Date.now();
    expect(await reconcileMissingEvents(sql, now)).toBe(1);
    await sql`update app.jobs set status = 'dead' where booking_id = ${id}`;
    expect(await reconcileMissingEvents(sql, now)).toBe(0);
    expect(await reconcileMissingEvents(sql, now + 6 * 3600_000)).toBe(1);
  });

  it("moves on to later bookings when the first batch already had its retry in this window", async () => {
    const { book } = await setup();
    const ids: string[] = [];
    for (let i = 0; i < 101; i++) ids.push(await book());
    const now = Date.now();
    expect(await reconcileMissingEvents(sql, now)).toBe(100);
    // The nearest 100 die again at once (for example a permanent mailbox error).
    await sql`update app.jobs set status = 'dead' where kind = 'graph_event_upsert'`;
    expect(await reconcileMissingEvents(sql, now)).toBe(1);
    const [last] = await upsertJobs(ids[100]);
    expect(last.status).toBe("pending");
    expect(await reconcileMissingEvents(sql, now)).toBe(0);
  });
});

describe("Teams confirmation waits for the meeting link", () => {
  async function teamsBooking(locationType: "teams" | "phone" = "teams") {
    const host = await makeHost(sql, { name: "Dana Host" });
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation", locationType, locationDetail: locationType === "phone" ? "+1 555 0100" : null });
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const [b] = await sql<{ id: string; created_at: Date }[]>`select id, created_at from app.bookings where id = ${res.bookingId}`;
    const [job] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
      select id, payload, idempotency_key from app.jobs where kind = 'email_send' and idempotency_key = ${`${b.id}:confirmed`}
    `;
    return { host, ev, res, booking: b, job };
  }

  it("defers the confirmation without using an attempt while the Outlook upsert is open", async () => {
    const { booking, job } = await teamsBooking();
    await expect(handleEmailSend(job, ctx)).rejects.toBeInstanceOf(DeferJobError);

    const report = await runJobs(emailHandlers, { sql, kinds: ["email_send"], deadlineMs: 5000 });
    expect(report).toMatchObject({ claimed: 1, retried: 1, succeeded: 0 });
    const [row] = await sql`
      select status, attempts, extract(epoch from (run_at - now()))::float8 as delay from app.jobs where id = ${job.id}
    `;
    expect(row).toMatchObject({ status: "pending", attempts: 0 });
    expect(row.delay).toBeGreaterThan(10);
    expect(row.delay).toBeLessThanOrEqual(30);
    expect(sent).toHaveLength(0);

    // Sent with the link once the upsert has stored the event and the link (one transaction).
    await sql.begin(async (tx) => {
      await tx`update app.booking_hosts set graph_event_id = 'evt-1' where booking_id = ${booking.id} and role = 'primary'`;
      await tx`update app.bookings set online_meeting_url = ${JOIN} where id = ${booking.id}`;
    });
    expect(await handleEmailSend(job, ctx)).toMatchObject({ result: { sent: true } });
    expect(sent[0].html).toContain(JOIN);
  });

  it("sends without the link after five minutes, or at once when the upsert has ended", async () => {
    const { booking, job } = await teamsBooking();
    // The upsert job is created with the booking. One extra millisecond covers the
    // microseconds that the JavaScript Date drops from created_at.
    const later = booking.created_at.getTime() + TEAMS_LINK_WAIT_MS + 1;
    expect(await handleEmailSend(job, ctx, { now: later })).toMatchObject({ result: { sent: true } });

    await sql`update app.jobs set status = 'dead' where kind = 'graph_event_upsert' and booking_id = ${booking.id}`;
    expect(await handleEmailSend(job, ctx)).toMatchObject({ result: { sent: true } });
    expect(sent).toHaveLength(2);
  });

  it("does not wait for bookings that are not on Teams", async () => {
    const { job } = await teamsBooking("phone");
    expect(await handleEmailSend(job, ctx)).toMatchObject({ result: { sent: true } });
  });

  it("also waits for the link of a rescheduled Teams booking", async () => {
    const { res } = await teamsBooking();
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert'`;
    await rescheduleByInvitee(res.token, { start: futureSlot(4) });
    const [newBooking] = await sql`select id from app.bookings where rescheduled_from_id = ${res.bookingId}`;
    expect(newBooking).toBeDefined();
    const [job] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
      select id, payload, idempotency_key from app.jobs where kind = 'email_send' and idempotency_key = ${`${newBooking.id}:rescheduled`}
    `;
    await expect(handleEmailSend(job, ctx)).rejects.toBeInstanceOf(DeferJobError);
  });

  it("round-robin reassignment: the rescheduled email waits for the new host's link, not the old one", async () => {
    const OLD = "https://teams.microsoft.com/l/meetup-join/old-host";
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id });
    const res = await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(2, 13), durationMin: 30, ...invitee() });
    // The booking is an hour old and its first Outlook write is done: the old host's event and link are stored.
    await sql`update app.booking_hosts set graph_event_id = 'evt-old' where booking_id = ${res.bookingId} and role = 'primary'`;
    await sql`update app.bookings set online_meeting_url = ${OLD}, created_at = now() - interval '1 hour' where id = ${res.bookingId}`;
    await sql`update app.jobs set status = 'succeeded', created_at = now() - interval '1 hour' where booking_id = ${res.bookingId}`;
    const [{ user_id: from }] = await sql<{ user_id: string }[]>`
      select user_id from app.booking_hosts where booking_id = ${res.bookingId} and role = 'primary' and active
    `;
    await sql`update app.team_members set status = 'paused' where user_id = ${from}`;
    expect(await reassignBooking({ bookingId: res.bookingId, fromUserId: from, reason: "removed from queue" })).toMatchObject({
      result: { reassignedTo: from === a.id ? b.id : a.id },
    });
    // The old host's meeting is being deleted: its link is no longer offered (email or manage page).
    const [moved] = await sql<{ online_meeting_url: string | null }[]>`select online_meeting_url from app.bookings where id = ${res.bookingId}`;
    expect(moved.online_meeting_url).toBeNull();

    // The reminders cron reaches the email while the main worker has not written the new event.
    const report = await (await remindersCron(cronReq("/api/cron/reminders"))).json();
    expect(report).toMatchObject({ retried: 1, succeeded: 0 });
    expect(sent.filter((e) => e.tag === "booking_rescheduled")).toHaveLength(0);

    // The main worker deletes the old event, creates the new one, then sends the email with the new link.
    mock.on("DELETE", /\/me\/events\/evt-old$/, new Response(null, { status: 204 }));
    mock.on("GET", /\/me\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/me\/events$/, json(201, { id: "evt-new", iCalUId: "ical-new", onlineMeeting: { joinUrl: JOIN } }));
    await sql`update app.jobs set run_at = now() where kind = 'email_send' and booking_id = ${res.bookingId} and status = 'pending' and run_at > now()
      and payload ->> 'template' = 'booking_rescheduled'`;
    await runJobs(jobHandlers, { sql, kinds: mainWorkerKinds, deadlineMs: 10_000 });
    const emails = sent.filter((e) => e.tag === "booking_rescheduled");
    expect(emails).toHaveLength(1);
    expect(emails[0].html).toContain(JOIN);
    expect(emails[0].html).not.toContain(OLD);
  });

  it("main worker: the confirmation goes out after the Outlook event, with the Teams link", async () => {
    const { booking } = await teamsBooking();
    mock.on("GET", /\/me\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/me\/events$/, json(201, { id: "evt-1", iCalUId: "ical-1", onlineMeeting: { joinUrl: JOIN } }));
    await runJobs(jobHandlers, { sql, kinds: mainWorkerKinds, deadlineMs: 10_000 });

    const confirmation = sent.find((e) => e.tag === "booking_confirmed");
    expect(confirmation).toBeDefined();
    expect(confirmation!.html).toContain(JOIN);
    const [row] = await sql`select online_meeting_url from app.bookings where id = ${booking.id}`;
    expect(row.online_meeting_url).toBe(JOIN);
  });
});
