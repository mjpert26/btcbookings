import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import { createFakeSlack, type FakeSlack } from "../helpers/slack-fake";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { cancelByInvitee, rescheduleByInvitee } from "@/server/booking/manage";
import { cancelBookingAsHost } from "@/server/booking/host-actions";
import { reassignBooking } from "@/server/booking/jobs";
import { applyConflictPolicy } from "@/server/graph/delta";
import { runJobs } from "@/server/jobs/worker";
import { DeferJobError } from "@/server/jobs/types";
import { createSlackClient } from "@/server/slack/client";
import { createSlackDmHandlers, handleSlackDm } from "@/server/slack/dm-jobs";
import { sanitizeText } from "@/server/errors/sanitize";
import { bookingNotifyConfig, enqueueBookingSlackNotices, handleSlackChannelPost } from "@/server/slack/booking-notices";

let sql: Sql;
const ctx = { log: () => {} };
const CHANNEL = "C09220MLLK0";

beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

type JobRowT = {
  id: string;
  kind: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  status: string;
  run_at: Date;
  last_error: string | null;
  result: Record<string, unknown> | null;
};

async function jobsFor(bookingId: string): Promise<JobRowT[]> {
  return sql<JobRowT[]>`
    select id, kind, payload, idempotency_key, status, run_at, last_error, result
    from app.jobs where booking_id = ${bookingId} order by kind, idempotency_key
  `;
}

/** Slack notice jobs: channel posts, notice DMs and the host-message reminder offset. */
async function slackJobs(bookingId: string): Promise<JobRowT[]> {
  return (await jobsFor(bookingId)).filter((j) => j.kind === "slack_channel_post" || j.kind === "slack_dm_send");
}

const keys = (js: JobRowT[]) => js.map((j) => `${j.kind}:${j.idempotency_key}`).sort();

async function setSetting(key: "SLACK_BOOKINGS_CHANNEL" | "SLACK_HOST_DMS", value: string) {
  await sql`
    insert into app.integration_settings (key, is_secret, value_plain) values (${key}, false, ${value})
    on conflict (key) do update set value_plain = excluded.value_plain
  `;
}

async function turnOn(opts: { channel?: boolean; dms?: boolean } = {}) {
  if (opts.channel !== false) await setSetting("SLACK_BOOKINGS_CHANNEL", CHANNEL);
  if (opts.dms !== false) await setSetting("SLACK_HOST_DMS", "on");
}

async function setup(opts: { hosts?: number; locationType?: "teams" | "phone"; agentSlack?: number[] } = {}) {
  const hosts = [];
  for (let i = 0; i < (opts.hosts ?? 1); i++) hosts.push(await makeHost(sql, { name: `Host ${i + 1}`, timezone: "America/Los_Angeles" }));
  const team = await makeTeam(sql, hosts.map((h) => h.id), { name: "Acme ISO" });
  const ev = await makeEvent(sql, { teamId: team.id }, { name: "Funding consultation", locationType: opts.locationType ?? "phone" });
  if (opts.agentSlack) {
    await sql`update app.event_types set agent_reminder_channels = '{slack}', agent_reminder_offsets_min = ${opts.agentSlack} where id = ${ev.id}`;
  }
  await sql`insert into app.event_type_questions (event_type_id, key, type, label, position) values (${ev.id}, 'company', 'text', ${sql.json({ en: "Company" })}, 0)`;
  return { hosts, team, ev };
}

async function book(team: { slug: string }, ev: { slug: string }, start = futureSlot(3)) {
  return createBooking({
    owner: { kind: "team", slug: team.slug },
    eventSlug: ev.slug,
    language: "en",
    start,
    durationMin: 30,
    ...invitee({ name: "Pat Smith" }),
    phone: "(212) 555-0142",
    answers: { company: "Pat's Pizza" },
  });
}

async function hostOf(bookingId: string): Promise<string> {
  const [h] = await sql<{ user_id: string }[]>`select user_id from app.booking_hosts where booking_id = ${bookingId} and active`;
  return h.user_id;
}

