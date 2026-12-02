import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { graphError, installGraphMock, json, resetGraph, type GraphMock } from "../helpers/graph-mock";
import { serviceTx, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { configureGraph, graphClient, GraphNetworkError, runWithGraphLimits } from "@/server/graph/client";
import { enqueueDeltaForHealthy, enqueueDeltaSync, PERIODIC_DELTA_MS } from "@/server/graph/delta";
import { DELTA_GRAPH_LIMITS } from "@/server/graph/jobs";
import { enqueue } from "@/server/jobs/queue";
import { POST as notify } from "@/app/api/graph/notifications/route";
import { POST as lifecycle } from "@/app/api/graph/lifecycle/route";
import { GET as jobsCron } from "@/app/api/cron/jobs/route";
import { GET as deltaJobsCron } from "@/app/api/cron/graph-delta-jobs/route";
import { GET as deltaCron } from "@/app/api/cron/graph-delta/route";

let sql: Sql;
let mock: GraphMock;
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
});
afterEach(() => resetGraph());

const STATE = "correct-client-state-0123456789abcdefghijklm";
const DELTA_LINK = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=done";
const DELTA_URL = /\/me\/calendarView\/delta\?/;

const cronReq = (path: string) =>
  new Request(`http://localhost:3000${path}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } });

const post = (path: string, body: unknown) =>
  new Request(`http://localhost:3000${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

async function subscribedUser(subscriptionId: string) {
  const u = await makeUser(sql);
  await sql`
    update app.calendar_connections set subscription_id = ${subscriptionId}, client_state_hash = ${sha256Hex(STATE)},
      subscription_expires_at = now() + interval '5 days'
    where user_id = ${u.id}
  `;
  return u;
}

const changeFor = (subscriptionIds: string[]) =>
  post("/api/graph/notifications", {
    value: subscriptionIds.map((subscriptionId) => ({ subscriptionId, clientState: STATE, changeType: "updated" })),
  });

const missedFor = (subscriptionId: string) =>
  post("/api/graph/lifecycle", { value: [{ subscriptionId, clientState: STATE, lifecycleEvent: "missed" }] });

async function deltaJobs(userId: string) {
  return sql<{ id: string; status: string; attempts: number; max_attempts: number; run_at: Date; last_error: string | null }[]>`
    select id, status, attempts, max_attempts, run_at, last_error from app.jobs
    where kind = 'graph_delta_sync' and payload ->> 'userId' = ${userId}
    order by created_at, run_at
  `;
}

/** Makes waiting delta jobs due now, as if their delay had passed. */
const makeDue = () => sql`update app.jobs set run_at = now() where kind = 'graph_delta_sync' and status in ('pending', 'failed')`;

describe("delta job coalescing", () => {
  it("keeps one waiting delta job per user across notifications, the cron and missed events", async () => {
    const u = await subscribedUser("sub-1");
    for (let i = 0; i < 3; i++) expect((await notify(changeFor(["sub-1", "sub-1"]))).status).toBe(202);
    await deltaCron(cronReq("/api/cron/graph-delta"));
    await lifecycle(missedFor("sub-1"));
    expect(await enqueueDeltaForHealthy(Date.now() + PERIODIC_DELTA_MS)).toBe(0);

    const jobs = await deltaJobs(u.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "pending", max_attempts: 3 });
    // A notification's sync runs at the end of its 30-second bucket.
    expect(jobs[0].run_at.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
  });

  it("queues one follow-up behind a running delta job, and no more", async () => {
    const u = await subscribedUser("sub-1");
    await deltaCron(cronReq("/api/cron/graph-delta"));
    await sql`update app.jobs set status = 'running', attempts = 1, locked_until = now() + interval '90 seconds' where kind = 'graph_delta_sync'`;

    await notify(changeFor(["sub-1"]));
    expect((await deltaJobs(u.id)).map((j) => j.status)).toEqual(["running", "pending"]);

    await notify(changeFor(["sub-1"]));
    await lifecycle(missedFor("sub-1"));
    await enqueueDeltaForHealthy(Date.now() + PERIODIC_DELTA_MS);
    expect((await deltaJobs(u.id)).map((j) => j.status)).toEqual(["running", "pending"]);

    // A job waiting for its retry also counts as waiting.
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_delta_sync' and status = 'pending'`;
    await sql`update app.jobs set status = 'failed' where kind = 'graph_delta_sync' and status = 'running'`;
    await enqueueDeltaForHealthy(Date.now() + 2 * PERIODIC_DELTA_MS);
    expect((await deltaJobs(u.id)).map((j) => j.status).sort()).toEqual(["failed", "succeeded"]);
  });

  it("spreads periodic syncs over ten minutes, and a notification moves a waiting one forward", async () => {
    const users = [];
    for (let i = 0; i < 4; i++) users.push(await subscribedUser(`sub-${i}`));
    const now = Date.now();
    expect(await enqueueDeltaForHealthy(now)).toBe(4);
    const offsets = (
      await sql<{ offset_ms: number }[]>`
        select (extract(epoch from run_at) * 1000 - ${now})::float8 as offset_ms from app.jobs
        where kind = 'graph_delta_sync' order by run_at
      `
    ).map((r) => Math.round(r.offset_ms / 1000));
    expect(offsets).toEqual([0, 150, 300, 450]);

    const [last] = await sql<{ user_id: string }[]>`
      select payload ->> 'userId' as user_id from app.jobs where kind = 'graph_delta_sync' order by run_at desc limit 1
    `;
    const sub = `sub-${users.findIndex((u) => u.id === last.user_id)}`;
    await notify(changeFor([sub]));
    const [job] = await deltaJobs(last.user_id);
    expect(job.run_at.getTime() - Date.now()).toBeLessThanOrEqual(30_000);
    expect(await deltaJobs(last.user_id)).toHaveLength(1);
  });

  it("keeps the backoff of a delta job waiting for its retry", async () => {
    const u = await subscribedUser("sub-1");
    await enqueueDeltaForHealthy();
    await sql`update app.jobs set status = 'failed', attempts = 1, run_at = now() + interval '50 seconds' where kind = 'graph_delta_sync'`;
    await notify(changeFor(["sub-1"]));
    await lifecycle(missedFor("sub-1"));
    const jobs = await deltaJobs(u.id);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].run_at.getTime() - Date.now()).toBeGreaterThan(40_000);
  });

  it("queues the follow-up even when it shares its key with the job that ran or is running", async () => {
    const u = await makeUser(sql);
    const request = () => serviceTx((tx) => enqueueDeltaSync(tx, u.id, { key: "1234" }));
    const first = await request();
    expect(first).not.toBeNull();
    // A missed lifecycle event moved it forward and the delta worker claimed it within the same 30-second bucket.
    await sql`update app.jobs set status = 'running', attempts = 1 where id = ${first}`;
    // Another change notification in that bucket: the running job may have read Outlook before the change.
    const followUp = await request();
    expect(followUp).not.toBeNull();
    expect(await request()).toBeNull();

    // Both finished inside the bucket; a later change in it still gets a sync.
    await sql`update app.jobs set status = 'succeeded' where kind = 'graph_delta_sync'`;
    expect(await request()).not.toBeNull();
    expect((await deltaJobs(u.id)).map((j) => j.status)).toEqual(["succeeded", "succeeded", "pending"]);
  });

  it("inserts one job when many requests for the same user arrive at once", async () => {
    const u = await makeUser(sql);
    const ids = await Promise.all(
      Array.from({ length: 8 }, (_, i) => serviceTx((tx) => enqueueDeltaSync(tx, u.id, { key: `burst:${i}` }))),
    );
    expect(ids.filter(Boolean)).toHaveLength(1);
    expect(await deltaJobs(u.id)).toHaveLength(1);
  });
});

