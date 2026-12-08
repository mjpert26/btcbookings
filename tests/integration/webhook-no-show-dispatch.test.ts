import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { encryptSecret } from "@/server/crypto/aes";
import { handleWebhookDeliver, handleWebhookDispatch } from "@/server/webhooks/jobs";
import { signatureFor } from "@/server/webhooks/sign";
import type { NoShowWebhookBody } from "@/server/webhooks/payload";

/**
 * Dispatch of the no-show webhook events (spec 10, A25): the dispatcher sends the slim body built
 * from the row the trigger named (noShowId), never the full booking body, and rep events never
 * reach an endpoint limited to a team.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const SECRET = "whsec_no_show_dispatch_secret";
const HOUR = 3_600_000;
const REP_EVENTS_UNSCOPED = "check (team_id is null or not (events && array['booking.rep_no_show', 'booking.rep_no_show_cleared']::text[]))";

async function endpoint(events: string[], teamId: string | null = null): Promise<string> {
  const id = randomUUID();
  await sql`
    insert into app.webhook_endpoints (id, url, events, team_id, secret_enc, secret_prefix)
    values (${id}, 'https://hooks.example.com/btc', ${events}, ${teamId}, ${encryptSecret(SECRET, id)}, ${SECRET.slice(0, 12)})
  `;
  return id;
}

async function world() {
  const host = await makeUser(sql, { name: "Hal Host" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    hosts: [{ userId: host.id }],
    start: new Date(Date.now() - HOUR),
    end: new Date(Date.now() - HOUR / 2),
    inviteeName: "Jane Merchant",
    inviteeEmail: "jane.merchant@example.com",
  });
  return { host, teamId, bookingId };
}

/** Runs a no-show function as the user (claims set on the service connection). */
async function asUser(userId: string, query: (tx: Sql) => Promise<unknown>) {
  await sql.begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${JSON.stringify({ sub: userId })}, true)`;
    await query(tx as unknown as Sql);
  });
}
const mark = (userId: string, bookingId: string) => asUser(userId, (tx) => tx`select * from app.mark_merchant_no_show(${bookingId}, 'Called twice, no answer', 'web')`);
const undo = (userId: string, bookingId: string) => asUser(userId, (tx) => tx`select app.undo_merchant_no_show(${bookingId}, 'Marked the wrong meeting')`);

async function repRow(bookingId: string, userId: string): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', 'notify') returning id
  `;
  return r.id;
}

const dispatchJobs = () =>
  sql<{ payload: Record<string, unknown> }[]>`select payload from app.jobs where kind = 'webhook_dispatch' order by created_at, idempotency_key`;

/** Runs every dispatch job and returns the deliveries, oldest first. */
async function dispatchAll() {
  for (const job of await dispatchJobs()) await handleWebhookDispatch(job, { sql });
  return sql<{ id: string; endpoint_id: string; event: string; payload: NoShowWebhookBody }[]>`
    select id, endpoint_id, event, payload from app.webhook_deliveries order by created_at, event
  `;
}