function slackFor(fake: FakeSlack) {
  return () => createSlackClient({ token: "xoxb-test", fetch: fake.fetch });
}

describe("settings", () => {
  it("are off by default and read from Admin > Settings", async () => {
    expect(await bookingNotifyConfig(sql)).toEqual({ channel: null, hostDms: false });
    await setSetting("SLACK_HOST_DMS", "off");
    expect(await bookingNotifyConfig(sql)).toEqual({ channel: null, hostDms: false });
    await turnOn();
    expect(await bookingNotifyConfig(sql)).toEqual({ channel: CHANNEL, hostDms: true });
    await setSetting("SLACK_HOST_DMS", "ON");
    expect((await bookingNotifyConfig(sql)).hostDms).toBe(true);
  });

  it("queue nothing on create, reschedule or cancel while unset", async () => {
    const { hosts, team, ev } = await setup();
    const r1 = await book(team, ev, futureSlot(3));
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(4) });
    await cancelByInvitee(r2.token, undefined);
    const r3 = await book(team, ev, futureSlot(5));
    expect(await cancelBookingAsHost(hosts[0].id, r3.bookingId, null)).toMatchObject({ ok: true });
    const [{ n }] = await sql<{ n: number }[]>`
      select count(*)::int as n from app.jobs where kind = 'slack_channel_post' or (kind = 'slack_dm_send')
    `;
    expect(n).toBe(0);
  });

  it("queue nothing when host messages are off and no channel is set", async () => {
    await setSetting("SLACK_HOST_DMS", "off");
    const { team, ev } = await setup();
    const res = await book(team, ev);
    expect(await slackJobs(res.bookingId)).toEqual([]);
  });
});

