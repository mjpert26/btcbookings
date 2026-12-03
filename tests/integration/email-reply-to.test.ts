import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { cancelByInvitee, rescheduleByInvitee } from "@/server/booking/manage";
import { reassignBooking } from "@/server/booking/jobs";
import { handleEmailSend } from "@/server/email/jobs";
import { handlePartnerEmail } from "@/server/email/partner-jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";

/**
 * Reply-To of booking emails: invitee emails reply to the booking's current primary host
 * (only when that host is an active user), host booking emails reply to the invitee, and
 * partner emails keep the page's own Reply-To. Email is captured with setEmailTransport.
 */

let sql: Sql;
const sent: OutgoingEmail[] = [];
const ctx = { log: () => {} };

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
afterEach(() => setEmailTransport(null));

type EmailJob = { id: string; payload: Record<string, unknown>; idempotency_key: string };

async function emailJob(bookingId: string, key: string): Promise<EmailJob> {
  const [job] = await sql<EmailJob[]>`
    select id, payload, idempotency_key from app.jobs where booking_id = ${bookingId} and kind = 'email_send' and idempotency_key = ${key}
  `;
  expect(job, key).toBeDefined();
  return job;
}

/** Runs one email job and returns the email it sent. */
async function send(job: EmailJob, now?: number): Promise<OutgoingEmail> {
  sent.length = 0;
  expect(await handleEmailSend(job, ctx, now === undefined ? {} : { now })).toEqual({ result: { sent: true, providerId: "re_test" } });
  expect(sent).toHaveLength(1);
  return sent[0];
}

/** In-person pages, so confirmations never wait for a Teams link. */
const IN_PERSON = { locationType: "in_person", locationDetail: "Main office" } as const;

async function primaryHostOf(bookingId: string): Promise<string> {
  const [row] = await sql<{ user_id: string }[]>`
    select user_id from app.booking_hosts where booking_id = ${bookingId} and role = 'primary' and active
  `;
  return row.user_id;
}

