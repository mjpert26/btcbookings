import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { loadActiveUser, type SessionUser } from "@/server/auth/session";
import { markMerchantNoShow, MerchantNoShowError, undoMerchantNoShow, type MerchantNoShowActor } from "@/server/no-shows/service";

/**
 * Merchant no-show service (spec 6.2, A12, A23): marks and undos run as the caller under
 * row-level security through app.mark_merchant_no_show and app.undo_merchant_no_show, with the
 * booking audit entry in the same transaction. Hosts may act from the start until 7 days after
 * the end, admins any time; nobody while an admin is signed in as someone.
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

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (ms: number) => new Date(Date.now() + ms);

async function session(id: string): Promise<SessionUser> {
  return (await loadActiveUser(sql, id))!;
}
const web = (user: SessionUser): MerchantNoShowActor => ({ user, surface: "web" });

/** A team page booking (host, page-team admin), plus an individual page whose owner is not the host. */
async function world(opts: { startMs?: number; endMs?: number } = {}) {
  const admin = await session((await makeUser(sql, { role: "admin", name: "Ada Admin" })).id);
  const manager = await session((await makeUser(sql, { role: "manager" })).id);
  const host = await session((await makeUser(sql, { name: "Hal Host" })).id);
  const teamAdmin = await session((await makeUser(sql)).id);
  const owner = await session((await makeUser(sql)).id);
  const ownHost = await session((await makeUser(sql)).id);
  const agent = await session((await makeUser(sql)).id);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const start = at(opts.startMs ?? -HOUR);
  const end = at(opts.endMs ?? -HOUR / 2);
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start, end });
  const ownPage = await makeIndividualEventType(sql, owner.id);
  const ownBooking = await makeBooking(sql, { eventTypeId: ownPage, hosts: [{ userId: ownHost.id }], start, end });
  return { admin, manager, host, teamAdmin, owner, ownHost, agent, bookingId, ownBooking };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MerchantNoShowError);
  return (err as MerchantNoShowError).code;
}

const rows = (bookingId: string) =>
  sql<{ kind: string; marked_by_role: string; source: string; note: string | null; undone_at: Date | null; undone_by_role: string | null; undo_reason: string | null }[]>`
    select kind, marked_by_role, source, note, undone_at, undone_by_role, undo_reason from app.booking_no_shows where booking_id = ${bookingId} order by created_at
  `;
const entries = (bookingId: string) =>
  sql<{ action: string; actor_user_id: string | null; via: string; after: Record<string, unknown> | null; impersonator_user_id: string | null }[]>`
    select action, actor_user_id, via, after, impersonator_user_id from app.audit_log where entity_id = ${bookingId} order by created_at
  `;

describe("who may mark and undo", () => {
  it("lets an active host mark and undo from the start until 7 days after the end", async () => {
    const w = await world({ startMs: -6.9 * DAY - HOUR, endMs: -6.9 * DAY });
    const marked = await markMerchantNoShow(web(w.host), w.bookingId, "  Merchant never joined  ");
    expect(marked).toMatchObject({ created: true, noShows: { merchant: { id: marked.noShowId, markedBy: { id: w.host.id, name: "Hal Host" }, source: "web", note: "Merchant never joined" }, rep: null } });
    const undone = await undoMerchantNoShow(web(w.host), w.bookingId, "Marked the wrong booking");
    expect(undone).toEqual({ noShowId: marked.noShowId, noShows: { merchant: null, rep: null } });
    expect(await rows(w.bookingId)).toMatchObject([{ kind: "merchant", marked_by_role: "host", source: "web", undone_by_role: "host", undo_reason: "Marked the wrong booking" }]);
  });

  it("refuses the host more than 7 days after the end and lets an admin mark any time", async () => {
    const w = await world({ startMs: -30 * DAY - HOUR, endMs: -30 * DAY });
    expect(await refusal(markMerchantNoShow(web(w.host), w.bookingId))).toBe("forbidden");
    const marked = await markMerchantNoShow(web(w.admin), w.bookingId);
    expect(marked.created).toBe(true);
    expect(await rows(w.bookingId)).toMatchObject([{ marked_by_role: "admin" }]);
    expect(await refusal(undoMerchantNoShow(web(w.host), w.bookingId))).toBe("forbidden");
  });

  it("refuses team admins, page owners and managers, and hides the booking from others", async () => {
    const w = await world();
    expect(await refusal(markMerchantNoShow(web(w.teamAdmin), w.bookingId))).toBe("forbidden");
    expect(await refusal(markMerchantNoShow(web(w.manager), w.bookingId))).toBe("forbidden");
    expect(await refusal(markMerchantNoShow(web(w.owner), w.ownBooking))).toBe("forbidden");
    expect(await refusal(markMerchantNoShow(web(w.agent), w.bookingId))).toBe("not_found");
    // A host who was reassigned away can no longer read the booking.
    await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${w.ownBooking}`;
    expect(await refusal(markMerchantNoShow(web(w.ownHost), w.ownBooking))).toBe("not_found");
    expect(await refusal(markMerchantNoShow(web(w.host), "00000000-0000-4000-8000-000000000000"))).toBe("not_found");
    expect(await refusal(undoMerchantNoShow(web(w.host), "not-a-booking-id"))).toBe("not_found");
    expect(await rows(w.bookingId)).toEqual([]);
    expect(await rows(w.ownBooking)).toEqual([]);
  });

  it("refuses before the start, bookings that are not live, and imported bookings", async () => {
    const future = await world({ startMs: HOUR, endMs: 1.5 * HOUR });
    expect(await refusal(markMerchantNoShow(web(future.admin), future.bookingId))).toBe("not_started");
    const w = await world();
    await sql`update app.bookings set status = 'cancelled' where id = ${w.bookingId}`;
    expect(await refusal(markMerchantNoShow(web(w.admin), w.bookingId))).toBe("not_live");
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.ownBooking}`;
    expect(await refusal(markMerchantNoShow(web(w.admin), w.ownBooking))).toBe("imported");
  });

  it("refuses while an admin is signed in as someone, before anything is written", async () => {
    const w = await world();
    const asHost: SessionUser = { ...w.host, impersonator: { id: w.admin.id, name: w.admin.name, expiresAt: at(HOUR) } };
    expect(await refusal(markMerchantNoShow(web(asHost), w.bookingId))).toBe("impersonating");
    await markMerchantNoShow(web(w.host), w.bookingId);
    expect(await refusal(undoMerchantNoShow(web(asHost), w.bookingId))).toBe("impersonating");
    expect(await rows(w.bookingId)).toMatchObject([{ undone_at: null }]);
    expect((await entries(w.bookingId)).map((e) => e.action)).toEqual(["booking.merchant_no_show"]);
  });

  it("refuses a note over 500 characters and undo without a mark", async () => {
    const w = await world();
    expect(await refusal(markMerchantNoShow(web(w.host), w.bookingId, "x".repeat(501)))).toBe("invalid_request");
    expect(await refusal(undoMerchantNoShow(web(w.host), w.bookingId))).toBe("not_marked");
  });
});

