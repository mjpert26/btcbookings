import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeTeamEventType } from "../helpers/booking-fixtures";
import { createFakeSlack } from "../helpers/slack-fake";
import { setSetting, swapHostRows } from "../helpers/swap-messages-fixtures";
import type { Sql } from "@/server/db/client";
import { bookingById } from "@/server/booking/view";
import { createSlackClient } from "@/server/slack/client";
import { handleSlackChannelPost, loadBookingNoticeData } from "@/server/slack/booking-notices";
import { handleSlackDm } from "@/server/slack/dm-jobs";

/**
 * Slack messages of a host change (spec 9): the reassigned channel post and new host DM name the
 * previous host.
 */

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

async function liveBooking(opts: { mode?: "round_robin" | "collective"; start?: Date } = {}) {
  const ann = await makeUser(sql, { name: "Ann Old", timezone: "America/Chicago" });
  const bob = await makeUser(sql, { name: "Bob New", timezone: "America/Los_Angeles" });
  const cy = await makeUser(sql, { name: "Cy Third" });
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { name: "Funding consultation", mode: opts.mode ?? "round_robin", locationType: "phone" });
  const start = opts.start ?? new Date(Date.now() + 3 * 86_400_000);
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    start,
    end: new Date(start.getTime() + 1800_000),
    locationType: "phone",
    inviteeName: "Pat Smith",
    inviteeEmail: "pat@example.com",
    inviteePhone: "(212) 555-0142",
    hosts: [{ userId: ann.id, graphEventId: "AAMk-ann" }],
  });
  return { ann, bob, cy, eventTypeId, teamId, bookingId, start };
}

function fakeSlack(emails: Record<string, string>) {
  const fake = createFakeSlack();
  fake.addChannel({ id: CHANNEL });
  for (const [email, id] of Object.entries(emails)) fake.users.set(email.toLowerCase(), id);
  const client = createSlackClient({ token: "xoxb-test", fetch: fake.fetch });
  return { fake, deps: { sql, client: () => client } };
}

describe("previously line", () => {
  it("names the removed host in the notice data", async () => {
    const { ann, bob, bookingId } = await liveBooking();
    await swapHostRows(sql, { bookingId, fromUserId: ann.id, toUserId: bob.id });
    const data = await loadBookingNoticeData(sql, (await bookingById(sql, bookingId))!);
    expect(data?.hostNames).toEqual(["Bob New"]);
    expect(data?.previousHostName).toBe("Ann Old");
  });

  it("names the most recently removed host after two swaps", async () => {
    const { ann, bob, cy, bookingId } = await liveBooking();
    await swapHostRows(sql, { bookingId, fromUserId: ann.id, toUserId: bob.id });
    await sql`update app.booking_hosts set reassigned_at = now() - interval '1 minute' where booking_id = ${bookingId} and user_id = ${ann.id}`;
    await swapHostRows(sql, { bookingId, fromUserId: bob.id, toUserId: cy.id });
    const data = await loadBookingNoticeData(sql, (await bookingById(sql, bookingId))!);
    expect(data?.hostNames).toEqual(["Cy Third"]);
    expect(data?.previousHostName).toBe("Bob New");
  });

  it("is null for a booking nobody was removed from", async () => {
    const { bookingId } = await liveBooking();
    const data = await loadBookingNoticeData(sql, (await bookingById(sql, bookingId))!);
    expect(data?.previousHostName).toBeNull();
  });

  it("appears in the channel post and the new host's direct message", async () => {
    const { ann, bob, bookingId } = await liveBooking();
    await setSetting(sql, "SLACK_BOOKINGS_CHANNEL", CHANNEL);
    await setSetting(sql, "SLACK_HOST_DMS", "on");
    await swapHostRows(sql, { bookingId, fromUserId: ann.id, toUserId: bob.id });
    const { fake, deps } = fakeSlack({ [bob.email]: "UBOB" });

    const post = await handleSlackChannelPost({ id: crypto.randomUUID(), payload: { template: "booking_notice", bookingId, event: "reassigned" } }, ctx, deps);
    expect(post).toEqual({ result: { posted: true, channel: CHANNEL } });
    const dm = await handleSlackDm({ id: crypto.randomUUID(), payload: { template: "booking_notice", bookingId, event: "reassigned", userId: bob.id } }, ctx, deps);
    expect(dm).toEqual({ result: { sent: true, slackUserId: "UBOB" } });

    const texts = fake.callsTo("chat.postMessage").map((c) => c.args.text);
    expect(texts).toHaveLength(2);
    for (const text of texts) {
      expect(text).toContain("*Host:* Bob New\n*Previously:* Ann Old");
    }
  });
});
