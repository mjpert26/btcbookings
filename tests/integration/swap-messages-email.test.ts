import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import { insertJob, swapHostRows, swapRef } from "../helpers/swap-messages-fixtures";
import type { Sql } from "@/server/db/client";
import { handleEmailSend } from "@/server/email/jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";
import { DeferJobError, PermanentJobError } from "@/server/jobs/types";

/**
 * Emails of a manual host change (spec 2.5 and 9): booking_host_changed to the invitee,
 * host_booking_assigned to the new host and host_booking_removed to the old host. The swap
 * itself is work package B's; these tests write the rows it leaves and the jobs it enqueues.
 */

let sql: Sql;
const sent: OutgoingEmail[] = [];
const ctx = { log: () => {} };
const SF_LEAD = "00Q5e00000AbCdEFGH";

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

async function setup(opts: { mode?: "round_robin" | "collective"; locationType?: "teams" | "phone" } = {}) {
  const admin = await makeUser(sql, { name: "Ada Admin", role: "admin" });
  const ann = await makeUser(sql, { name: "Ann Old", timezone: "America/Chicago" });
  const bob = await makeUser(sql, { name: "Bob New", timezone: "America/Los_Angeles" });
  const cy = await makeUser(sql, { name: "Cy Third" });
  const { eventTypeId } = await makeTeamEventType(sql, { name: "Funding consultation", mode: opts.mode ?? "round_robin", locationType: opts.locationType ?? "phone" });
  const start = new Date(Date.now() + 3 * 86_400_000);
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    start,
    end: new Date(start.getTime() + 1800_000),
    locationType: opts.locationType ?? "phone",
    inviteeName: "Pat Smith",
    inviteeEmail: "pat@example.com",
    inviteePhone: "(212) 555-0142",
    hosts: [{ userId: ann.id, graphEventId: "AAMk-ann" }],
  });
  await sql`update app.bookings set sf_lead_id = ${SF_LEAD} where id = ${bookingId}`;
  await sql`insert into app.booking_answers (booking_id, question_key, value) values (${bookingId}, 'revenue', 'Monthly revenue 90k')`;
  return { admin, ann, bob, cy, eventTypeId, bookingId, start };
}

function emailJob(bookingId: string, template: string, recipient: "invitee" | { userId: string }, swap?: ReturnType<typeof swapRef>) {
  const payload: Record<string, unknown> = { template, bookingId, recipient, ...(swap ? { swap } : {}) };
  const who = recipient === "invitee" ? "invitee" : recipient.userId;
  return insertJob(sql, { kind: "email_send", bookingId, payload, key: `${bookingId}:${template}:${who}:${swap?.swapId ?? "none"}` });
}

function everything(e: OutgoingEmail): string {
  return [e.to, e.replyTo ?? "", e.subject, e.html, e.text].join("\n");
}

