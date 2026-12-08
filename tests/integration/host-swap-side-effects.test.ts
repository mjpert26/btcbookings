import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { swapBookingHost } from "@/server/booking/swap";
import { enqueueAgentReminders, loadReminderSettings } from "@/server/booking/side-effects";
import { actorOf, busyAt, live, swapWorld } from "./host-swap-world";

/**
 * The outbox jobs of a swap (spec 2.5; A7, A8): Outlook, emails to the invitee and both hosts,
 * reminders, Slack (following its settings), the admin channel post, and the Salesforce owner
 * sync only when the switch and the page's settings allow it.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb(10);
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const SWAP = "0b6c8a1e-2f3d-4e5a-9b7c-1d2e3f4a5b6c";

type JobRow = { kind: string; idempotency_key: string; payload: Record<string, unknown>; run_at: Date; status: string; last_error: string | null };

async function jobs(bookingId: string): Promise<JobRow[]> {
  return sql<JobRow[]>`
    select kind, idempotency_key, payload, run_at, status, last_error from app.jobs where booking_id = ${bookingId} order by run_at, idempotency_key
  `;
}

const keysOf = (rows: JobRow[], kind: string) => rows.filter((j) => j.kind === kind).map((j) => j.idempotency_key).sort();

async function setting(key: string, value: string) {
  await sql`insert into app.integration_settings (key, is_secret, value_plain) values (${key}, false, ${value}) on conflict (key) do update set value_plain = excluded.value_plain`;
}

describe("a primary swap with every switch and setting off", () => {
  it("updates Outlook, emails the invitee and both hosts, and reaches neither Slack nor Salesforce", async () => {
    const w = await swapWorld(sql);
    const r = await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    expect(r.salesforceOwner).toEqual({ status: "not_applicable", reason: "disabled" });
    const all = await jobs(w.bookingId);
    const id = w.bookingId;

    const upsert = all.find((j) => j.kind === "graph_event_upsert")!;
    expect(upsert).toMatchObject({ idempotency_key: `${id}:upsert:swap:${w.mia.id}:${SWAP}`, payload: { bookingId: id } });
    const del = all.find((j) => j.kind === "graph_event_delete")!;
    expect(del).toMatchObject({
      idempotency_key: `${id}:delete:${w.ann.id}:${SWAP}`,
      payload: { bookingId: id, userId: w.ann.id, graphEventId: `evt-${w.ann.id.slice(0, 8)}`, role: "primary" },
    });
    // The merchant receives the new invitation first; the old event goes about a minute later.
    expect(del.run_at.getTime() - upsert.run_at.getTime()).toBeGreaterThan(55_000);

    const swap = { swapId: SWAP, actorUserId: w.admin.id, fromUserId: w.ann.id, toUserId: w.mia.id };
    const emails = all.filter((j) => j.kind === "email_send");
    expect(emails.map((e) => [e.idempotency_key, e.payload])).toEqual(
      expect.arrayContaining([
        [`${id}:host_changed:${SWAP}`, { template: "booking_host_changed", bookingId: id, recipient: "invitee", swap }],
        [`${id}:host_assigned:${w.mia.id}:${SWAP}`, { template: "host_booking_assigned", bookingId: id, recipient: { userId: w.mia.id }, swap }],
        [`${id}:host_removed:${w.ann.id}:${SWAP}`, { template: "host_booking_removed", bookingId: id, recipient: { userId: w.ann.id }, swap }],
      ]),
    );
    expect(emails).toHaveLength(3);
    for (const kind of ["slack_channel_post", "slack_dm_send", "slack_admin_alert", "sf_lead_owner_sync"]) expect(keysOf(all, kind), kind).toEqual([]);
    // The old Teams link is forgotten until the new host's event stores its own.
    const [b] = await sql`select online_meeting_url from app.bookings where id = ${id}`;
    expect(b.online_meeting_url).toBeNull();
  });

  it("emails both hosts even when they turned host notices off", async () => {
    const w = await swapWorld(sql);
    await sql`update app.user_settings set notify_host_by_email = false`;
    await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    expect(keysOf(await jobs(w.bookingId), "email_send")).toHaveLength(3);
  });
});

describe("a co-host swap", () => {
  it("updates the primary's event, deletes nothing and keeps the Teams link", async () => {
    const w = await swapWorld(sql, { mode: "collective" });
    const r = await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id, fromUserId: w.cal.id }, { liveBusy: live(), swapId: SWAP });
    expect(r.salesforceOwner).toEqual({ status: "not_applicable", reason: "not_primary" });
    const all = await jobs(w.bookingId);
    expect(keysOf(all, "graph_event_upsert")).toEqual([`${w.bookingId}:upsert:swap:${w.mia.id}:${SWAP}`]);
    expect(keysOf(all, "graph_event_delete")).toEqual([]);
    const [b] = await sql`select online_meeting_url from app.bookings where id = ${w.bookingId}`;
    expect(b.online_meeting_url).toBe("https://teams.example/join/old");
  });
});

describe("reminders", () => {
  it("ends the removed host's pending reminders and gives the new host their own", async () => {
    const w = await swapWorld(sql);
    await sql`update app.event_types set agent_reminder_channels = '{email,slack}', agent_reminder_offsets_min = '{60}' where id = ${w.eventTypeId}`;
    await enqueueAgentReminders(sql, { bookingId: w.bookingId, startMs: w.start.getTime(), settings: await loadReminderSettings(sql, w.bookingId), userIds: [w.ann.id] });
    await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    const all = await jobs(w.bookingId);
    const annReminders = all.filter((j) => j.idempotency_key.includes(`:${w.ann.id}:60`));
    expect(annReminders.map((j) => [j.status, j.last_error])).toEqual([
      ["dead", "host removed"],
      ["dead", "host removed"],
    ]);
    expect(all.filter((j) => j.idempotency_key.endsWith(`:${w.mia.id}:60:${SWAP}`)).map((j) => j.kind).sort()).toEqual(["email_send", "slack_dm_send"]);
  });
});

describe("Slack", () => {
  it("posts to the bookings channel and messages both hosts when host messages are on", async () => {
    const w = await swapWorld(sql);
    await setting("SLACK_BOOKINGS_CHANNEL", "C0BOOKINGS");
    await setting("SLACK_HOST_DMS", "on");
    await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    const all = await jobs(w.bookingId);
    const id = w.bookingId;
    expect(keysOf(all, "slack_channel_post")).toEqual([`${id}:slack_post:reassigned:${SWAP}`]);
    expect(keysOf(all, "slack_dm_send")).toEqual(
      [`${id}:slack_dm:${w.mia.id}:5:${SWAP}`, `${id}:slack_notice:reassigned:${w.mia.id}:${SWAP}`, `${id}:slack_removed:${w.ann.id}:${SWAP}`].sort(),
    );
    expect(all.find((j) => j.idempotency_key === `${id}:slack_removed:${w.ann.id}:${SWAP}`)?.payload).toEqual({
      template: "booking_removed",
      bookingId: id,
      userId: w.ann.id,
    });
  });

  it("sends no host messages while SLACK_HOST_DMS is off", async () => {
    const w = await swapWorld(sql);
    await setting("SLACK_BOOKINGS_CHANNEL", "C0BOOKINGS");
    await setting("SLACK_HOST_DMS", "off");
    await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    const all = await jobs(w.bookingId);
    expect(keysOf(all, "slack_channel_post")).toHaveLength(1);
    expect(keysOf(all, "slack_dm_send")).toEqual([]);
  });
});

describe("admin channel post", () => {
  it("reports a forced swap without invitee details or the reason", async () => {
    const w = await swapWorld(sql);
    await swapBookingHost(
      await actorOf(sql, w.admin.id),
      { bookingId: w.bookingId, toUserId: w.mia.id, force: true, reason: "Secret reason about Ann" },
      { liveBusy: live({ [w.mia.id]: [busyAt(w.start, w.end)] }), swapId: SWAP },
    );
    const [post] = (await jobs(w.bookingId)).filter((j) => j.kind === "slack_admin_alert");
    expect(post.idempotency_key).toBe(`${w.bookingId}:swap_admin_post:${SWAP}`);
    const text = String(post.payload.text);
    expect(text).toContain("Host change with Assign anyway: Intro call");
    expect(text).toContain("Ann Host to Mia Member by Ada Admin. Overridden: Outlook busy.");
    expect(text).toContain(`/bookings/${w.bookingId}|Open booking>`);
    expect(text).not.toMatch(/Jane|merchant|5550100|Secret reason/i);
  });

  it("reports a team admin assigning a meeting to themselves", async () => {
    const w = await swapWorld(sql);
    await swapBookingHost(await actorOf(sql, w.teamAdmin.id), { bookingId: w.bookingId, toUserId: w.teamAdmin.id }, { liveBusy: live(), swapId: SWAP });
    const [post] = (await jobs(w.bookingId)).filter((j) => j.kind === "slack_admin_alert");
    expect(String(post.payload.text)).toMatch(/^Team admin Tia Teamadmin assigned a meeting to themselves: Intro call, .*, previously Ann Host\./);
  });

  it("stays quiet for an ordinary swap", async () => {
    const w = await swapWorld(sql);
    await swapBookingHost(await actorOf(sql, w.teamAdmin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    expect(keysOf(await jobs(w.bookingId), "slack_admin_alert")).toEqual([]);
  });
});

describe("Salesforce owner sync", () => {
  async function pageSettings(eventTypeId: string, over: { owner_mode?: string; sync?: boolean } = {}) {
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, owner_fixed_id, sync_owner_on_host_change)
      values (${eventTypeId}, true, ${over.owner_mode ?? "assigned_host"}, ${over.owner_mode === "fixed" ? "005Vy00000TpHNtIAN" : null}, ${over.sync ?? true})
    `;
  }

  it("enqueues one owner sync keyed by the swap when the switch and the page allow it", async () => {
    const w = await swapWorld(sql);
    await setting("SF_LEAD_OWNER_SYNC", "on");
    await pageSettings(w.eventTypeId);
    const r = await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
    expect(r.salesforceOwner).toEqual({ status: "queued", reason: null });
    const [job] = (await jobs(w.bookingId)).filter((j) => j.kind === "sf_lead_owner_sync");
    expect(job).toMatchObject({ idempotency_key: `${w.bookingId}:sf_owner:${SWAP}`, payload: { bookingId: w.bookingId, trigger: "swap", requestId: SWAP } });
  });

  it("enqueues nothing when the page setting is off, the owner mode differs or the switch is off", async () => {
    for (const [switchOn, settings, reason] of [
      [true, { sync: false }, "page_setting_off"],
      [true, null, "page_setting_off"],
      [true, { owner_mode: "fixed" }, "owner_mode"],
      [false, {}, "disabled"],
    ] as const) {
      await truncateAll(sql);
      const w = await swapWorld(sql);
      if (switchOn) await setting("SF_LEAD_OWNER_SYNC", "on");
      if (settings) await pageSettings(w.eventTypeId, settings);
      const r = await swapBookingHost(await actorOf(sql, w.admin.id), { bookingId: w.bookingId, toUserId: w.mia.id }, { liveBusy: live(), swapId: SWAP });
      expect(r.salesforceOwner, reason).toEqual({ status: "not_applicable", reason });
      expect(keysOf(await jobs(w.bookingId), "sf_lead_owner_sync"), reason).toEqual([]);
    }
  });
});
