import { describe, expect, it, vi } from "vitest";
import { createTaskResponseSchema, leadActionErrorBodySchema, type CreateTaskRequest } from "@/server/salesforce/lead-actions";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import { FakeRedis, TEST_TOKEN, noSalesforce, targets, type SfReply } from "./n8n-sf-lead-actions-harness";
import { BOOKING, LEAD, USERS, actionsWf, createTask, fakeSalesforce, rows, sendAction, sfError, workflowFetch } from "./n8n-sf-lead-actions-fixtures";

// postLeadAction() signs with N8N_SIGNING_SECRET from the settings; never read the database here.
vi.mock("@/server/settings/integrations", () => ({ integrationSettings: async () => ({ N8N_SIGNING_SECRET: "n8n-lead-actions-test-secret" }) }));

/** create_task of n8n/sf-lead-actions.json (spec 8.5): the rep no-show Task on the Lead. */

const KEY = `btc-scheduler:lead-action:${createTask().idempotencyKey}`;
const OPEN = `BTC Scheduler: Rep No-Show [${BOOKING}]`;
const CLEARED = `BTC Scheduler: Rep No-Show (cleared) [${BOOKING}]`;
const NEW_TASK = "00THp00000NoShwAAA";
const RULE =
  "Recorded by BTC Scheduler 30 minutes after the scheduled end: the Lead still said Meeting Booked and its Status and Status Detail had not changed since the start.";

const leadRow = (over: Record<string, unknown> = {}) => ({ attributes: { type: "Lead" }, Id: LEAD, IsDeleted: false, IsConverted: false, ...over });

function salesforce(over: Record<string, SfReply> = {}) {
  return fakeSalesforce({
    "Find Task Owner": rows([{ Id: USERS.rep, Username: "rep@bigthinkcapital.com" }]),
    "Read Lead For Task": rows([leadRow()]),
    "Find Existing Task": rows([]),
    "Insert Task": { status: 201, body: { id: NEW_TASK, success: true, errors: [] } },
    ...over,
  });
}

async function ask(over: Record<string, SfReply> = {}, req: Partial<CreateTaskRequest> = {}, redis = new FakeRedis()) {
  const run = await sendAction(createTask(req), { salesforce: salesforce(over), redis });
  const insert = run.requests.find((r) => r.node === "Insert Task");
  return { run, redis, body: run.response!.body, insert, taskBody: insert?.body as Record<string, unknown> | undefined };
}