describe("booking_host_changed", () => {
  it("tells the invitee the new host, with Reply-To the new host", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const swap = swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "booking_host_changed", "invitee", swap);

    expect(await handleEmailSend(job, ctx)).toEqual({ result: { sent: true, providerId: "re_test" } });
    expect(sent).toHaveLength(1);
    const e = sent[0];
    expect(e.to).toBe("pat@example.com");
    expect(e.replyTo).toBe(s.bob.email);
    expect(e.tag).toBe("booking_host_changed");
    expect(e.idempotencyKey).toBe(`email_send:${job.idempotency_key}`);
    expect(e.subject).toMatch(/^New host: Funding consultation on /);
    expect(e.text).toContain("Bob New is now your host. The time of your meeting has not changed.");
    expect(e.text).toContain("You will receive a new calendar invitation from Bob New; the earlier invitation is cancelled.");
    expect(e.text).not.toContain("Ann Old");
    // No internal or Salesforce identifiers.
    for (const id of [s.bookingId, s.ann.id, s.bob.id, s.admin.id, swap.swapId, SF_LEAD]) expect(everything(e)).not.toContain(id);
  });

  it("is in Spanish for a Spanish booking", async () => {
    const s = await setup();
    await sql`update app.bookings set language = 'es' where id = ${s.bookingId}`;
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await handleEmailSend(await emailJob(s.bookingId, "booking_host_changed", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id })), ctx);
    expect(sent[0].subject).toMatch(/^Nuevo anfitrión: Funding consultation el /);
    expect(sent[0].text).toContain("Bob New es ahora su anfitrión.");
  });

  it("says the organizer sends an updated invitation after a co-host change", async () => {
    const s = await setup({ mode: "collective" });
    const bookingId = await makeBooking(sql, {
      eventTypeId: s.eventTypeId,
      start: new Date(s.start.getTime() + 86_400_000),
      end: new Date(s.start.getTime() + 86_400_000 + 1800_000),
      locationType: "phone",
      hosts: [{ userId: s.ann.id, graphEventId: "AAMk-ann" }, { userId: s.bob.id, role: "collective" }],
    });
    await swapHostRows(sql, { bookingId, fromUserId: s.bob.id, toUserId: s.cy.id });
    await handleEmailSend(await emailJob(bookingId, "booking_host_changed", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.bob.id, toUserId: s.cy.id })), ctx);
    expect(sent[0].text).toContain("Cy Third now joins your meeting as a host.");
    expect(sent[0].text).toContain("Ann Old will send you an updated calendar invitation.");
    expect(sent[0].replyTo).toBe(s.cy.email);
  });

  it("waits for the new organizer's Teams link like the rescheduled email", async () => {
    const s = await setup({ locationType: "teams" });
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await insertJob(sql, { kind: "graph_event_upsert", bookingId: s.bookingId, payload: { bookingId: s.bookingId }, key: `${s.bookingId}:upsert:swap` });
    const job = await emailJob(s.bookingId, "booking_host_changed", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await expect(handleEmailSend(job, ctx)).rejects.toBeInstanceOf(DeferJobError);
    expect(sent).toHaveLength(0);

    // The upsert created the event and stored the link: the email goes out with it.
    await sql`update app.booking_hosts set graph_event_id = 'AAMk-bob' where booking_id = ${s.bookingId} and user_id = ${s.bob.id}`;
    await sql`update app.bookings set online_meeting_url = 'https://teams.microsoft.com/l/meetup-join/bob' where id = ${s.bookingId}`;
    await handleEmailSend(job, ctx);
    expect(sent[0].html).toContain("https://teams.microsoft.com/l/meetup-join/bob");
  });

  it("is skipped as superseded when another swap replaced the new host", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const first = await emailJob(s.bookingId, "booking_host_changed", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.bob.id, toUserId: s.cy.id });
    expect(await handleEmailSend(first, ctx)).toEqual({ result: { skipped: "superseded" } });
    expect(sent).toHaveLength(0);
  });

  it("is skipped for a booking that is no longer live", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await sql`update app.bookings set status = 'cancelled', cancelled_at = now() where id = ${s.bookingId}`;
    const job = await emailJob(s.bookingId, "booking_host_changed", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "status_cancelled" } });
    expect(sent).toHaveLength(0);
  });

  it("refuses a payload without the swap, or addressed to a host", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await expect(handleEmailSend(await emailJob(s.bookingId, "booking_host_changed", "invitee"), ctx)).rejects.toBeInstanceOf(PermanentJobError);
    const toHost = await emailJob(s.bookingId, "booking_host_changed", { userId: s.bob.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await expect(handleEmailSend(toHost, ctx)).rejects.toBeInstanceOf(PermanentJobError);
    expect(sent).toHaveLength(0);
  });
});