describe("queuing", () => {
  it("queues the channel post, the host message and the 5 minute reminder for a new booking", async () => {
    await turnOn();
    const { team, ev } = await setup();
    const start = futureSlot(3);
    const res = await book(team, ev, start);
    const host = await hostOf(res.bookingId);
    const js = await slackJobs(res.bookingId);
    expect(keys(js)).toEqual(
      [
        `slack_channel_post:${res.bookingId}:slack_post:created`,
        `slack_dm_send:${res.bookingId}:slack_notice:created:${host}`,
        `slack_dm_send:${res.bookingId}:slack_dm:${host}:5`,
      ].sort(),
    );
    const post = js.find((j) => j.kind === "slack_channel_post")!;
    expect(post.payload).toEqual({ template: "booking_notice", bookingId: res.bookingId, event: "created" });
    const dm = js.find((j) => j.idempotency_key.includes(":slack_notice:"))!;
    expect(dm.payload).toEqual({ template: "booking_notice", bookingId: res.bookingId, userId: host, event: "created" });
    const reminder = js.find((j) => j.idempotency_key.endsWith(":5"))!;
    expect(reminder.payload).toEqual({ template: "booking_reminder", bookingId: res.bookingId, userId: host, offsetMin: 5 });
    expect(reminder.run_at.getTime()).toBe(Date.parse(start) - 5 * 60_000);
  });

  it("queues only the channel post, or only host messages, as configured", async () => {
    const { team, ev } = await setup();
    await turnOn({ dms: false });
    const a = await book(team, ev, futureSlot(3));
    expect((await slackJobs(a.bookingId)).map((j) => j.kind)).toEqual(["slack_channel_post"]);

    await sql`delete from app.integration_settings`;
    await turnOn({ channel: false });
    const b = await book(team, ev, futureSlot(4));
    const js = await slackJobs(b.bookingId);
    expect(js.map((j) => j.kind)).toEqual(["slack_dm_send", "slack_dm_send"]);
  });

  it("skips the 5 minute reminder when the booking starts sooner than that", async () => {
    await turnOn();
    const { team, ev } = await setup();
    const res = await book(team, ev);
    const [b] = await sql<{ start_at: Date }[]>`select start_at from app.bookings where id = ${res.bookingId}`;
    await sql`delete from app.jobs where booking_id = ${res.bookingId}`;
    await enqueueBookingSlackNotices(sql, { bookingId: res.bookingId, event: "created", startMs: b.start_at.getTime(), now: b.start_at.getTime() - 4 * 60_000 });
    expect((await slackJobs(res.bookingId)).filter((j) => j.payload.template === "booking_reminder")).toEqual([]);
  });

  it("moves everything to the new booking on reschedule", async () => {
    await turnOn();
    const { team, ev } = await setup();
    const r1 = await book(team, ev, futureSlot(3));
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(4) });
    const host = await hostOf(r2.bookingId);
    const old = await slackJobs(r1.bookingId);
    expect(old.find((j) => j.payload.template === "booking_reminder")?.status).toBe("dead");
    // Notices about the original booking stay queued; when they run they are skipped as
    // superseded, because the booking no longer stands (see "sending").
    expect(old.filter((j) => j.payload.template === "booking_notice").every((j) => j.status === "pending")).toBe(true);
    expect(keys(await slackJobs(r2.bookingId))).toEqual(
      [
        `slack_channel_post:${r2.bookingId}:slack_post:rescheduled`,
        `slack_dm_send:${r2.bookingId}:slack_notice:rescheduled:${host}`,
        `slack_dm_send:${r2.bookingId}:slack_dm:${host}:5`,
      ].sort(),
    );
  });

  it("posts and messages the host on an invitee cancellation and drops the reminder", async () => {
    await turnOn();
    const { team, ev } = await setup();
    const res = await book(team, ev);
    const host = await hostOf(res.bookingId);
    await cancelByInvitee(res.token, "No longer needed");
    const js = await slackJobs(res.bookingId);
    expect(js.find((j) => j.idempotency_key === `${res.bookingId}:slack_dm:${host}:5`)?.status).toBe("dead");
    const cancelled = js.filter((j) => j.payload.event === "cancelled");
    expect(keys(cancelled)).toEqual(
      [`slack_channel_post:${res.bookingId}:slack_post:cancelled`, `slack_dm_send:${res.bookingId}:slack_notice:cancelled:${host}`].sort(),
    );
    expect(cancelled.every((j) => j.status === "pending")).toBe(true);
  });

  it("posts and messages the host on a host cancellation, once even when finished twice", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup();
    const res = await book(team, ev);
    expect(await cancelBookingAsHost(hosts[0].id, res.bookingId, null)).toEqual({ ok: true, alreadyCancelled: false });
    expect(await cancelBookingAsHost(hosts[0].id, res.bookingId, null)).toEqual({ ok: true, alreadyCancelled: true });
    const cancelled = (await slackJobs(res.bookingId)).filter((j) => j.payload.event === "cancelled");
    expect(keys(cancelled)).toEqual(
      [`slack_channel_post:${res.bookingId}:slack_post:cancelled`, `slack_dm_send:${res.bookingId}:slack_notice:cancelled:${hosts[0].id}`].sort(),
    );
  });

  it("posts and messages the host when an Outlook deletion cancels the booking", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup();
    await sql`update app.teams set outlook_conflict_policy = 'auto_cancel' where id = ${team.id}`;
    const res = await book(team, ev);
    await sql.begin((tx) => applyConflictPolicy(tx, res.bookingId, hosts[0].id, "graph-event-1", "deleted"));
    const cancelled = (await slackJobs(res.bookingId)).filter((j) => j.payload.event === "cancelled");
    expect(cancelled.map((j) => j.kind).sort()).toEqual(["slack_channel_post", "slack_dm_send"]);
  });

  it("messages the new host on reassignment and moves the reminder", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup({ hosts: 2 });
    const res = await book(team, ev);
    const from = await hostOf(res.bookingId);
    const to = hosts.map((h) => h.id).find((id) => id !== from)!;
    await sql`update app.team_members set status = 'paused' where user_id = ${from}`;
    const reassignId = randomUUID();
    expect(await reassignBooking({ bookingId: res.bookingId, fromUserId: from, reason: "removed from queue" }, { reassignId })).toEqual({
      result: { reassignedTo: to },
    });
    const js = await slackJobs(res.bookingId);
    expect(js.find((j) => j.idempotency_key === `${res.bookingId}:slack_dm:${from}:5`)?.status).toBe("dead");
    const reassigned = js.filter((j) => j.idempotency_key.endsWith(`:${reassignId}`));
    expect(keys(reassigned)).toEqual(
      [
        `slack_channel_post:${res.bookingId}:slack_post:reassigned:${reassignId}`,
        `slack_dm_send:${res.bookingId}:slack_notice:reassigned:${to}:${reassignId}`,
        `slack_dm_send:${res.bookingId}:slack_dm:${to}:5:${reassignId}`,
      ].sort(),
    );
    expect(reassigned.every((j) => j.status === "pending")).toBe(true);
    // The previous host gets no reassignment message.
    expect(js.some((j) => j.payload.event === "reassigned" && j.payload.userId === from)).toBe(false);
  });

  it("never queues anything for bookings imported from Calendly", async () => {
    await turnOn();
    const { hosts, ev } = await setup();
    const id = randomUUID();
    const start = new Date(Date.parse(futureSlot(3)));
    await sql`
      insert into app.bookings (id, event_type_id, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash, import_source, import_ref)
      values (${id}, ${ev.id}, ${start}, ${new Date(start.getTime() + 30 * 60_000)}, 'Imported', 'imp@example.com', 'UTC', 'teams', ${randomUUID()}, 'calendly', 'ref-1')
    `;
    await sql`
      insert into app.booking_hosts (booking_id, user_id, role, blocked_range)
      values (${id}, ${hosts[0].id}, 'primary', tstzrange(${start}, ${new Date(start.getTime() + 30 * 60_000)}))
    `;
    for (const event of ["created", "rescheduled", "cancelled", "reassigned"] as const) {
      await enqueueBookingSlackNotices(sql, { bookingId: id, event, startMs: start.getTime() });
    }
    expect(await cancelBookingAsHost(hosts[0].id, id, null)).toEqual({ ok: false, reason: "imported" });
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.jobs where booking_id = ${id} or payload ->> 'bookingId' = ${id}`;
    expect(n).toBe(0);
  });
});

describe("5 minute reminder dedupe", () => {
  it("is one job when the page already has a Slack agent reminder at 5 minutes", async () => {
    await turnOn({ channel: false });
    const { team, ev } = await setup({ agentSlack: [5, 60] });
    const res = await book(team, ev);
    const host = await hostOf(res.bookingId);
    const reminders = (await slackJobs(res.bookingId)).filter((j) => j.payload.template === "booking_reminder");
    expect(keys(reminders)).toEqual([`slack_dm_send:${res.bookingId}:slack_dm:${host}:5`, `slack_dm_send:${res.bookingId}:slack_dm:${host}:60`].sort());
  });

  it("adds the 5 minute reminder next to a page reminder at another offset", async () => {
    await turnOn({ channel: false });
    const { team, ev } = await setup({ agentSlack: [15] });
    const res = await book(team, ev);
    const host = await hostOf(res.bookingId);
    const reminders = (await slackJobs(res.bookingId)).filter((j) => j.payload.template === "booking_reminder");
    expect(keys(reminders)).toEqual([`slack_dm_send:${res.bookingId}:slack_dm:${host}:15`, `slack_dm_send:${res.bookingId}:slack_dm:${host}:5`].sort());
  });

  it("sends the page's own reminder text when the page covers the offset, and the short one otherwise", async () => {
    await turnOn({ channel: false });
    const fake = createFakeSlack();
    const covered = await setup({ agentSlack: [5] });
    const plain = await setup();
    for (const s of [covered, plain]) {
      for (const h of s.hosts) fake.users.set(h.email.toLowerCase(), `U${h.id.slice(0, 8).toUpperCase()}`);
    }
    const aStart = futureSlot(3);
    const bStart = futureSlot(3, 17);
    const a = await book(covered.team, covered.ev, aStart);
    const b = await book(plain.team, plain.ev, bStart);

    /** Runs the booking's 5 minute reminder job at its due time. */
    const run = async (bookingId: string, start: string) => {
      const host = await hostOf(bookingId);
      const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
        select id, payload from app.jobs where kind = 'slack_dm_send' and idempotency_key = ${`${bookingId}:slack_dm:${host}:5`}
      `;
      return handleSlackDm(j, ctx, { client: slackFor(fake), sql, now: Date.parse(start) - 5 * 60_000 });
    };
    expect(await run(a.bookingId, aStart)).toMatchObject({ result: { sent: true } });
    expect(String(fake.callsTo("chat.postMessage").at(-1)!.args.text)).toMatch(/^\*Reminder: Funding consultation starts in 5 minutes\*/);

    expect(await run(b.bookingId, bStart)).toMatchObject({ result: { sent: true } });
    const text = String(fake.callsTo("chat.postMessage").at(-1)!.args.text);
    expect(text.split("\n")[0]).toBe(":alarm_clock: *Meeting in 5 minutes: Funding consultation (Acme ISO)*");
    expect(text).toContain("*Invitee:* Pat Smith (Pat's Pizza)");
    expect(text).toContain("*Location:* Phone call to (212) 555-0142");

    // Turning host messages off stops the queued short reminder; the page's own one still goes.
    await setSetting("SLACK_HOST_DMS", "off");
    expect(await run(b.bookingId, bStart)).toEqual({ result: { skipped: "channel_disabled" } });
    expect(await run(a.bookingId, aStart)).toMatchObject({ result: { sent: true } });
  });
});

