import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost, makeTeam } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { cancelByInvitee, getBookingByToken, rescheduleByInvitee, rescheduleSlots } from "@/server/booking/manage";
import { SlotTakenError, type BookingInput } from "@/server/booking/types";
import { handleEmailSend } from "@/server/email/jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";
import { sha256Hex } from "@/server/crypto/random";

/**
 * Invitee manage flows end to end at the service level: the rescheduled email (subject, new
 * time, new manage link, no calendar file), the Spanish variant's manage flow, and cancel and
 * reschedule of a collective booking.
 */

let sql: Sql;
const sent: OutgoingEmail[] = [];
const ctx = { log: () => {} };
const APP = "http://localhost:3000";
const TZ = "America/Chicago";

beforeAll(() => {
  sql = connectTestDb(10);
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

function input(owner: BookingInput["owner"], eventSlug: string, start: string, over: Partial<BookingInput> = {}): BookingInput {
  return { owner, eventSlug, language: "en", start, durationMin: 30, ...invitee({ name: "Pat Smith", timezone: TZ }), ...over };
}

async function bookingIdOf(token: string): Promise<string> {
  const [row] = await sql<{ id: string }[]>`select id from app.bookings where manage_token_hash = ${sha256Hex(token)}`;
  return row.id;
}

async function emailJob(bookingId: string, key: string) {
  const [job] = await sql<{ id: string; payload: Record<string, unknown>; idempotency_key: string }[]>`
    select id, payload, idempotency_key from app.jobs
    where booking_id = ${bookingId} and kind = 'email_send' and idempotency_key = ${key}
  `;
  expect(job, key).toBeTruthy();
  return job;
}

/** The booking's Outlook upsert has run, so a Teams confirmation does not wait for the meeting link. */
async function upsertDone(bookingId: string) {
  await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert' and booking_id = ${bookingId}`;
}

async function sendEmail(bookingId: string, key: string): Promise<OutgoingEmail> {
  const before = sent.length;
  await upsertDone(bookingId);
  const out = await handleEmailSend(await emailJob(bookingId, key), ctx);
  expect(out).toMatchObject({ result: { sent: true } });
  expect(sent).toHaveLength(before + 1);
  return sent[sent.length - 1];
}

/** Date and clock time as the invitee reads them, computed independently of the email code. */
function local(iso: string, locale: "en" | "es") {
  const d = DateTime.fromISO(iso, { zone: TZ }).setLocale(locale === "en" ? "en-US" : "es");
  return {
    date: locale === "en" ? d.toFormat("cccc, LLLL d, yyyy") : d.toFormat("cccc, d 'de' LLLL 'de' yyyy"),
    clock: d.toFormat("h:mm"),
  };
}

async function hostRows(bookingId: string) {
  return sql<{ user_id: string; role: string; active: boolean }[]>`
    select user_id, role, active from app.booking_hosts where booking_id = ${bookingId} order by role desc, user_id
  `;
}

async function jobsOf(bookingId: string) {
  return sql<{ kind: string; payload: Record<string, unknown>; status: string; idempotency_key: string }[]>`
    select kind, payload, status, idempotency_key from app.jobs where booking_id = ${bookingId} order by created_at, idempotency_key
  `;
}

describe("rescheduled email", () => {
  it("names the new time and carries the new manage link, with no calendar file", async () => {
    const host = await makeHost(sql, { name: "Dana Host" });
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    const oldStart = futureSlot(2, 15);
    const newStart = futureSlot(3, 18);
    const r1 = await createBooking(input({ kind: "user", slug: host.slug }, ev.slug, oldStart));
    const oldId = await bookingIdOf(r1.token);
    const r2 = await rescheduleByInvitee(r1.token, { start: newStart });
    const newId = await bookingIdOf(r2.token);

    const e = await sendEmail(newId, `${newId}:rescheduled`);
    const now = local(newStart, "en");
    const before = local(oldStart, "en");
    expect(now.date).not.toBe(before.date);
    expect(e.to).toBe((await sql`select invitee_email from app.bookings where id = ${newId}`)[0].invitee_email);
    expect(e.subject).toBe(`Updated: Funding consultation on ${now.date}`);
    expect(e.idempotencyKey).toBe(`email_send:${newId}:rescheduled`);
    expect(e.html).toContain("Your meeting has been updated");
    expect(e.html).toContain(now.date);
    expect(e.html).toContain(now.clock);
    expect(e.html).not.toContain(before.date);
    expect(e.text).toContain(now.date);

    // The new manage link replaces the old one, which no longer works for changes.
    expect(e.html).toContain(`${APP}/b/${r2.token}`);
    expect(e.text).toContain(`${APP}/b/${r2.token}`);
    expect(e.html).not.toContain(r1.token);
    expect(e.html.split(r2.token).length - 1).toBe(1);
    expect(await getBookingByToken(r1.token)).toMatchObject({ status: "rescheduled", canCancel: false, canReschedule: false });

    // Outlook updates the invitee's calendar entry; the email carries no .ics (UX-02).
    expect(e.attachments).toBeUndefined();
    // No internal identifiers in the body.
    expect(e.html).not.toContain(newId);
    expect(e.html).not.toContain(host.id);

    // The original confirmation, if still queued, is not sent for the moved booking.
    expect(await handleEmailSend(await emailJob(oldId, `${oldId}:confirmed`), ctx)).toEqual({ result: { skipped: "status_rescheduled" } });

    // A second reschedule keeps the UID and raises the sequence again.
    const thirdStart = futureSlot(4, 16);
    const r3 = await rescheduleByInvitee(r2.token, { start: thirdStart });
    const thirdId = await bookingIdOf(r3.token);
    const e3 = await sendEmail(thirdId, `${thirdId}:rescheduled`);
    expect(e3.subject).toBe(`Updated: Funding consultation on ${local(thirdStart, "en").date}`);
    expect(e3.attachments).toBeUndefined();
    expect(e3.html).toContain(`${APP}/b/${r3.token}`);
    expect(e3.html).not.toContain(r2.token);
  });
});

describe("Spanish manage flow", () => {
  it("views, reschedules and cancels a Spanish variant booking in Spanish within the Spanish pool", async () => {
    const en = await makeHost(sql, { name: "English Rep" });
    const es = await makeHost(sql, { name: "Luis Rep" });
    const team = await makeTeam(sql, [en.id, es.id]);
    const parent = await makeEvent(sql, { teamId: team.id }, { slug: "consulta", name: "Consultation" });
    const child = await makeEvent(sql, { teamId: team.id }, { slug: "consulta", language: "es", parentId: parent.id, name: "Consulta" });
    await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${parent.id}, ${team.memberIds[en.id]})`;
    await sql`insert into app.event_type_hosts (event_type_id, team_member_id) values (${child.id}, ${team.memberIds[es.id]})`;
    const ref = { kind: "team" as const, slug: team.slug };
    const esPath = `/t/${team.slug}/consulta/es`;

    const r1 = await createBooking(input(ref, "consulta", futureSlot(2, 15), { language: "es", name: "Ana Ejemplo" }));
    const oldId = await bookingIdOf(r1.token);
    expect(await getBookingByToken(r1.token)).toMatchObject({
      status: "confirmed",
      language: "es",
      eventName: "Consulta",
      eventPath: esPath,
      hosts: [{ name: "Luis Rep", photoUrl: null }],
      canCancel: true,
      canReschedule: true,
    });

    // During the meeting the page still shows the booking (and its join link), not "already taken place".
    await sql`update app.bookings set start_at = now() - interval '5 minutes', end_at = now() + interval '25 minutes' where id = ${oldId}`;
    expect(await getBookingByToken(r1.token)).toMatchObject({ status: "confirmed", isPast: true, hasEnded: false, canCancel: false, canReschedule: false });
    await sql`update app.bookings set start_at = now() - interval '31 minutes', end_at = now() - interval '1 minute' where id = ${oldId}`;
    expect(await getBookingByToken(r1.token)).toMatchObject({ isPast: true, hasEnded: true });
    const startAt = new Date(Date.parse(futureSlot(2, 15)));
    await sql`update app.bookings set start_at = ${startAt}, end_at = ${new Date(startAt.getTime() + 30 * 60_000)} where id = ${oldId}`;

    // Reschedule slots come from the Spanish pool's calendar.
    const range = { from: new Date(Date.parse(futureSlot(3, 0))), to: new Date(Date.parse(futureSlot(4, 0))) };
    const slots = await rescheduleSlots(r1.token, range);
    expect(slots.length).toBeGreaterThan(0);
    const newStart = futureSlot(3, 18);
    expect(slots.some((s) => s.start === new Date(newStart).toISOString())).toBe(true);

    const r2 = await rescheduleByInvitee(r1.token, { start: newStart });
    const newId = await bookingIdOf(r2.token);
    expect(r2.view).toMatchObject({ status: "confirmed", language: "es", eventName: "Consulta", eventPath: esPath, hosts: [{ name: "Luis Rep", photoUrl: null }] });
    const [moved] = await sql`select language, event_type_id, rescheduled_from_id from app.bookings where id = ${newId}`;
    expect(moved).toEqual({ language: "es", event_type_id: child.id, rescheduled_from_id: oldId });
    expect((await hostRows(newId)).filter((h) => h.active).map((h) => h.user_id)).toEqual([es.id]);
    expect(await getBookingByToken(r1.token)).toMatchObject({ status: "rescheduled", language: "es" });

    const when = local(newStart, "es");
    const updated = await sendEmail(newId, `${newId}:rescheduled`);
    expect(updated.subject).toBe(`Actualizada: Consulta el ${when.date}`);
    expect(updated.html).toContain('lang="es"');
    expect(updated.html).toContain("Su reunión fue actualizada");
    expect(updated.html).toContain(when.date);
    expect(updated.html).toContain(when.clock);
    expect(updated.html).toContain("Reprogramar o cancelar");
    expect(updated.html).toContain(`${APP}/b/${r2.token}`);
    expect(updated.html).not.toContain(r1.token);
    expect(updated.text).toContain("Estimado(a) Ana Ejemplo:");
    expect(updated.html).not.toMatch(/Your meeting|Reschedule or cancel/);

    const cancelled = await cancelByInvitee(r2.token, "Ya no lo necesito");
    expect(cancelled).toMatchObject({ status: "cancelled", language: "es", canCancel: false, canReschedule: false });
    const notice = await sendEmail(newId, `${newId}:cancelled`);
    expect(notice.subject).toBe(`Cancelada: Consulta el ${when.date}`);
    expect(notice.html).toContain("Su reunión fue cancelada");
    expect(notice.html).toContain(`${APP}${esPath}`);
    expect(notice.html).toContain("Agendar un nuevo horario");
    expect(notice.html).not.toContain(r2.token);
    expect(notice.attachments).toBeUndefined();
  });
});

describe("collective bookings", () => {
  it("cancels and reschedules with every required host", async () => {
    const a = await makeHost(sql, { name: "Ana Host" });
    const b = await makeHost(sql, { name: "Ben Host" });
    const team = await makeTeam(sql, [a.id, b.id]);
    const ev = await makeEvent(sql, { teamId: team.id }, { mode: "collective" });
    const ref = { kind: "team" as const, slug: team.slug };
    const t1 = futureSlot(2, 15);
    const t2 = futureSlot(2, 18);
    const tBusy = futureSlot(3, 15);

    const r1 = await createBooking(input(ref, ev.slug, t1));
    const oldId = await bookingIdOf(r1.token);
    const roles = (await hostRows(oldId)).map((h) => [h.user_id, h.role]);
    expect(new Set(roles.map((r) => r[0]))).toEqual(new Set([a.id, b.id]));
    expect(roles.map((r) => r[1]).sort()).toEqual(["collective", "primary"]);
    // Both hosts' Outlook events exist (as after graph_event_upsert).
    await sql`update app.booking_hosts set graph_event_id = 'evt-' || user_id::text where booking_id = ${oldId}`;

    // One required host busy at the new time: refused, nothing changes.
    await sql`
      insert into app.busy_blocks (user_id, graph_event_id, start_at, end_at, show_as)
      values (${b.id}, 'busy-1', ${tBusy}, ${new Date(Date.parse(tBusy) + 30 * 60_000)}, 'busy')
    `;
    await expect(rescheduleByInvitee(r1.token, { start: tBusy })).rejects.toBeInstanceOf(SlotTakenError);
    expect((await hostRows(oldId)).every((h) => h.active)).toBe(true);
    expect((await sql`select status from app.bookings`).map((r) => r.status)).toEqual(["confirmed"]);

    // Reschedule moves both hosts to the new booking and removes both old Outlook events.
    const r2 = await rescheduleByInvitee(r1.token, { start: t2 });
    const newId = await bookingIdOf(r2.token);
    expect(r2.view.hosts.map((h) => h.name).sort()).toEqual(["Ana Host", "Ben Host"]);
    expect((await hostRows(oldId)).some((h) => h.active)).toBe(false);
    const newHosts = await hostRows(newId);
    expect(newHosts.every((h) => h.active)).toBe(true);
    expect(new Set(newHosts.map((h) => h.user_id))).toEqual(new Set([a.id, b.id]));
    expect(newHosts.map((h) => h.role).sort()).toEqual(["collective", "primary"]);
    const oldJobs = await jobsOf(oldId);
    expect(
      oldJobs
        .filter((j) => j.kind === "graph_event_delete")
        .map((j) => j.payload)
        .sort((x, y) => String(x.userId).localeCompare(String(y.userId))),
    ).toEqual(
      [a.id, b.id].sort().map((userId) => ({ bookingId: oldId, userId, graphEventId: `evt-${userId}` })),
    );
    // Both merchant reminders (24 hours and 1 hour before) of the old booking are cancelled.
    expect(oldJobs.filter((j) => j.payload.template === "booking_reminder").map((j) => j.status)).toEqual(["dead", "dead"]);
    const newKeys = (await jobsOf(newId)).map((j) => j.idempotency_key);
    expect(newKeys).toEqual(expect.arrayContaining([`${newId}:upsert`, `${newId}:rescheduled`, `${newId}:reminder:60`]));

    // The old time is free again for both hosts.
    await expect(createBooking(input(ref, ev.slug, t1))).resolves.toMatchObject({ replayed: false });

    // Cancel releases both hosts and removes both Outlook events.
    await sql`update app.booking_hosts set graph_event_id = 'evt2-' || user_id::text where booking_id = ${newId}`;
    const view = await cancelByInvitee(r2.token, "Not needed");
    expect(view).toMatchObject({ status: "cancelled", canCancel: false });
    expect(view.hosts.map((h) => h.name).sort()).toEqual(["Ana Host", "Ben Host"]);
    expect((await hostRows(newId)).some((h) => h.active)).toBe(false);
    const cancelJobs = await jobsOf(newId);
    expect(
      cancelJobs
        .filter((j) => j.kind === "graph_event_delete")
        .map((j) => j.payload.graphEventId)
        .sort(),
    ).toEqual([`evt2-${a.id}`, `evt2-${b.id}`].sort());
    expect(cancelJobs.filter((j) => j.payload.template === "booking_reminder").map((j) => j.status)).toEqual(["dead", "dead"]);
    expect(cancelJobs.some((j) => j.idempotency_key === `${newId}:cancelled`)).toBe(true);
    await expect(createBooking(input(ref, ev.slug, t2))).resolves.toMatchObject({ replayed: false });

    // Collective bookings do not count toward round-robin rotation.
    const counters = await sql<{ rr_assignment_count: number }[]>`select rr_assignment_count from app.team_members`;
    expect(counters.map((c) => c.rr_assignment_count)).toEqual([0, 0]);
  });
});