describe("no-show webhook dispatch", () => {
  it("delivers two correct slim bodies for a mark undone before dispatch", async () => {
    const w = await world();
    await endpoint(["booking.no_show", "booking.no_show_removed"]);
    await mark(w.host.id, w.bookingId);
    await undo(w.host.id, w.bookingId);
    const deliveries = await dispatchAll();
    expect(deliveries.map((d) => [d.event, d.payload.type, d.payload.data.noShow.removedBy])).toEqual([
      ["booking.no_show", "booking.no_show", null],
      ["booking.no_show_removed", "booking.no_show_removed", "host"],
    ]);
    expect(deliveries[0].payload.data.noShow.id).toBe(deliveries[1].payload.data.noShow.id);
    for (const d of deliveries) {
      const text = JSON.stringify(d.payload);
      for (const s of ["Jane Merchant", "jane.merchant@example.com", "Called twice", "Marked the wrong meeting", '"invitee"']) expect(text).not.toContain(s);
    }
  });

  it("tells a merchant row and a rep row on one booking apart", async () => {
    const w = await world();
    await endpoint(["booking.no_show", "booking.rep_no_show"]);
    const repId = await repRow(w.bookingId, w.host.id);
    await mark(w.host.id, w.bookingId);
    const deliveries = await dispatchAll();
    const byEvent = Object.fromEntries(deliveries.map((d) => [d.event, d.payload.data.noShow]));
    expect(byEvent["booking.rep_no_show"]).toMatchObject({ id: repId, kind: "rep", userId: w.host.id });
    expect(byEvent["booking.no_show"]).toMatchObject({ kind: "merchant", userId: null });
    expect(byEvent["booking.no_show"].id).not.toBe(repId);
  });

  it("sends merchant events to the booking's team endpoints and rep events only to endpoints for all pages", async () => {
    const w = await world();
    const other = await makeTeamEventType(sql);
    const unscoped = await endpoint(["booking.no_show", "booking.rep_no_show"]);
    const team = await endpoint(["booking.no_show"], w.teamId);
    await endpoint(["booking.no_show"], other.teamId);
    // A team-limited endpoint subscribed to rep events exists only if the constraint is bypassed;
    // the dispatcher still leaves it out.
    await sql.unsafe("alter table app.webhook_endpoints drop constraint webhook_endpoints_rep_events_unscoped");
    try {
      const leaky = await endpoint(["booking.rep_no_show"], w.teamId);
      await repRow(w.bookingId, w.host.id);
      await mark(w.host.id, w.bookingId);
      const deliveries = await dispatchAll();
      const to = (event: string) => deliveries.filter((d) => d.event === event).map((d) => d.endpoint_id).sort();
      expect(to("booking.no_show")).toEqual([unscoped, team].sort());
      expect(to("booking.rep_no_show")).toEqual([unscoped]);
      expect(to("booking.rep_no_show")).not.toContain(leaky);
    } finally {
      await sql`delete from app.webhook_endpoints where team_id is not null and events && array['booking.rep_no_show']::text[]`;
      await sql.unsafe(`alter table app.webhook_endpoints add constraint webhook_endpoints_rep_events_unscoped ${REP_EVENTS_UNSCOPED}`);
    }
  });

  it("delivers the slim body signed with the endpoint's secret", async () => {
    const w = await world();
    await endpoint(["booking.no_show"]);
    await mark(w.host.id, w.bookingId);
    const [delivery] = await dispatchAll();
    const calls: { init: { headers: Record<string, string>; body: string } }[] = [];
    const out = await handleWebhookDeliver(
      { payload: { deliveryId: delivery.id }, attempts: 1, max_attempts: 8 },
      { log: () => undefined },
      {
        sql,
        lookup: async () => ["93.184.216.34"],
        now: () => 1_700_000_000_000,
        fetch: async (_url, init) => (calls.push({ init: init as never }), { status: 204, headers: new Headers() }),
      },
    );
    expect(out).toEqual({ result: { status: 204 } });
    const { headers, body } = calls[0].init;
    expect(headers["BTC-Webhook-Event"]).toBe("booking.no_show");
    expect(headers["BTC-Signature"]).toBe(`t=1700000000,v1=${signatureFor(SECRET, 1700000000, body)}`);
    expect(JSON.parse(body)).toEqual(delivery.payload);
    expect(body).not.toContain("jane.merchant@example.com");
  });

  it("skips a no-show event without a row id and keeps the full body for booking events", async () => {
    const w = await world();
    await endpoint(["booking.no_show", "booking.cancelled"]);
    const noRow = { bookingId: w.bookingId, event: "booking.no_show", eventId: randomUUID(), occurredAt: new Date().toISOString() };
    expect(await handleWebhookDispatch({ payload: noRow }, { sql })).toEqual({ result: { skipped: "no_show_body_unavailable" } });
    await sql`update app.bookings set status = 'cancelled' where id = ${w.bookingId}`;
    const [cancelled] = await dispatchAll();
    expect(cancelled.event).toBe("booking.cancelled");
    expect(JSON.stringify(cancelled.payload)).toContain("jane.merchant@example.com");
  });
});
