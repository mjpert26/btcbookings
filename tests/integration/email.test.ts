import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { cancelByInvitee } from "@/server/booking/manage";
import { handleEmailSend } from "@/server/email/jobs";
import { sendEmail, setEmailTransport, type OutgoingEmail, type ResendLike } from "@/server/email/send";
import { runJobs } from "@/server/jobs/worker";
import { emailHandlers } from "@/server/email/jobs";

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

async function emailJob(bookingId: string, key: string) {
  const [job] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
    select id, payload, idempotency_key from app.jobs where booking_id = ${bookingId} and kind = 'email_send' and idempotency_key = ${key}
  `;
  return job;
}

/** The booking's Outlook upsert has run, so a Teams confirmation does not wait for the meeting link. */
async function upsertDone(bookingId: string) {
  await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert' and booking_id = ${bookingId}`;
}

describe("email_send handler", () => {
  it("renders the English confirmation with the manage link and no calendar file", async () => {
    const host = await makeHost(sql, { name: "Dana Host" });
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    const who = invitee({ name: "Pat Smith" });
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...who });
    const [b] = await sql`select id from app.bookings`;
    await upsertDone(b.id);
    const out = await handleEmailSend(await emailJob(b.id, `${b.id}:confirmed`), ctx);
    expect(out).toEqual({ result: { sent: true, providerId: "re_test" } });
    expect(sent).toHaveLength(1);
    const e = sent[0];
    expect(e.to).toBe(who.email);
    expect(e.subject).toMatch(/^Confirmed: Funding consultation on /);
    expect(e.html).toContain("Your meeting is confirmed");
    expect(e.html).toContain("Dana Host");
    expect(e.html).toContain(`http://localhost:3000/b/${res.token}`);
    expect(e.html).toContain("http://localhost:3000/brand/btc-logo.png");
    expect(e.text).toContain("Hello Pat Smith,");
    // Outlook sends the calendar invitation; the email carries no .ics (UX-02).
    expect(e.attachments).toBeUndefined();
    expect(e.text).toContain("Your host sends the calendar invitation in a separate email.");
    expect(e.idempotencyKey).toBe(`email_send:${b.id}:confirmed`);
    // No internal identifiers leak into the email body.
    expect(e.html).not.toContain(host.id);
    expect(e.html).not.toContain(b.id);
  });

  it("renders Spanish for a Spanish variant booking", async () => {
    const host = await makeHost(sql, { name: "Luis Host" });
    const team = await makeTeam(sql, [host.id]);
    const parent = await makeEvent(sql, { teamId: team.id }, { slug: "consulta", name: "Consultation" });
    await makeEvent(sql, { teamId: team.id }, { slug: "consulta", language: "es", parentId: parent.id, name: "Consulta" });
    await createBooking({ owner: { kind: "team", slug: team.slug }, eventSlug: "consulta", language: "es", start: futureSlot(3), durationMin: 30, ...invitee({ name: "Ana" }) });
    const [b] = await sql`select id from app.bookings`;
    await upsertDone(b.id);
    await handleEmailSend(await emailJob(b.id, `${b.id}:confirmed`), ctx);
    const e = sent[0];
    expect(e.subject).toMatch(/^Confirmada: Consulta el /);
    expect(e.html).toContain("Su reunión está confirmada");
    expect(e.html).toContain('lang="es"');
    expect(e.text).toContain("Estimado(a) Ana:");
    expect(e.html).toMatch(/(lunes|martes|miércoles|jueves|viernes|sábado|domingo)/);
    expect(e.html).toContain("Reprogramar o cancelar");
  });

  it("skips confirmations and reminders for cancelled bookings but sends the cancellation", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const res = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const [b] = await sql`select id from app.bookings`;
    const confirmJob = await emailJob(b.id, `${b.id}:confirmed`);
    const reminderJob = await emailJob(b.id, `${b.id}:reminder:60`);
    await cancelByInvitee(res.token, undefined);
    expect(await handleEmailSend(confirmJob, ctx)).toEqual({ result: { skipped: "status_cancelled" } });
    expect(await handleEmailSend(reminderJob, ctx)).toEqual({ result: { skipped: "status_cancelled" } });
    const out = await handleEmailSend(await emailJob(b.id, `${b.id}:cancelled`), ctx);
    expect(out).toMatchObject({ result: { sent: true } });
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toMatch(/^Cancelled: /);
    expect(sent[0].attachments).toBeUndefined();
    expect(sent[0].html).not.toContain(res.token);
  });

  it("skips reminders that would fire early because the start moved", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee() });
    const [b] = await sql`select id from app.bookings`;
    const job = await emailJob(b.id, `${b.id}:reminder:60`);
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "start_moved" } });
    const due = Date.parse(futureSlot(3)) - 60 * 60_000;
    expect(await handleEmailSend(job, ctx, { now: due + 1000 })).toMatchObject({ result: { sent: true } });
    expect(sent[0].subject).toMatch(/^Reminder: /);
  });

  it("sends the host notice in English to opted-in hosts, and the worker drains email jobs", async () => {
    const host = await makeHost(sql, { notifyByEmail: true, name: "Host Person" });
    const ev = await makeEvent(sql, { userId: host.id }, { language: "en" });
    await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(3), durationMin: 30, ...invitee({ name: "Ivy" }) });
    const [b] = await sql`select id from app.bookings`;
    await upsertDone(b.id);
    const report = await runJobs(emailHandlers, { kinds: ["email_send"], sql });
    // Confirmation and host notice are due now; reminders are delayed.
    expect(report.succeeded).toBe(2);
    const notice = sent.find((e) => e.to === host.email)!;
    expect(notice.subject).toMatch(/^New booking: Intro call with Ivy on /);
    expect(notice.html).toContain("New meeting booked");
  });
});