describe("n8n/sf-lead-actions.json: create_task", () => {
  it("is wired from the Action switch to Outcome", () => {
    expect(targets(actionsWf, "Action", 2)).toEqual(["Find Task Owner"]);
    expect(targets(actionsWf, "Find Task Owner", 0)).toEqual(["Read Lead For Task"]);
    expect(targets(actionsWf, "Read Lead For Task", 0)).toEqual(["Find Existing Task"]);
    expect(targets(actionsWf, "Find Existing Task", 0)).toEqual(["Decide Task"]);
    expect(targets(actionsWf, "Decide Task", 0)).toEqual(["Insert Task?"]);
    expect([targets(actionsWf, "Insert Task?", 0), targets(actionsWf, "Insert Task?", 1)]).toEqual([["Insert Task"], ["Create Task Result"]]);
    expect(targets(actionsWf, "Insert Task", 0)).toEqual(["Create Task Result"]);
    expect(targets(actionsWf, "Create Task Result", 0)).toEqual(["Outcome"]);
    // Every action now has its branch.
    for (let i = 0; i < 4; i++) expect(targets(actionsWf, "Action", i)).toHaveLength(1);
  });

  it("creates a completed Task on the Lead that no Salesforce Task flow reacts to", async () => {
    const { run, redis, body, insert, taskBody } = await ask();
    expect(run.response?.httpCode).toBe(200);
    expect(body).toEqual({
      status: "created",
      action: "create_task",
      leadId: LEAD,
      reason: null,
      error: null,
      retryable: false,
      problems: [],
      replayed: false,
      taskId: NEW_TASK,
      cleared: false,
    });
    expect(run.requests.map((r) => [r.node, r.method, r.path])).toEqual([
      ["Find Task Owner", "GET", "/query"],
      ["Read Lead For Task", "GET", "/queryAll"],
      ["Find Existing Task", "GET", "/query"],
      ["Insert Task", "POST", "/sobjects/Task"],
    ]);
    expect(taskBody).toEqual({
      WhoId: LEAD,
      OwnerId: USERS.rep,
      Subject: OPEN,
      Status: "Completed",
      Priority: "Normal",
      Type: "Other",
      TaskSubtype: "Task",
      ActivityDate: "2026-12-10",
      Description: `Scheduled Thu, Dec 10, 2026 10:00 AM to 10:30 AM America/New_York. ${RULE}`,
    });
    // Subject "Meeting Booked" starts Salesforce's missed-meeting check; TaskSubtype Call starts
    // Lead Auto Notes; rcsfl__ fields are call fields. None is used.
    expect(taskBody?.Subject).not.toBe("Meeting Booked");
    expect(taskBody?.TaskSubtype).not.toBe("Call");
    expect(Object.keys(taskBody!).filter((k) => k.startsWith("rcsfl__"))).toEqual([]);
    expect(insert?.headers["Sforce-Auto-Assign"]).toBe("FALSE");
    for (const r of run.requests) expect(r.headers.Authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(JSON.parse(redis.store.get(KEY)!)).toMatchObject({ status: "created", taskId: NEW_TASK });
    expect(createTaskResponseSchema.parse(body)).toMatchObject({ status: "created", taskId: NEW_TASK, cleared: false });
  });

  it("dates the Task in the meeting's zone", async () => {
    const west = await ask({}, { meeting: { startUtc: "2026-12-11T03:00:00Z", endUtc: "2026-12-11T03:30:00Z", timezone: "America/Los_Angeles" } });
    expect(west.taskBody).toMatchObject({ ActivityDate: "2026-12-10", Description: `Scheduled Thu, Dec 10, 2026 7:00 PM to 7:30 PM America/Los_Angeles. ${RULE}` });
    const midnight = await ask({}, { meeting: { startUtc: "2026-12-11T04:45:00Z", endUtc: "2026-12-11T05:15:00Z", timezone: "America/New_York" } });
    expect(midnight.taskBody).toMatchObject({
      ActivityDate: "2026-12-10",
      Description: `Scheduled Thu, Dec 10, 2026 11:45 PM to Fri, Dec 11, 2026 12:15 AM America/New_York. ${RULE}`,
    });
  });

  it("leaves the owner to the integration user, with a problem, when the rep is not one active Salesforce user", async () => {
    const missing = await ask({ "Find Task Owner": rows([]) });
    expect(missing.body).toMatchObject({ status: "created", problems: ["owner_not_found"] });
    expect(missing.taskBody).not.toHaveProperty("OwnerId");
    const two = await ask({ "Find Task Owner": rows([{ Id: USERS.rep, Username: "rep.one@bigthinkcapital.com" }, { Id: "005Hp00000RepTwAAA", Username: "rep.two@bigthinkcapital.com" }]) });
    expect(two.body).toMatchObject({ status: "created", problems: ["owner_ambiguous"] });
    expect(two.taskBody).not.toHaveProperty("OwnerId");
    const preferred = await ask({ "Find Task Owner": rows([{ Id: "005Hp00000RepTwAAA", Username: "rep.sales@bigthinkcapital.com" }, { Id: USERS.rep, Username: "Rep@BigThinkCapital.com" }]) });
    expect(preferred.taskBody).toMatchObject({ OwnerId: USERS.rep });
    const override = await ask({}, { owner: { email: "rep@bigthinkcapital.com", sfUserId: USERS.rep } });
    expect(override.run.requests[0].soql).toBe(`SELECT Id, Username FROM User WHERE Id = '${USERS.rep}' AND IsActive = true AND UserType = 'Standard'`);
  });

  it("answers existing when the guard finds this booking's Task, cleared or not", async () => {
    const open = await ask({ "Find Existing Task": rows([{ Id: "00THp00000EarlyAAA", Subject: OPEN }]) });
    expect(open.body).toMatchObject({ status: "existing", taskId: "00THp00000EarlyAAA", cleared: false });
    expect(open.insert).toBeUndefined();
    expect(JSON.parse(open.redis.store.get(KEY)!)).toMatchObject({ status: "existing" });
    const cleared = await ask({ "Find Existing Task": rows([{ Id: "00THp00000EarlyAAA", Subject: CLEARED }]) });
    expect(cleared.body).toMatchObject({ status: "existing", taskId: "00THp00000EarlyAAA", cleared: true });
    expect(cleared.insert).toBeUndefined();
  });

  it("writes no Task on a converted Lead, and stores that outcome", async () => {
    const { body, insert, redis } = await ask({ "Read Lead For Task": rows([leadRow({ IsConverted: true })]) });
    expect(body).toMatchObject({ status: "skipped", reason: "converted_lead", taskId: null, cleared: false });
    expect(insert).toBeUndefined();
    expect(JSON.parse(redis.store.get(KEY)!)).toMatchObject({ status: "skipped", reason: "converted_lead" });
  });

  it("answers existing for this booking's Task even when the Lead has been converted since", async () => {
    // The Task was created, the Redis record was lost and the Lead was converted before the re-send.
    const converted = { "Read Lead For Task": rows([leadRow({ IsConverted: true })]) };
    const open = await ask({ ...converted, "Find Existing Task": rows([{ Id: "00THp00000EarlyAAA", Subject: OPEN }]) });
    expect(open.body).toMatchObject({ status: "existing", taskId: "00THp00000EarlyAAA", cleared: false, reason: null });
    expect(open.insert).toBeUndefined();
    expect(JSON.parse(open.redis.store.get(KEY)!)).toMatchObject({ status: "existing", taskId: "00THp00000EarlyAAA" });
    const cleared = await ask({ ...converted, "Find Existing Task": rows([{ Id: "00THp00000EarlyAAA", Subject: CLEARED }]) });
    expect(cleared.body).toMatchObject({ status: "existing", taskId: "00THp00000EarlyAAA", cleared: true });
    expect(cleared.insert).toBeUndefined();
  });

  it("refuses a Lead that no longer exists, without a write", async () => {
    for (const lead of [rows([]), rows([leadRow({ IsDeleted: true })])]) {
      const { run, body, insert, redis } = await ask({ "Read Lead For Task": lead });
      expect(run.response?.httpCode).toBe(422);
      expect(body).toMatchObject({ status: "error", error: "lead_not_found", retryable: false });
      expect(insert).toBeUndefined();
      expect(redis.store.has(KEY)).toBe(false);
    }
  });

  it("answers 503 or 422 when Salesforce fails, with codes only", async () => {
    const cases: [string, Record<string, SfReply>, number, string][] = [
      ["owner 503", { "Find Task Owner": sfError(503, "SERVER_UNAVAILABLE") }, 503, "Task owner lookup failed: SERVER_UNAVAILABLE"],
      ["lead timeout", { "Read Lead For Task": { networkError: "ETIMEDOUT" } }, 503, "Lead read failed: NO_RESPONSE"],
      ["guard 400", { "Find Existing Task": sfError(400, "MALFORMED_QUERY") }, 422, "Existing Task lookup failed: MALFORMED_QUERY"],
      ["insert 503", { "Insert Task": sfError(503, "SERVER_UNAVAILABLE") }, 503, "Task create failed: SERVER_UNAVAILABLE"],
      ["insert rule", { "Insert Task": sfError(400, "FIELD_CUSTOM_VALIDATION_EXCEPTION") }, 422, "Task create failed: FIELD_CUSTOM_VALIDATION_EXCEPTION"],
      ["insert timeout", { "Insert Task": { networkError: "socket hang up" } }, 503, "Task create failed: NO_RESPONSE"],
      ["insert without id", { "Insert Task": { status: 201, body: { success: true } } }, 503, "Task create failed: MALFORMED"],
    ];
    for (const [name, routes, httpCode, error] of cases) {
      const { run, body, redis } = await ask(routes);
      expect(run.response?.httpCode, name).toBe(httpCode);
      expect(body, name).toMatchObject({ status: "error", error, retryable: httpCode === 503 });
      expect(leadActionErrorBodySchema.safeParse(body).success, name).toBe(true);
      expect(JSON.stringify(body), name).not.toContain("example.com");
      expect(redis.store.has(KEY), name).toBe(false);
    }
  });

  it("answers created, then replayed, then existing once the Redis record is gone (spec 16.3)", async () => {
    const redis = new FakeRedis();
    const first = await ask({}, {}, redis);
    expect(first.body).toMatchObject({ status: "created", replayed: false });
    const replay = await sendAction(createTask(), { salesforce: noSalesforce, redis });
    expect(replay.response?.body).toMatchObject({ status: "created", taskId: NEW_TASK, replayed: true });
    redis.store.delete(KEY);
    const again = await ask({ "Find Existing Task": rows([{ Id: NEW_TASK, Subject: OPEN }]) }, {}, redis);
    expect(again.body).toMatchObject({ status: "existing", taskId: NEW_TASK, replayed: false });
    expect(again.insert).toBeUndefined();
  });

  it("is read by the app's client", async () => {
    const out = await postLeadAction(createTask(), { fetch: workflowFetch({ salesforce: salesforce() }) });
    expect(out).toMatchObject({ ok: true, httpStatus: 200, response: { status: "created", taskId: NEW_TASK } });
  });
});