describe("delta worker", () => {
  it("runs delta jobs only on the delta route", async () => {
    const u = await subscribedUser("sub-1");
    mock.on("GET", DELTA_URL, json(200, { value: [], "@odata.deltaLink": DELTA_LINK }));
    await notify(changeFor(["sub-1"]));
    await makeDue();

    expect(await (await jobsCron(cronReq("/api/cron/jobs"))).json()).toMatchObject({ claimed: 0 });
    expect((await deltaJobs(u.id))[0].status).toBe("pending");

    expect(await (await deltaJobsCron(cronReq("/api/cron/graph-delta-jobs"))).json()).toMatchObject({ claimed: 1, succeeded: 1 });
    expect((await deltaJobs(u.id))[0].status).toBe("succeeded");
    const [cc] = await sql`select last_synced_at from app.calendar_connections where user_id = ${u.id}`;
    expect(cc.last_synced_at).not.toBeNull();
  });

  it("holds delta requests to short limits and waits at least a minute after throttling", async () => {
    expect(DELTA_GRAPH_LIMITS).toEqual({ timeoutMs: 10_000, maxRetries: 1, maxInlineWaitSeconds: 5 });
    const u = await makeUser(sql);
    mock.on("GET", DELTA_URL, graphError(503, "ServiceUnavailable", { "retry-after": "3" }));
    await enqueueDeltaForHealthy();
    await deltaJobsCron(cronReq("/api/cron/graph-delta-jobs"));

    // One retry after an inline wait of 3 seconds, instead of the default three.
    expect(mock.callsTo("GET", DELTA_URL)).toHaveLength(2);
    expect(mock.sleeps).toEqual([3000]);
    const [job] = await deltaJobs(u.id);
    expect(job).toMatchObject({ status: "failed", attempts: 1 });
    expect(job.run_at.getTime() - Date.now()).toBeGreaterThan(55_000);
  });

  it("caps the timeout of requests made inside runWithGraphLimits", async () => {
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
    configureGraph({ fetch: hanging, tokenProvider: async () => "t", sleep: async () => {}, timeoutMs: 60_000 });
    const started = Date.now();
    const err = await runWithGraphLimits({ timeoutMs: 100 }, () => graphClient(randomUUID()).get("/me")).catch((e) => e);
    expect(err).toBeInstanceOf(GraphNetworkError);
    expect((err as GraphNetworkError).timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe("load: mailboxes whose Graph calls time out", () => {
  const FAILING = 6;
  const TIMEOUT_MS = 400;

  it("lets other job kinds finish in the same minute, and delta jobs do not multiply", async () => {
    const failing = [];
    for (let i = 0; i < FAILING; i++) failing.push(await subscribedUser(`sub-fail-${i}`));
    const healthy = await subscribedUser("sub-ok");
    const failingIds = new Set(failing.map((u) => u.id));

    // Delta requests of the failing mailboxes hang until the client's timeout aborts them.
    const fetch = async (url: string, init: RequestInit): Promise<Response> => {
      const userId = String((init.headers as Record<string, string>).authorization).replace("Bearer token-", "");
      if (failingIds.has(userId)) {
        return new Promise<Response>((_, reject) =>
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }),
        );
      }
      if (DELTA_URL.test(url)) return json(200, { value: [], "@odata.deltaLink": DELTA_LINK });
      if (init.method === "DELETE") return new Response(null, { status: 204 });
      return json(599, { error: { code: "unmocked", message: url } });
    };
    configureGraph({ fetch, tokenProvider: async (userId) => `token-${userId}`, sleep: async () => {}, timeoutMs: TIMEOUT_MS });

    // Periodic syncs for every mailbox, then a burst of notifications for the failing ones.
    await deltaCron(cronReq("/api/cron/graph-delta"));
    for (let i = 0; i < 3; i++) await notify(changeFor(failing.map((_, n) => `sub-fail-${n}`)));
    await makeDue();

    // Other work: emails (unknown bookings, skipped without sending) and Outlook deletes on a healthy mailbox.
    for (let i = 0; i < 10; i++) {
      await enqueue(sql, { kind: "email_send", payload: { template: "booking_reminder", bookingId: randomUUID(), recipient: "invitee", offsetMin: 60 } });
    }
    for (let i = 0; i < 3; i++) {
      await enqueue(sql, { kind: "graph_event_delete", payload: { bookingId: randomUUID(), userId: healthy.id, graphEventId: `evt-${i}` } });
    }

    const timed = async (fn: () => Promise<Response>) => {
      const started = Date.now();
      const body = await (await fn()).json();
      return { body, ms: Date.now() - started };
    };
    const [main, delta] = await Promise.all([
      timed(() => jobsCron(cronReq("/api/cron/jobs"))),
      timed(() => deltaJobsCron(cronReq("/api/cron/graph-delta-jobs"))),
    ]);

    // The main worker ran every other job and none of the delta jobs, without waiting on them.
    expect(main.body).toMatchObject({ claimed: 13, succeeded: 13, retried: 0, dead: 0 });
    expect(main.ms).toBeLessThan(delta.ms);
    expect(await sql`select 1 from app.jobs where kind <> 'graph_delta_sync' and status <> 'succeeded'`).toHaveLength(0);

    // The delta worker tried each mailbox once: one success, six timeouts of one request each.
    expect(delta.body).toMatchObject({ claimed: FAILING + 1, succeeded: 1, retried: FAILING });
    expect(delta.ms).toBeGreaterThanOrEqual(FAILING * TIMEOUT_MS);
    for (const u of failing) {
      const jobs = await deltaJobs(u.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: "failed", attempts: 1, last_error: "Microsoft Graph request timed out" });
    }

    // Two more rounds of notifications, cron runs and retries: still one job per mailbox,
    // which dies after its third attempt.
    for (let round = 2; round <= 3; round++) {
      await notify(changeFor(failing.map((_, n) => `sub-fail-${n}`)));
      await lifecycle(missedFor("sub-fail-0"));
      await enqueueDeltaForHealthy();
      await makeDue();
      await deltaJobsCron(cronReq("/api/cron/graph-delta-jobs"));
    }
    for (const u of failing) {
      const jobs = await deltaJobs(u.id);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ status: "dead", attempts: 3 });
    }

    // The next periodic run starts one new job per failing mailbox.
    await enqueueDeltaForHealthy(Date.now() + PERIODIC_DELTA_MS);
    for (const u of failing) expect((await deltaJobs(u.id)).map((j) => j.status)).toEqual(["dead", "pending"]);
    const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from app.jobs where kind = 'graph_delta_sync'`;
    // 6 dead + 6 new + the healthy mailbox's jobs (one succeeded per round at most, plus one new).
    expect(n).toBeLessThanOrEqual(2 * FAILING + 4);
  });
});