describe("sendEmail", () => {
  function fakeResend() {
    const payloads: Record<string, unknown>[] = [];
    const options: unknown[] = [];
    const factory = (): ResendLike => ({
      emails: {
        send: (async (payload: Record<string, unknown>, opts: unknown) => {
          payloads.push(payload);
          options.push(opts);
          return { data: { id: "em_test" }, error: null, headers: null };
        }) as unknown as ResendLike["emails"]["send"],
      },
    });
    return { factory, payloads, options };
  }
  const config = { RESEND_API_KEY: "re_test_key", EMAIL_FROM: "BTC Scheduler <scheduling@example.com>" };

  it("passes several recipients, BCC and Reply-To to Resend", async () => {
    setEmailTransport(null);
    const resend = fakeResend();
    const res = await sendEmail(
      {
        to: ["partner@example.com", "ops@example.com"],
        bcc: ["audit@example.com"],
        replyTo: "support@example.com",
        subject: "Meeting Booked - Ana Ruiz (Ruiz Bakery)",
        html: "<p>x</p>",
        text: "x",
        idempotencyKey: "partner_email:k1",
        tag: "partner_lead_created",
      },
      { config, resend: resend.factory },
    );
    expect(res).toEqual({ id: "em_test", skipped: false });
    expect(resend.payloads[0]).toMatchObject({
      from: config.EMAIL_FROM,
      to: ["partner@example.com", "ops@example.com"],
      bcc: ["audit@example.com"],
      replyTo: "support@example.com",
      subject: "Meeting Booked - Ana Ruiz (Ruiz Bakery)",
    });
    expect(resend.options[0]).toEqual({ idempotencyKey: "partner_email:k1" });
  });

  it("leaves BCC and Reply-To out for a single-recipient email", async () => {
    setEmailTransport(null);
    const resend = fakeResend();
    await sendEmail({ to: "invitee@example.com", subject: "Hi", html: "", text: "", idempotencyKey: "k2", tag: "booking_confirmed" }, { config, resend: resend.factory });
    expect(resend.payloads[0].to).toBe("invitee@example.com");
    expect(resend.payloads[0]).not.toHaveProperty("bcc");
    expect(resend.payloads[0]).not.toHaveProperty("replyTo");
  });

  it("logs only a redacted first recipient and a count without an API key", async () => {
    setEmailTransport(null);
    const lines: string[] = [];
    const info = console.info;
    console.info = (line: string) => void lines.push(line);
    try {
      const res = await sendEmail(
        { to: ["partner@example.com", "ops@example.com"], subject: "x", html: "", text: "", idempotencyKey: "k3", tag: "partner_lead_created" },
        { config: { RESEND_API_KEY: "", EMAIL_FROM: config.EMAIL_FROM } },
      );
      expect(res).toEqual({ id: null, skipped: true });
    } finally {
      console.info = info;
    }
    expect(lines).toEqual(["[email] RESEND_API_KEY not set; not sent: partner_lead_created to p***@example.com (+1)"]);
  });
});