describe("Reply-To of invitee emails", () => {
  it("is the assigned host on the confirmation, reminder, reschedule and cancellation, with the same key and tag", async () => {
    const host = await makeHost(sql, { name: "Dana Host" });
    const ev = await makeEvent(sql, { userId: host.id }, IN_PERSON);
    const who = invitee();
    const start = futureSlot(3);
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start, durationMin: 30, ...who });

    const confirmed = await send(await emailJob(res.bookingId, `${res.bookingId}:confirmed`));
    expect(confirmed).toMatchObject({
      to: who.email,
      replyTo: host.email,
      idempotencyKey: `email_send:${res.bookingId}:confirmed`,
      tag: "booking_confirmed",
    });

    const reminder = await send(await emailJob(res.bookingId, `${res.bookingId}:reminder:60`), Date.parse(start) - 60 * 60_000 + 1000);
    expect(reminder).toMatchObject({
      to: who.email,
      replyTo: host.email,
      idempotencyKey: `email_send:${res.bookingId}:reminder:60`,
      tag: "booking_reminder",
    });

    const moved = await rescheduleByInvitee(res.token, { start: futureSlot(4) });
    const rescheduled = await send(await emailJob(moved.bookingId, `${moved.bookingId}:rescheduled`));
    expect(rescheduled).toMatchObject({ to: who.email, replyTo: host.email, tag: "booking_rescheduled" });

    // A cancelled booking keeps its host, inactive.
    await cancelByInvitee(moved.token, undefined);
    const [cancelJob] = await sql<EmailJob[]>`
      select id, payload, idempotency_key from app.jobs
      where booking_id = ${moved.bookingId} and kind = 'email_send' and payload ->> 'template' = 'booking_cancelled'
    `;
    const cancelled = await send(cancelJob);
    expect(cancelled).toMatchObject({ to: who.email, replyTo: host.email, tag: "booking_cancelled" });
  });

  it("is left out once the host is no longer an active user, so replies go to EMAIL_FROM", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, IN_PERSON);
    const start = futureSlot(3);
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start, durationMin: 30, ...invitee() });
    const job = await emailJob(res.bookingId, `${res.bookingId}:confirmed`);
    expect((await send(job)).replyTo).toBe(host.email);

    await sql`update app.users set is_active = false where id = ${host.id}`;
    expect(await send(job)).not.toHaveProperty("replyTo");
    expect(await send(await emailJob(res.bookingId, `${res.bookingId}:reminder:60`), Date.parse(start) - 60 * 60_000 + 1000)).not.toHaveProperty("replyTo");
  });

  it("follows a round-robin reassignment to the new host, also after a cancellation", async () => {
    const a = await makeHost(sql, { name: "Alex Rep" });
    const b = await makeHost(sql, { name: "Blair Rep" });
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, IN_PERSON);
    const start = futureSlot(3);
    const res = await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: ev.slug, language: "en", start, durationMin: 30, ...invitee() });
    const from = await primaryHostOf(res.bookingId);
    const to = from === a.id ? b : a;
    const fromEmail = from === a.id ? a.email : b.email;
    expect((await send(await emailJob(res.bookingId, `${res.bookingId}:confirmed`))).replyTo).toBe(fromEmail);

    await sql`update app.team_members set status = 'paused' where user_id = ${from}`;
    expect(await reassignBooking({ bookingId: res.bookingId, fromUserId: from, reason: "removed from queue" }, { reassignId: randomUUID() })).toEqual({
      result: { reassignedTo: to.id },
    });
    const [moveJob] = await sql<EmailJob[]>`
      select id, payload, idempotency_key from app.jobs
      where booking_id = ${res.bookingId} and kind = 'email_send' and idempotency_key like ${`${res.bookingId}:rescheduled:reassign:${to.id}:%`}
    `;
    const moved = await send(moveJob);
    expect(moved).toMatchObject({ replyTo: to.email, tag: "booking_rescheduled", idempotencyKey: `email_send:${moveJob.idempotency_key}` });
    expect((await send(await emailJob(res.bookingId, `${res.bookingId}:reminder:60`), Date.parse(start) - 60 * 60_000 + 1000)).replyTo).toBe(to.email);

    // After a cancellation every host row is inactive; the previous host, reassigned away, is never used.
    await cancelByInvitee(res.token, undefined);
    const [cancelJob] = await sql<EmailJob[]>`
      select id, payload, idempotency_key from app.jobs
      where booking_id = ${res.bookingId} and kind = 'email_send' and payload ->> 'template' = 'booking_cancelled'
    `;
    expect((await send(cancelJob)).replyTo).toBe(to.email);
  });

  it("is the primary host only on a collective booking, and never a co-host when the primary is inactive", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { ...IN_PERSON, mode: "collective" });
    const res = await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const hosts = await sql<{ user_id: string; role: string }[]>`select user_id, role from app.booking_hosts where booking_id = ${res.bookingId} and active`;
    expect(hosts).toHaveLength(2);
    const primary = hosts.find((h) => h.role === "primary")!.user_id;
    const [primaryHost, coHost] = primary === a.id ? [a, b] : [b, a];

    const job = await emailJob(res.bookingId, `${res.bookingId}:confirmed`);
    const email = await send(job);
    expect(email.replyTo).toBe(primaryHost.email);
    expect(typeof email.replyTo).toBe("string");
    expect(JSON.stringify(email)).not.toContain(coHost.email);

    await sql`update app.users set is_active = false where id = ${primaryHost.id}`;
    const fallback = await send(job);
    expect(fallback).not.toHaveProperty("replyTo");
    expect(JSON.stringify(fallback)).not.toContain(coHost.email);
  });

  it("moves to the remaining host when the primary is removed from a collective booking", async () => {
    const a = await makeHost(sql);
    const b = await makeHost(sql);
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { ...IN_PERSON, mode: "collective" });
    const res = await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const primary = await primaryHostOf(res.bookingId);
    const [leaving, staying] = primary === a.id ? [a, b] : [b, a];
    const job = await emailJob(res.bookingId, `${res.bookingId}:confirmed`);
    expect((await send(job)).replyTo).toBe(leaving.email);

    await sql`update app.team_members set status = 'paused' where user_id = ${leaving.id}`;
    expect(await reassignBooking({ bookingId: res.bookingId, fromUserId: leaving.id, reason: "removed from queue" }, { reassignId: randomUUID() })).toEqual({
      result: { removed: leaving.id },
    });
    expect((await send(job)).replyTo).toBe(staying.email);
  });
});

