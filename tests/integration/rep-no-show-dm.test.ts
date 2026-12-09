import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import { createFakeSlack, type FakeSlack } from "../helpers/slack-fake";
import type { Sql } from "@/server/db/client";
import { handleSlackDm } from "@/server/slack/dm-jobs";
import { createSlackClient, SlackNotConfiguredError } from "@/server/slack/client";
import { blockNetwork, repWorld, resetSwitches, setMode, setSwitches, type RepWorld } from "./rep-no-show-fixtures";

/**
 * slack_dm_send template rep_no_show (spec 6.4 and 9): sent to the rep of an active notify-mode
 * record whenever the bot token is set (not gated by SLACK_HOST_DMS) and REP_NO_SHOW_MODE is still
 * notify when the job runs, in the rep's zone, with no invitee contact details.
 */

let sql: Sql;
let fake: FakeSlack;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetSwitches();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetSwitches();
  blockNetwork();
  fake = createFakeSlack();
});
afterEach(() => {
  vi.unstubAllGlobals();
  resetSwitches();
});

const log = () => {};
const client = () => createSlackClient({ token: "xoxb-test", fetch: fake.fetch });

async function repRow(w: RepWorld, mode: "record" | "notify"): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode)
    values (${w.bookingId}, 'rep', ${w.rep.id}, 'system', 'system', ${mode})
    returning id
  `;
  return r.id;
}

const send = (w: RepWorld, noShowId: string, deps: Parameters<typeof handleSlackDm>[2] = { client, sql }) =>
  handleSlackDm({ id: "00000000-0000-4000-8000-000000000001", payload: { template: "rep_no_show", bookingId: w.bookingId, userId: w.rep.id, noShowId } }, { log }, deps);

describe("rep_no_show DM", () => {
  it("is sent to the rep in their zone, even with SLACK_HOST_DMS off", async () => {
    const w = await repWorld(sql);
    fake.users.set(w.rep.email.toLowerCase(), "UREP0001");
    setMode("notify");
    vi.stubEnv("SLACK_HOST_DMS", "off");
    const id = await repRow(w, "notify");
    const out = await send(w, id);
    expect(out).toEqual({ result: { sent: true, slackUserId: "UREP0001" } });
    const [post] = fake.callsTo("chat.postMessage");
    expect(post.args.channel).toBe("UREP0001");
    expect(post.args.text).toMatch(/^Rep no-show recorded for your meeting on .+ C[SD]T \(Intro Call, Jane Merchant\)\. Thirty minutes after the scheduled end/);
    expect(post.args.text).toContain(`/bookings/${w.bookingId}|Open booking>`);
    expect(post.args.text).not.toMatch(/jane@merchant\.example|5551234567/);
  });

  it("is skipped for a cleared record, a record-mode row, another user or an unknown row", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    fake.users.set(w.rep.email.toLowerCase(), "UREP0001");
    const id = await repRow(w, "notify");
    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'admin' where id = ${id}`;
    expect(await send(w, id)).toEqual({ result: { skipped: "cleared" } });

    const v = await repWorld(sql, { startH: -5 });
    const shadow = await repRow(v, "record");
    expect(await send(v, shadow)).toEqual({ result: { skipped: "not_applicable" } });
    expect(
      await handleSlackDm({ id: "j", payload: { template: "rep_no_show", bookingId: v.bookingId, userId: v.other.id, noShowId: shadow } }, { log }, { client, sql }),
    ).toEqual({ result: { skipped: "not_applicable" } });
    expect(await send(v, "00000000-0000-4000-8000-0000000000ff")).toEqual({ result: { skipped: "not_found" } });
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("is skipped once REP_NO_SHOW_MODE is no longer notify when the job runs", async () => {
    const w = await repWorld(sql);
    fake.users.set(w.rep.email.toLowerCase(), "UREP0001");
    const id = await repRow(w, "notify");
    setMode("record");
    expect(await send(w, id)).toEqual({ result: { skipped: "mode_not_notify" } });
    resetSwitches();
    setMode("off");
    expect(await send(w, id)).toEqual({ result: { skipped: "mode_not_notify" } });
    resetSwitches();
    setSwitches({ REP_NO_SHOW_MODE: "notify" });
    expect(await send(w, id)).toEqual({ result: { skipped: "mode_not_notify" } });
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
  });

  it("is skipped without a bot token", async () => {
    const w = await repWorld(sql);
    setMode("notify");
    const id = await repRow(w, "notify");
    const noToken = () => {
      throw new SlackNotConfiguredError();
    };
    expect(await send(w, id, { client: noToken, sql })).toEqual({ result: { skipped: "slack_not_configured" } });
  });
});