describe("host_booking_assigned", () => {
  it("sends the new host the meeting details, headed with who assigned it, whatever their notification setting", async () => {
    const s = await setup();
    await sql`insert into app.user_settings (user_id, notify_host_by_email) values (${s.bob.id}, false)`;
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "host_booking_assigned", { userId: s.bob.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));

    expect(await handleEmailSend(job, ctx)).toEqual({ result: { sent: true, providerId: "re_test" } });
    const e = sent[0];
    expect(e.to).toBe(s.bob.email);
    expect(e.replyTo).toBe("pat@example.com");
    expect(e.tag).toBe("host_booking_assigned");
    expect(e.subject).toMatch(/^Assigned to you: Funding consultation with Pat Smith on /);
    expect(e.html).toContain("A meeting was assigned to you by Ada Admin");
    expect(e.text).toContain("Pacific Standard Time");
    for (const detail of ["pat@example.com", "(212) 555-0142", "Monthly revenue 90k"]) expect(e.text).toContain(detail);
    expect(e.html).toContain(`http://localhost:3000/bookings/${s.bookingId}`);
    expect(everything(e)).not.toContain(SF_LEAD);
  });

  it("is worded for a team admin who took the meeting themselves", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await handleEmailSend(await emailJob(s.bookingId, "host_booking_assigned", { userId: s.bob.id }, swapRef({ actorUserId: s.bob.id, fromUserId: s.ann.id, toUserId: s.bob.id })), ctx);
    expect(sent[0].html).toContain("You assigned this meeting to yourself");
  });

  it("is skipped, with no merchant details sent, when the host was swapped away again", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "host_booking_assigned", { userId: s.bob.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.bob.id, toUserId: s.cy.id });
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "not_a_host" } });
    expect(sent).toHaveLength(0);
  });

  it("is skipped for a deactivated host and a booking that is no longer live", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "host_booking_assigned", { userId: s.bob.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await sql`update app.users set is_active = false where id = ${s.bob.id}`;
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "host_inactive" } });
    await sql`update app.users set is_active = true where id = ${s.bob.id}`;
    await sql`update app.bookings set status = 'cancelled', cancelled_at = now() where id = ${s.bookingId}`;
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "status_cancelled" } });
    expect(sent).toHaveLength(0);
  });

  it("refuses a payload without the swap, or addressed to the invitee", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await expect(handleEmailSend(await emailJob(s.bookingId, "host_booking_assigned", { userId: s.bob.id }), ctx)).rejects.toBeInstanceOf(PermanentJobError);
    const toInvitee = await emailJob(s.bookingId, "host_booking_assigned", "invitee", swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await expect(handleEmailSend(toInvitee, ctx)).rejects.toBeInstanceOf(PermanentJobError);
    expect(sent).toHaveLength(0);
  });
});

describe("host_booking_removed", () => {
  it("tells the old host the page, time, new host and actor, with no merchant details anywhere", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "host_booking_removed", { userId: s.ann.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));

    expect(await handleEmailSend(job, ctx)).toEqual({ result: { sent: true, providerId: "re_test" } });
    const e = sent[0];
    expect(e.to).toBe(s.ann.email);
    expect(e.tag).toBe("host_booking_removed");
    // No Reply-To: replies must not reach the merchant.
    expect(e.replyTo).toBeUndefined();
    expect(e.subject).toMatch(/^Removed: Funding consultation on /);
    expect(e.text).toContain("Central Standard Time");
    expect(e.text).toContain("Bob New");
    expect(e.text).toContain("Ada Admin");
    for (const secret of ["Pat Smith", "pat@example.com", "555-0142", "Monthly revenue", "90k", SF_LEAD, s.bookingId]) {
      expect(everything(e)).not.toContain(secret);
    }
  });

  it("is still sent after the booking was cancelled", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await sql`update app.bookings set status = 'cancelled', cancelled_at = now() where id = ${s.bookingId}`;
    const job = await emailJob(s.bookingId, "host_booking_removed", { userId: s.ann.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { sent: true, providerId: "re_test" } });
  });

  it("is skipped when the host is on the booking again, or was never on it", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    const job = await emailJob(s.bookingId, "host_booking_removed", { userId: s.ann.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.bob.id, toUserId: s.ann.id });
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "not_removed" } });
    const stranger = await emailJob(s.bookingId, "host_booking_removed", { userId: s.cy.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.cy.id, toUserId: s.ann.id }));
    expect(await handleEmailSend(stranger, ctx)).toEqual({ result: { skipped: "not_removed" } });
    expect(sent).toHaveLength(0);
  });

  it("is skipped for a deactivated host and refuses a payload without the swap", async () => {
    const s = await setup();
    await swapHostRows(sql, { bookingId: s.bookingId, fromUserId: s.ann.id, toUserId: s.bob.id });
    await expect(handleEmailSend(await emailJob(s.bookingId, "host_booking_removed", { userId: s.ann.id }), ctx)).rejects.toBeInstanceOf(PermanentJobError);
    await sql`update app.users set is_active = false where id = ${s.ann.id}`;
    const job = await emailJob(s.bookingId, "host_booking_removed", { userId: s.ann.id }, swapRef({ actorUserId: s.admin.id, fromUserId: s.ann.id, toUserId: s.bob.id }));
    expect(await handleEmailSend(job, ctx)).toEqual({ result: { skipped: "host_inactive" } });
    expect(sent).toHaveLength(0);
  });
});