describe("Reply-To of host emails", () => {
  it("is the invitee on the booking notice, the agent reminder and the conflict email", async () => {
    const host = await makeHost(sql, { notifyByEmail: true });
    const ev = await makeEvent(sql, { userId: host.id }, IN_PERSON);
    await sql`update app.event_types set agent_reminder_channels = '{email}', agent_reminder_offsets_min = '{15}' where id = ${ev.id}`;
    const who = invitee();
    const start = futureSlot(3);
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start, durationMin: 30, ...who });

    const [noticeJob] = await sql<EmailJob[]>`
      select id, payload, idempotency_key from app.jobs
      where booking_id = ${res.bookingId} and kind = 'email_send' and payload ->> 'template' = 'host_booking_notice'
    `;
    const notice = await send(noticeJob);
    expect(notice).toMatchObject({ to: host.email, replyTo: who.email, tag: "host_booking_notice", idempotencyKey: `email_send:${noticeJob.idempotency_key}` });

    const reminderKey = `${res.bookingId}:host_reminder:${host.id}:15`;
    const reminder = await send(await emailJob(res.bookingId, reminderKey), Date.parse(start) - 15 * 60_000);
    expect(reminder).toMatchObject({ to: host.email, replyTo: who.email, tag: "host_booking_reminder", idempotencyKey: `email_send:${reminderKey}` });

    await sql`update app.bookings set status = 'flagged', flagged_reason = 'The Outlook event was moved' where id = ${res.bookingId}`;
    const conflict = await send({
      id: randomUUID(),
      idempotency_key: `host_conflict_flagged:${res.bookingId}:moved`,
      payload: { template: "host_conflict_flagged", bookingId: res.bookingId, recipient: { userId: host.id } },
    });
    expect(conflict).toMatchObject({ to: host.email, replyTo: who.email, tag: "host_conflict_flagged" });
  });

  it("is left out of the Outlook failure alert, which is internal", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id }, IN_PERSON);
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const [upsert] = await sql<{ id: string }[]>`update app.jobs set status = 'dead' where kind = 'graph_event_upsert' and booking_id = ${res.bookingId} returning id`;
    const alert = await send({
      id: randomUUID(),
      idempotency_key: `host_outlook_failed:${res.bookingId}`,
      payload: { template: "host_outlook_failed", bookingId: res.bookingId, recipient: { userId: host.id }, outlook: { operation: "create", jobId: upsert.id } },
    });
    expect(alert).toMatchObject({ to: host.email, tag: "host_outlook_failed" });
    expect(alert).not.toHaveProperty("replyTo");
  });
});

describe("Reply-To of partner emails", () => {
  async function partnerPage(replyTo: string | null) {
    const host = await makeHost(sql, { name: "Rep One" });
    const team = await makeTeam(sql, [host.id], { name: "Pono Capital Group" });
    const ev = await makeEvent(sql, { teamId: team.id }, IN_PERSON);
    await sql`
      insert into app.event_type_sf_settings
        (event_type_id, create_sf_lead, lead_mode, static_values, field_mapping,
         partner_notify_lead_created, partner_email_to, partner_email_bcc, partner_email_reply_to)
      values (${ev.id}, true, 'match_or_create', ${sql.json({ csbs__ISO__c: "001Hp00002abcdeIAA" })}, ${sql.json({})},
              true, ${["partner@example.com"]}::text[], ${[]}::text[], ${replyTo})`;
    const res = await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    return { host, res };
  }

  async function partnerEmail(bookingId: string): Promise<OutgoingEmail> {
    sent.length = 0;
    const job = { id: randomUUID(), idempotency_key: `partner_email:${bookingId}:lead_created`, payload: { bookingId, template: "partner_lead_created" } };
    expect(await handlePartnerEmail(job, ctx)).toEqual({ result: { sent: true, providerId: "re_test" } });
    return sent[0];
  }

  it("keeps the page's Reply-To, or none, and never uses the host's address", async () => {
    const withReply = await partnerPage("reply@example.com");
    const email = await partnerEmail(withReply.res.bookingId);
    expect(email).toMatchObject({ to: ["partner@example.com"], replyTo: "reply@example.com", tag: "partner_lead_created" });
    expect(email.idempotencyKey).toBe(`partner_email:partner_email:${withReply.res.bookingId}:lead_created`);

    await truncateAll(sql);
    const without = await partnerPage(null);
    const plain = await partnerEmail(without.res.bookingId);
    expect(plain).not.toHaveProperty("replyTo");
    expect(JSON.stringify(plain)).not.toContain(without.host.email);
  });
});