describe("sending", () => {
  it("posts to the channel and messages the host through the job worker", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup();
    const fake = createFakeSlack();
    fake.addChannel({ id: CHANNEL, name: "bookings" });
    fake.users.set(hosts[0].email.toLowerCase(), "UHOST001");
    const start = futureSlot(3);
    const res = await book(team, ev, start);

    const report = await runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_channel_post", "slack_dm_send"] });
    expect(report).toMatchObject({ claimed: 2, succeeded: 2 });
    const posts = fake.callsTo("chat.postMessage");
    expect(posts.map((c) => c.args.channel).sort()).toEqual([CHANNEL, "UHOST001"].sort());
    const text = String(posts[0].args.text);
    expect(text.split("\n")[0]).toBe(":calendar: *New booking: Funding consultation (Acme ISO)*");
    expect(text).toContain("*Host:* Host 1");
    expect(text).toMatch(/\*When:\* .+ (PST|PDT)$/m);
    expect(text).toContain("*Invitee:* Pat Smith (Pat's Pizza)");
    expect(text).toContain(`|Open booking>`);
    expect(text).toContain(`/bookings/${res.bookingId}|`);
    // No manage link, token or invitee email.
    expect(text).not.toContain("/b/");
    expect(text).not.toContain(res.token);
    expect(text).not.toContain("@example.com");
    // The 5 minute reminder waits for its time.
    const pending = (await slackJobs(res.bookingId)).filter((j) => j.status === "pending");
    expect(pending.map((j) => j.payload.template)).toEqual(["booking_reminder"]);
  });

  it("joins a public channel it is not in and posts again", async () => {
    await turnOn({ dms: false });
    const { team, ev } = await setup();
    const fake = createFakeSlack();
    const channel = fake.addChannel({ id: CHANNEL, name: "bookings", bot: false });
    fake.force("chat.postMessage", { body: { ok: false, error: "not_in_channel" } });
    const res = await book(team, ev);
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`select id, payload from app.jobs where kind = 'slack_channel_post' and booking_id = ${res.bookingId}`;
    expect(await handleSlackChannelPost(j, ctx, { client: slackFor(fake), sql })).toEqual({ result: { posted: true, channel: CHANNEL } });
    expect(channel.bot).toBe(true);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(2);
  });

  it("ends the job with an actionable error when the bot cannot reach a private channel", async () => {
    await turnOn({ dms: false });
    const { team, ev } = await setup();
    const fake = createFakeSlack();
    fake.addChannel({ id: CHANNEL, name: "bookings", bot: false, is_private: true });
    fake.force("chat.postMessage", { body: { ok: false, error: "not_in_channel" } });
    await book(team, ev);
    const report = await runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_channel_post"] });
    expect(report).toMatchObject({ claimed: 1, dead: 1 });
    const [j] = await sql<{ last_error: string }[]>`select last_error from app.jobs where kind = 'slack_channel_post'`;
    expect(j.last_error).toMatch(/Invite the bot/);
  });

  it("points to the bot invitation when Slack cannot find the channel", async () => {
    await turnOn({ dms: false });
    const { team, ev } = await setup();
    const fake = createFakeSlack();
    // Slack answers channel_not_found for a private channel the bot was not invited to.
    fake.force("chat.postMessage", { body: { ok: false, error: "channel_not_found" } });
    await book(team, ev);
    const report = await runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_channel_post"] });
    expect(report).toMatchObject({ claimed: 1, dead: 1 });
    const [j] = await sql<{ last_error: string }[]>`select last_error from app.jobs where kind = 'slack_channel_post'`;
    expect(j.last_error).toMatch(/channel_not_found.*SLACK_BOOKINGS_CHANNEL.*invite the bot/);
  });

  it("skips a host without a Slack account once, and records it for admins", async () => {
    await turnOn({ channel: false });
    const { hosts, team, ev } = await setup();
    const fake = createFakeSlack();
    await book(team, ev, futureSlot(3));
    await book(team, ev, futureSlot(4));
    const report = await runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_dm_send"] });
    expect(report).toMatchObject({ claimed: 2, succeeded: 2, dead: 0, retried: 0 });
    const done = await sql<{ status: string; result: Record<string, unknown> }[]>`
      select status, result from app.jobs where kind = 'slack_dm_send' and payload ->> 'template' = 'booking_notice'
    `;
    expect(done.every((j) => j.status === "succeeded" && j.result.skipped === "no_slack_account")).toBe(true);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
    const errors = await sql<{ source: string; route: string; message: string; occurrences: number; context: Record<string, unknown> }[]>`
      select source, route, message, occurrences, context from app.error_log
    `;
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ source: "job", route: "slack_dm_send", occurrences: 2 });
    const [{ slug }] = await sql<{ slug: string }[]>`select slug from app.users where id = ${hosts[0].id}`;
    expect(errors[0].message).toContain(`"${slug}"`);
    expect(errors[0].message).not.toContain("@");
    // Error context strings are redacted (a UUID with seven digits in a row loses them), so
    // compare with the redacted id.
    expect(errors[0].context).toMatchObject({ userId: sanitizeText(hosts[0].id), outcome: "skipped" });
  });

  it("waits briefly for the Teams link before announcing a Teams booking", async () => {
    await turnOn({ dms: false });
    const { team, ev } = await setup({ locationType: "teams" });
    const fake = createFakeSlack();
    fake.addChannel({ id: CHANNEL, name: "bookings" });
    const res = await book(team, ev);
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`select id, payload from app.jobs where kind = 'slack_channel_post' and booking_id = ${res.bookingId}`;
    await expect(handleSlackChannelPost(j, ctx, { client: slackFor(fake), sql })).rejects.toBeInstanceOf(DeferJobError);
    // Once Outlook has the meeting, the link is included.
    await sql`update app.bookings set online_meeting_url = 'https://teams.microsoft.com/l/meetup-join/xyz' where id = ${res.bookingId}`;
    expect(await handleSlackChannelPost(j, ctx, { client: slackFor(fake), sql })).toMatchObject({ result: { posted: true } });
    expect(String(fake.callsTo("chat.postMessage")[0].args.text)).toContain("<https://teams.microsoft.com/l/meetup-join/xyz|Join Microsoft Teams meeting>");
    // Past the wait, the notice goes out without the link.
    await sql`update app.bookings set online_meeting_url = null where id = ${res.bookingId}`;
    await sql`update app.jobs set created_at = now() - interval '10 minutes' where id = ${j.id}`;
    expect(await handleSlackChannelPost(j, ctx, { client: slackFor(fake), sql })).toMatchObject({ result: { posted: true } });
    expect(String(fake.callsTo("chat.postMessage").at(-1)!.args.text)).toContain("Microsoft Teams (link in the Outlook invitation)");
  });

  it("waits for the new host's Teams link after a reassignment", async () => {
    await turnOn({ channel: false });
    const { hosts, team, ev } = await setup({ hosts: 2, locationType: "teams" });
    const fake = createFakeSlack();
    for (const h of hosts) fake.users.set(h.email.toLowerCase(), `U${h.id.slice(0, 8).toUpperCase()}`);
    const res = await book(team, ev);
    await sql`update app.bookings set online_meeting_url = 'https://teams.microsoft.com/l/meetup-join/old' where id = ${res.bookingId}`;
    const from = await hostOf(res.bookingId);
    const to = hosts.map((h) => h.id).find((id) => id !== from)!;
    await sql`update app.team_members set status = 'paused' where user_id = ${from}`;
    const reassignId = randomUUID();
    await reassignBooking({ bookingId: res.bookingId, fromUserId: from, reason: "removed from queue" }, { reassignId });
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where kind = 'slack_dm_send' and idempotency_key = ${`${res.bookingId}:slack_notice:reassigned:${to}:${reassignId}`}
    `;
    await expect(handleSlackDm(j, ctx, { client: slackFor(fake), sql })).rejects.toBeInstanceOf(DeferJobError);
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert' and booking_id = ${res.bookingId}`;
    await sql`update app.bookings set online_meeting_url = 'https://teams.microsoft.com/l/meetup-join/new' where id = ${res.bookingId}`;
    expect(await handleSlackDm(j, ctx, { client: slackFor(fake), sql })).toMatchObject({ result: { sent: true } });
    const text = String(fake.callsTo("chat.postMessage")[0].args.text);
    expect(text.split("\n")[0]).toBe(":twisted_rightwards_arrows: *Booking reassigned: Funding consultation (Acme ISO)*");
    expect(text).toContain("meetup-join/new");
    expect(text).toContain(`*Host:* ${to === hosts[0].id ? "Host 1" : "Host 2"}`);
  });

  it("drops a notice overtaken by a reschedule or cancellation before it went out", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup({ locationType: "teams" });
    const fake = createFakeSlack();
    fake.addChannel({ id: CHANNEL, name: "bookings" });
    fake.users.set(hosts[0].email.toLowerCase(), "UHOST001");
    const run = () => runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_channel_post", "slack_dm_send"] });

    // The new-booking notices wait for the Teams link from the Outlook job.
    const r1 = await book(team, ev, futureSlot(3));
    expect(await run()).toMatchObject({ claimed: 2, succeeded: 0, retried: 2 });
    // Meanwhile the invitee reschedules, then cancels.
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(4) });
    await cancelByInvitee(r2.token, undefined);
    await sql`
      update app.jobs set run_at = now()
      where kind in ('slack_channel_post', 'slack_dm_send') and payload ->> 'template' = 'booking_notice' and status = 'pending'
    `;
    expect(await run()).toMatchObject({ claimed: 6, succeeded: 6 });

    const results = await sql<{ booking_id: string; event: string; result: Record<string, unknown> }[]>`
      select booking_id, payload ->> 'event' as event, result from app.jobs
      where payload ->> 'template' = 'booking_notice' order by kind, booking_id
    `;
    const outcome = (bookingId: string, event: string) =>
      results.filter((r) => r.booking_id === bookingId && r.event === event).map((r) => r.result);
    expect(outcome(r1.bookingId, "created")).toEqual([{ skipped: "superseded" }, { skipped: "superseded" }]);
    expect(outcome(r2.bookingId, "rescheduled")).toEqual([{ skipped: "superseded" }, { skipped: "superseded" }]);
    expect(outcome(r2.bookingId, "cancelled")).toEqual([
      { posted: true, channel: CHANNEL },
      { sent: true, slackUserId: "UHOST001" },
    ]);
    // Only the cancellation reached Slack, so no "New booking" post follows it.
    const texts = fake.callsTo("chat.postMessage").map((c) => String(c.args.text).split("\n")[0]);
    expect(texts).toEqual([":x: *Booking cancelled: Funding consultation (Acme ISO)*", ":x: *Booking cancelled: Funding consultation (Acme ISO)*"]);
  });

  it("re-checks the settings when a job runs", async () => {
    await turnOn();
    const { hosts, team, ev } = await setup();
    const fake = createFakeSlack();
    fake.addChannel({ id: CHANNEL, name: "bookings" });
    fake.users.set(hosts[0].email.toLowerCase(), "UHOST001");
    await book(team, ev);
    await sql`delete from app.integration_settings`;
    const report = await runJobs(createSlackDmHandlers({ client: slackFor(fake), sql }), { sql, kinds: ["slack_channel_post", "slack_dm_send"] });
    expect(report).toMatchObject({ claimed: 2, succeeded: 2 });
    const results = await sql<{ result: Record<string, unknown> }[]>`select result from app.jobs where status = 'succeeded' order by kind`;
    expect(results.map((r) => r.result.skipped).sort()).toEqual(["channel_not_set", "host_dms_off"]);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("sends no booking notice to a host who has been deactivated", async () => {
    await turnOn({ channel: false });
    const { hosts, team, ev } = await setup();
    const fake = createFakeSlack();
    fake.users.set(hosts[0].email.toLowerCase(), "UHOST001");
    const res = await book(team, ev);
    await sql`update app.users set is_active = false where id = ${hosts[0].id}`;
    await cancelByInvitee(res.token, "Found another lender");
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where kind = 'slack_dm_send' and idempotency_key = ${`${res.bookingId}:slack_notice:cancelled:${hosts[0].id}`}
    `;
    expect(await handleSlackDm(j, ctx, { client: slackFor(fake), sql })).toEqual({ result: { skipped: "host_inactive" } });
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("tells a host who cancelled, in their own time zone, without the meeting link", async () => {
    await turnOn({ channel: false });
    const { hosts, team, ev } = await setup();
    const fake = createFakeSlack();
    fake.users.set(hosts[0].email.toLowerCase(), "UHOST001");
    const res = await book(team, ev);
    await cancelByInvitee(res.token, "Found another lender");
    const [j] = await sql<{ id: string; payload: Record<string, unknown> }[]>`
      select id, payload from app.jobs where kind = 'slack_dm_send' and idempotency_key = ${`${res.bookingId}:slack_notice:cancelled:${hosts[0].id}`}
    `;
    expect(await handleSlackDm(j, ctx, { client: slackFor(fake), sql })).toEqual({ result: { sent: true, slackUserId: "UHOST001" } });
    const text = String(fake.callsTo("chat.postMessage")[0].args.text);
    expect(text.split("\n")[0]).toBe(":x: *Booking cancelled: Funding consultation (Acme ISO)*");
    expect(text).toContain("*Cancelled by:* the invitee");
    expect(text).toMatch(/(PST|PDT)$/m);
    expect(text).not.toContain("Location");
    expect(text).not.toContain("Found another lender");
  });
});