describe("audit", () => {
  it("writes one entry per created mark with actor and channel, never the note, and an entry per undo", async () => {
    const w = await world();
    const first = await markMerchantNoShow({ user: w.host, surface: "api" }, w.bookingId, "Called twice, no answer");
    const replay = await markMerchantNoShow({ user: w.host, surface: "api" }, w.bookingId, "Another note");
    expect(replay).toMatchObject({ noShowId: first.noShowId, created: false });
    await undoMerchantNoShow({ user: w.host, surface: "mcp" }, w.bookingId, "Merchant joined late");
    expect(await entries(w.bookingId)).toEqual([
      { action: "booking.merchant_no_show", actor_user_id: w.host.id, via: "api", after: { noShowId: first.noShowId, source: "api" }, impersonator_user_id: null },
      { action: "booking.merchant_no_show_undo", actor_user_id: w.host.id, via: "mcp", after: { noShowId: first.noShowId, reason: "Merchant joined late" }, impersonator_user_id: null },
    ]);
    expect(JSON.stringify(await entries(w.bookingId))).not.toContain("Called twice");
    expect(await rows(w.bookingId)).toMatchObject([{ source: "api", note: "Called twice, no answer" }]);
  });
});

describe("disputes", () => {
  async function repRow(bookingId: string, userId: string, mode: "record" | "notify") {
    const [r] = await sql<{ id: string }[]>`
      insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode)
      values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}) returning id
    `;
    return r.id;
  }
  const rep = async (id: string) =>
    (await sql<{ disputed_at: Date | null; disputed_by: string | null; dispute_closed_at: Date | null }[]>`
      select disputed_at, disputed_by, dispute_closed_at from app.booking_no_shows where id = ${id}
    `)[0];

  it("raises a dispute on a record-mode rep row without telling the host", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "record");
    const marked = await markMerchantNoShow(web(w.host), w.bookingId);
    expect(marked.created).toBe(true);
    expect(marked.noShows.rep).toBeNull();
    expect(JSON.stringify(marked)).not.toContain(repId);
    expect(await rep(repId)).toMatchObject({ disputed_by: w.host.id, dispute_closed_at: null });
    expect((await rep(repId)).disputed_at).not.toBeNull();
    const booking = await entries(w.bookingId);
    expect(booking.map((e) => e.action)).toEqual(["booking.merchant_no_show"]);
    expect(JSON.stringify(booking)).not.toContain(repId);
    const [dispute] = await sql`select action, entity_type, entity_id, actor_user_id from app.audit_log where action = 'rep_no_show.dispute'`;
    expect(dispute).toEqual({ action: "rep_no_show.dispute", entity_type: "rep_no_show", entity_id: repId, actor_user_id: w.host.id });
  });

  it("shows a notify-mode rep row as disputed to the host, and withdraws the dispute on undo", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "notify");
    const marked = await markMerchantNoShow(web(w.host), w.bookingId);
    expect(marked.noShows.rep).toMatchObject({ id: repId, mode: "notify", disputeClosedAt: null });
    expect(marked.noShows.rep?.disputedAt).not.toBeNull();
    const undone = await undoMerchantNoShow(web(w.host), w.bookingId);
    expect(undone.noShows.rep?.disputeClosedAt).not.toBeNull();
    expect((await rep(repId)).dispute_closed_at).not.toBeNull();
  });
});

describe("side effects", () => {
  it("sends nothing to Salesforce, Slack or email; only subscribed webhooks get a job", async () => {
    const w = await world();
    await markMerchantNoShow(web(w.host), w.bookingId);
    await undoMerchantNoShow(web(w.host), w.bookingId);
    expect(await sql`select kind from app.jobs`).toEqual([]);

    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/btc', ${["booking.no_show", "booking.no_show_removed"]}, 'x', 'whsec_x')`;
    await markMerchantNoShow(web(w.admin), w.ownBooking);
    await undoMerchantNoShow(web(w.admin), w.ownBooking);
    const jobs = await sql<{ kind: string; event: string }[]>`select kind, payload ->> 'event' as event from app.jobs order by created_at`;
    expect(jobs).toEqual([
      { kind: "webhook_dispatch", event: "booking.no_show" },
      { kind: "webhook_dispatch", event: "booking.no_show_removed" },
    ]);
  });
});
