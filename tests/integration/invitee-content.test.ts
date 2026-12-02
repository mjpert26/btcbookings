import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { installGraphMock, json, resetGraph, type GraphMock } from "../helpers/graph-mock";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { handleEmailSend } from "@/server/email/jobs";
import { setEmailTransport, type OutgoingEmail } from "@/server/email/send";
import { DEFAULT_EMAIL_FROM } from "@/server/env";
import { enqueue } from "@/server/jobs/queue";
import { runJobs } from "@/server/jobs/worker";
import { graphHandlers } from "@/server/graph/jobs";
import type { EventPayload } from "@/server/graph/event-payload";
import { brand } from "@/theme/brand";
import { GET as icsGET } from "@/app/(public)/b/[token]/ics/route";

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

describe("Outlook event body language (I18N-03)", () => {
  const start = new Date("2026-10-20T15:00:00Z");
  const end = new Date("2026-10-20T15:30:00Z");

  async function upsertBody(language: "en" | "es"): Promise<string> {
    const host = await makeUser(sql, { name: "Hana Host" });
    const et = await makeIndividualEventType(sql, host.id, { name: "Consulta" });
    const bookingId = await makeBooking(sql, { eventTypeId: et, start, end, hosts: [{ userId: host.id }] });
    await sql`update app.bookings set language = ${language} where id = ${bookingId}`;
    mock.on("GET", /\/me\/events\?/, json(200, { value: [] }));
    mock.on("POST", /\/me\/events$/, json(201, { id: "evt-1", iCalUId: "ical-1", onlineMeeting: { joinUrl: "https://teams.example/j" } }));
    await enqueue(sql, { kind: "graph_event_upsert", payload: { bookingId }, idempotencyKey: `upsert-${language}` });
    await runJobs(graphHandlers, { sql, deadlineMs: 5000 });
    const [job] = await sql`select status, last_error from app.jobs where idempotency_key = ${`upsert-${language}`}`;
    expect({ status: job.status, error: job.last_error }).toEqual({ status: "succeeded", error: null });
    return (mock.callsTo("POST", /\/me\/events$/)[0].body as EventPayload).body.content;
  }

  it("writes the body of a Spanish booking in Spanish, with the company name", async () => {
    const body = await upsertBody("es");
    expect(body).toContain(`Consulta: reunión agendada a través del servicio de citas de ${brand.name}.`);
    expect(body).toContain("<strong>Invitado</strong>");
    expect(body).not.toContain("BTC Scheduler");
  });

  it("writes the body of an English booking in English, with the company name", async () => {
    const body = await upsertBody("en");
    expect(body).toContain(`Consulta booked through ${brand.name} scheduling.`);
    expect(body).toContain("<strong>Invitee</strong>");
    expect(body).not.toContain("BTC Scheduler");
  });
});

describe("calendar file (UX-02)", () => {
  async function confirmedBooking() {
    const host = await makeHost(sql, { name: "Dana Host" });
    const ev = await makeEvent(sql, { userId: host.id }, { name: "Funding consultation" });
    const res = await createBooking({
      owner: { kind: "user", slug: host.slug },
      eventSlug: ev.slug,
      language: "en",
      start: futureSlot(3),
      durationMin: 30,
      ...invitee({ name: "Pat Smith" }),
    });
    const [b] = await sql`select id from app.bookings`;
    // The Outlook upsert has run, so the Teams confirmation does not wait for the meeting link.
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_event_upsert' and booking_id = ${b.id}`;
    return { bookingId: b.id as string, token: res.token };
  }

  it("is not attached to the confirmation or rescheduled email, because Outlook sends the invitation", async () => {
    const { bookingId } = await confirmedBooking();
    for (const key of [`${bookingId}:confirmed`, `${bookingId}:rescheduled`]) {
      await handleEmailSend(
        { id: key, idempotency_key: key, payload: { template: key.endsWith("confirmed") ? "booking_confirmed" : "booking_rescheduled", bookingId, recipient: "invitee" } },
        { log: () => {} },
      );
    }
    expect(sent).toHaveLength(2);
    for (const e of sent) {
      expect(e.attachments).toBeUndefined();
      expect(e.html).not.toContain("/ics");
      expect(e.text).not.toContain("/ics");
    }
  });

  it("is still served at /b/{token}/ics, with an ORGANIZER line naming the host and the sending address", async () => {
    const { token } = await confirmedBooking();
    const res = await icsGET(new Request(`http://localhost:3000/b/${token}/ics`), { params: Promise.resolve({ token }) } as never);
    expect(res.status).toBe(200);
    const ics = (await res.text()).replace(/\r\n[ \t]/g, "");
    const organizer = ics.split("\r\n").filter((l) => l.startsWith("ORGANIZER"));
    // EMAIL_FROM is not set in the test environment, so the sender is the default address.
    expect(organizer).toEqual([`ORGANIZER;CN="Dana Host":MAILTO:${DEFAULT_EMAIL_FROM.replace(/^.*<|>$/g, "")}`]);
  });
});
