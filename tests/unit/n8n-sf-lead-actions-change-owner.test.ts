import { describe, expect, it, vi } from "vitest";
import { changeOwnerResponseSchema, leadActionErrorBodySchema, type ChangeOwnerRequest } from "@/server/salesforce/lead-actions";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import { FakeRedis, TEST_TOKEN, targets, type SfReply } from "./n8n-sf-lead-actions-harness";
import { LEAD, USERS, actionsWf, changeOwner, fakeSalesforce, rows, sendAction, sfError, workflowFetch } from "./n8n-sf-lead-actions-fixtures";

// postLeadAction() signs with N8N_SIGNING_SECRET from the settings; never read the database here.
vi.mock("@/server/settings/integrations", () => ({ integrationSettings: async () => ({ N8N_SIGNING_SECRET: "n8n-lead-actions-test-secret" }) }));

/** change_owner of n8n/sf-lead-actions.json (spec 3.2, 3.4, 3.6 and 8.3). */

const KEY = `btc-scheduler:lead-action:${changeOwner().idempotencyKey}`;
const TASK1 = "00THp00000MtgOnAAA";
const TASK2 = "00THp00000MtgTwAAA";
const INACTIVE_OLD = "005Hp00000OldInAAA";

const leadRow = (over: Record<string, unknown> = {}) => ({
  attributes: { type: "Lead" },
  Id: LEAD,
  IsDeleted: false,
  MasterRecordId: null,
  IsConverted: false,
  OwnerId: USERS.oldRep,
  Status: "Working - Contacted",
  ...over,
});

function salesforce(over: Record<string, SfReply> = {}) {
  return fakeSalesforce({
    "Find New Owner": rows([{ Id: USERS.newRep, Username: "new.rep@bigthinkcapital.com" }]),
    "Find Acceptable Owners": rows([{ Id: USERS.oldRep }, { Id: USERS.newRep }]),
    "Read Lead For Owner": rows([leadRow()]),
    "Patch Lead Owner": { status: 204 },
    "Find Meeting Tasks": rows([{ Id: TASK1, OwnerId: USERS.oldRep }]),
    "Move Meeting Tasks": { status: 200, body: [{ id: TASK1, success: true, errors: [] }] },
    "Read Owner Back": rows([{ OwnerId: USERS.newRep }]),
    ...over,
  });
}

async function ask(over: Record<string, SfReply> = {}, req: Partial<ChangeOwnerRequest> = {}, redis = new FakeRedis()) {
  const run = await sendAction(changeOwner(req), { salesforce: salesforce(over), redis });
  return { run, redis, body: run.response!.body, writes: run.requests.filter((r) => r.method !== "GET") };
}

const taskSoql = (ids: string[]) =>
  `SELECT Id, OwnerId FROM Task WHERE WhoId = '${LEAD}' AND Subject = 'Meeting Booked' AND IsClosed = false AND rcsfl__call_start_time__c = 2026-12-10T15:00:00Z ` +
  `AND OwnerId IN (${ids.map((i) => `'${i}'`).join(", ")}) AND OwnerId != '${USERS.newRep}' LIMIT 200`;

describe("n8n/sf-lead-actions.json: change_owner", () => {
  it("is wired from the Action switch to Outcome", () => {
    const pair = (name: string) => [targets(actionsWf, name, 0), targets(actionsWf, name, 1)];
    expect(targets(actionsWf, "Action", 0)).toEqual(["Find New Owner"]);
    expect(targets(actionsWf, "Find New Owner", 0)).toEqual(["Find Acceptable Owners"]);
    expect(targets(actionsWf, "Find Acceptable Owners", 0)).toEqual(["Read Lead For Owner"]);
    expect(targets(actionsWf, "Read Lead For Owner", 0)).toEqual(["Decide Owner Change"]);
    expect(targets(actionsWf, "Decide Owner Change", 0)).toEqual(["Owner Patch Needed?"]);
    expect(pair("Owner Patch Needed?")).toEqual([["Patch Lead Owner"], ["Continue Owner Change?"]]);
    expect(targets(actionsWf, "Patch Lead Owner", 0)).toEqual(["Check Owner Patch"]);
    expect(targets(actionsWf, "Check Owner Patch", 0)).toEqual(["Continue Owner Change?"]);
    expect(pair("Continue Owner Change?")).toEqual([["Move Meeting Task?"], ["Change Owner Result"]]);
    expect(pair("Move Meeting Task?")).toEqual([["Find Meeting Tasks"], ["Read Owner Back"]]);
    expect(targets(actionsWf, "Find Meeting Tasks", 0)).toEqual(["Build Task Moves"]);
    expect(targets(actionsWf, "Build Task Moves", 0)).toEqual(["Tasks To Move?"]);
    expect(pair("Tasks To Move?")).toEqual([["Move Meeting Tasks"], ["Read Owner Back"]]);
    expect(targets(actionsWf, "Move Meeting Tasks", 0)).toEqual(["Read Owner Back"]);
    expect(targets(actionsWf, "Read Owner Back", 0)).toEqual(["Change Owner Result"]);
    expect(targets(actionsWf, "Change Owner Result", 0)).toEqual(["Outcome"]);
  });

  it("changes the owner, moves the open Meeting Booked Task and reads the owner back", async () => {
    const { run, redis, body, writes } = await ask();
    expect(run.response?.httpCode).toBe(200);
    expect(body).toEqual({
      status: "updated",
      action: "change_owner",
      leadId: LEAD,
      reason: null,
      error: null,
      retryable: false,
      problems: [],
      replayed: false,
      previousOwnerId: USERS.oldRep,
      ownerId: USERS.newRep,
      ownerApplied: true,
      taskMoved: 1,
    });
    expect(run.requests.map((r) => [r.node, r.method, r.path])).toEqual([
      ["Find New Owner", "GET", "/query"],
      ["Find Acceptable Owners", "GET", "/query"],
      ["Read Lead For Owner", "GET", "/queryAll"],
      ["Patch Lead Owner", "PATCH", `/sobjects/Lead/${LEAD}`],
      ["Find Meeting Tasks", "GET", "/query"],
      ["Move Meeting Tasks", "PATCH", "/composite/sobjects"],
      ["Read Owner Back", "GET", "/query"],
    ]);
    // The owner-only PATCH: no Status, Phone or Email.
    expect(writes[0].body).toEqual({ OwnerId: USERS.newRep });
    expect(writes[1].body).toEqual({ allOrNone: false, records: [{ attributes: { type: "Task" }, id: TASK1, OwnerId: USERS.newRep }] });
    for (const w of writes) expect(w.headers["Sforce-Auto-Assign"]).toBe("FALSE");
    for (const r of run.requests) expect(r.headers.Authorization).toBe(`Bearer ${TEST_TOKEN}`);
    // Only Tasks of acceptable owners at this booking's start, never the new owner's own.
    expect(run.requests[4].soql).toBe(taskSoql([USERS.oldRep]));
    expect(run.requests[6].soql).toBe(`SELECT OwnerId FROM Lead WHERE Id = '${LEAD}'`);
    expect(JSON.parse(redis.store.get(KEY)!)).toMatchObject({ status: "updated", ownerApplied: true });
    expect(changeOwnerResponseSchema.parse(body)).toMatchObject({ status: "updated", taskMoved: 1, ownerApplied: true });
  });

  it("answers unchanged without a Lead write, and still moves the Task", async () => {
    const { body, writes, redis } = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.newRep })]) });
    expect(body).toMatchObject({ status: "unchanged", previousOwnerId: USERS.newRep, ownerId: USERS.newRep, ownerApplied: true, taskMoved: 1, problems: [] });
    expect(writes.map((w) => w.node)).toEqual(["Move Meeting Tasks"]);
    expect(redis.store.has(KEY)).toBe(true);
  });

  it("reports an owner a Salesforce flow changed after the write", async () => {
    const { body } = await ask({ "Read Owner Back": rows([{ OwnerId: "005Hp00000RoutedAA" }]) });
    expect(body).toMatchObject({ status: "updated", ownerApplied: false, ownerId: "005Hp00000RoutedAA" });
  });

  it("leaves Tasks alone when asked, or when there is none to move", async () => {
    const off = await ask({}, { moveMeetingTask: false });
    expect(off.body).toMatchObject({ status: "updated", taskMoved: 0 });
    expect(off.run.requests.map((r) => r.node)).not.toContain("Find Meeting Tasks");
    const none = await ask({ "Find Meeting Tasks": rows([]) });
    expect(none.body).toMatchObject({ status: "updated", taskMoved: 0, problems: [] });
    expect(none.writes.map((w) => w.node)).toEqual(["Patch Lead Owner"]);
  });

  it("skips when the new owner has no Salesforce user, or more than one", async () => {
    const missing = await ask({ "Find New Owner": rows([]) });
    expect(missing.body).toMatchObject({ status: "skipped", reason: "owner_not_found", previousOwnerId: null, ownerId: null, ownerApplied: null, taskMoved: 0 });
    expect(missing.writes).toEqual([]);
    // Mapping skips are not stored: fixing the mapping and retrying works.
    expect(missing.redis.store.has(KEY)).toBe(false);

    const two = await ask({ "Find New Owner": rows([{ Id: USERS.newRep, Username: "nrep@bigthinkcapital.com" }, { Id: "005Hp00000NewR2AAA", Username: "new.rep2@bigthinkcapital.com" }]) });
    expect(two.body).toMatchObject({ status: "skipped", reason: "owner_ambiguous" });
    expect(two.writes).toEqual([]);

    // The row whose Username is the email wins over others with the same Email.
    const preferred = await ask({
      "Find New Owner": rows([{ Id: "005Hp00000NewR2AAA", Username: "new.rep.sales@bigthinkcapital.com" }, { Id: USERS.newRep, Username: "New.Rep@BigThinkCapital.com" }]),
    });
    expect(preferred.body).toMatchObject({ status: "updated", ownerId: USERS.newRep });
    expect(preferred.writes[0].body).toEqual({ OwnerId: USERS.newRep });
  });

  it("uses an override Id only when it is an active Standard user", async () => {
    const req = { newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: USERS.newRep } };
    const found = await ask({ "Find New Owner": rows([{ Id: USERS.newRep, Username: "nrep@bigthinkcapital.com" }]) }, req);
    expect(found.body).toMatchObject({ status: "updated", ownerId: USERS.newRep });
    expect(found.run.requests[0].soql).toBe(`SELECT Id, Username FROM User WHERE Id = '${USERS.newRep}' AND IsActive = true AND UserType = 'Standard'`);
    const inactive = await ask({ "Find New Owner": rows([]) }, req);
    expect(inactive.body).toMatchObject({ status: "skipped", reason: "owner_not_found" });
  });

  it("never sets the parking owner, whether found by email or by override", async () => {
    const byEmail = await ask({ "Find New Owner": rows([{ Id: USERS.parking, Username: "new.rep@bigthinkcapital.com" }]) });
    expect(byEmail.body).toMatchObject({ status: "skipped", reason: "parking_owner" });
    expect(byEmail.writes).toEqual([]);
    expect(byEmail.redis.store.has(KEY)).toBe(false);
    const byOverride = await ask(
      { "Find New Owner": rows([{ Id: USERS.parking, Username: "parking@bigthinkcapital.com" }]) },
      { newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: USERS.parking.slice(0, 15) }, overrideOwnerGuard: true },
    );
    expect(byOverride.body).toMatchObject({ status: "skipped", reason: "parking_owner" });
  });

  it("skips Leads that are gone, merged or converted, and stores those outcomes", async () => {
    const cases: [string, SfReply, string][] = [
      ["no row", rows([]), "lead_not_found"],
      ["deleted", rows([leadRow({ IsDeleted: true })]), "lead_not_found"],
      ["merged", rows([leadRow({ IsDeleted: true, MasterRecordId: "00Q5e00000ZyXwVEAV" })]), "lead_merged"],
      ["converted", rows([leadRow({ IsConverted: true })]), "converted_lead"],
    ];
    for (const [name, lead, reason] of cases) {
      const { body, writes, redis } = await ask({ "Read Lead For Owner": lead });
      expect(body, name).toMatchObject({ status: "skipped", reason, taskMoved: 0, ownerApplied: null });
      expect(writes, name).toEqual([]);
      expect(JSON.parse(redis.store.get(KEY)!), name).toMatchObject({ status: "skipped", reason });
    }
  });

  it("never moves a Hot Lead, even with the override", async () => {
    for (const overrideOwnerGuard of [false, true]) {
      const { body, writes, redis } = await ask({ "Read Lead For Owner": rows([leadRow({ Status: "Hot Lead" })]) }, { overrideOwnerGuard });
      expect(body).toMatchObject({ status: "skipped", reason: "hot_lead", previousOwnerId: USERS.oldRep, ownerId: USERS.oldRep });
      expect(writes).toEqual([]);
      expect(redis.store.has(KEY)).toBe(false);
    }
  });

  it("skips a Lead someone else owns now, without storing it, so a retry after a fix works", async () => {
    const redis = new FakeRedis();
    const elsewhere = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.manager })]) }, {}, redis);
    expect(elsewhere.body).toMatchObject({ status: "skipped", reason: "owner_changed_elsewhere", previousOwnerId: USERS.manager, ownerId: USERS.manager });
    expect(elsewhere.writes).toEqual([]);
    expect(redis.store.has(KEY)).toBe(false);
    const retried = await ask({}, {}, redis);
    expect(retried.body).toMatchObject({ status: "updated", replayed: false });

    // The Merchant Portal integration user is not the n8n integration user.
    const portal = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.portal })]) });
    expect(portal.body).toMatchObject({ status: "skipped", reason: "owner_changed_elsewhere" });
  });

  it("accepts an inactive user with a host's email, a queue and the integration user as the current owner", async () => {
    const inactive = await ask({
      "Find Acceptable Owners": rows([{ Id: USERS.oldRep }, { Id: INACTIVE_OLD }, { Id: USERS.newRep }]),
      "Read Lead For Owner": rows([leadRow({ OwnerId: INACTIVE_OLD })]),
      "Find Meeting Tasks": rows([]),
    });
    expect(inactive.body).toMatchObject({ status: "updated", previousOwnerId: INACTIVE_OLD });
    expect(inactive.run.requests.find((r) => r.node === "Find Meeting Tasks")?.soql).toBe(taskSoql([USERS.oldRep, INACTIVE_OLD]));
    for (const owner of [USERS.queue, USERS.integration, USERS.integration.slice(0, 15)]) {
      const { body } = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: owner })]) });
      expect(body, owner).toMatchObject({ status: "updated", previousOwnerId: owner });
    }
  });

  it("with overrideOwnerGuard, skips only the owner guard and moves the current owner's Task too", async () => {
    const { body, run } = await ask(
      { "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.manager })]), "Find Meeting Tasks": rows([{ Id: TASK1, OwnerId: USERS.manager }]) },
      { overrideOwnerGuard: true },
    );
    expect(body).toMatchObject({ status: "updated", previousOwnerId: USERS.manager, taskMoved: 1 });
    expect(run.requests.find((r) => r.node === "Find Meeting Tasks")?.soql).toBe(taskSoql([USERS.oldRep, USERS.manager]));
    // Converted, merged and deleted Leads still win.
    const converted = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.manager, IsConverted: true })]) }, { overrideOwnerGuard: true });
    expect(converted.body).toMatchObject({ status: "skipped", reason: "converted_lead" });
  });

  it("maps a failed owner write by Salesforce's error code", async () => {
    const cases: [string, SfReply, number, Record<string, unknown>][] = [
      ["converted meanwhile", sfError(400, "CANNOT_UPDATE_CONVERTED_LEAD"), 200, { status: "skipped", reason: "converted_lead" }],
      ["deleted meanwhile", sfError(404, "ENTITY_IS_DELETED"), 200, { status: "skipped", reason: "lead_not_found" }],
      ["validation rule", sfError(400, "FIELD_CUSTOM_VALIDATION_EXCEPTION"), 422, { status: "error", error: "Owner change failed: FIELD_CUSTOM_VALIDATION_EXCEPTION", retryable: false }],
      ["row lock", sfError(400, "UNABLE_TO_LOCK_ROW"), 503, { status: "error", error: "Owner change failed: UNABLE_TO_LOCK_ROW", retryable: true }],
      ["timeout", { networkError: "ETIMEDOUT" }, 503, { status: "error", error: "Owner change failed: NO_RESPONSE", retryable: true }],
    ];
    for (const [name, reply, httpCode, expected] of cases) {
      const { run, body, writes } = await ask({ "Patch Lead Owner": reply });
      expect(run.response?.httpCode, name).toBe(httpCode);
      expect(body, name).toMatchObject(expected);
      // Nothing follows a failed owner write.
      expect(writes.map((w) => w.node), name).toEqual(["Patch Lead Owner"]);
      expect(run.requests.map((r) => r.node), name).not.toContain("Read Owner Back");
      expect(JSON.stringify(body), name).not.toContain("example.com");
      if (httpCode !== 200) expect(leadActionErrorBodySchema.safeParse(body).success, name).toBe(true);
    }
  });

  it("reports a Task move that failed and does not store the outcome, so a retry completes it", async () => {
    const redis = new FakeRedis();
    const lookup = await ask({ "Find Meeting Tasks": sfError(503, "SERVER_UNAVAILABLE") }, {}, redis);
    expect(lookup.body).toMatchObject({ status: "updated", taskMoved: 0, problems: ["Meeting Booked Task lookup failed: SERVER_UNAVAILABLE"] });
    expect(redis.store.has(KEY)).toBe(false);

    const partial = await ask({
      "Find Meeting Tasks": rows([{ Id: TASK1, OwnerId: USERS.oldRep }, { Id: TASK2, OwnerId: USERS.oldRep }]),
      "Move Meeting Tasks": { status: 200, body: [{ id: TASK1, success: true, errors: [] }, { success: false, errors: [{ statusCode: "UNABLE_TO_LOCK_ROW", message: "locked", fields: [] }] }] },
    }, {}, redis);
    expect(partial.body).toMatchObject({ status: "updated", taskMoved: 1, problems: ["Meeting Booked Task move failed: UNABLE_TO_LOCK_ROW"] });
    expect(redis.store.has(KEY)).toBe(false);

    const refused = await ask({ "Move Meeting Tasks": sfError(500, "UNKNOWN_EXCEPTION") }, {}, redis);
    expect(refused.body).toMatchObject({ status: "updated", taskMoved: 0, problems: ["Meeting Booked Task move failed: UNKNOWN_EXCEPTION"] });

    // The retry finds the Lead already with the new owner and completes the Task move.
    const retry = await ask({ "Read Lead For Owner": rows([leadRow({ OwnerId: USERS.newRep })]) }, {}, redis);
    expect(retry.body).toMatchObject({ status: "unchanged", taskMoved: 1, problems: [] });
    expect(redis.store.has(KEY)).toBe(true);
  });

  it("reports a failed read-back without storing the outcome", async () => {
    const { body, redis } = await ask({ "Read Owner Back": sfError(503, "SERVER_UNAVAILABLE") });
    expect(body).toMatchObject({ status: "updated", ownerApplied: null, ownerId: null, problems: ["Owner read-back failed: SERVER_UNAVAILABLE"] });
    expect(redis.store.has(KEY)).toBe(false);
  });

  it("answers 503 or 422 when a read before the write fails", async () => {
    const cases: [string, Record<string, SfReply>, number, string][] = [
      ["new owner 503", { "Find New Owner": sfError(503, "SERVER_UNAVAILABLE") }, 503, "New owner lookup failed: SERVER_UNAVAILABLE"],
      ["acceptable 400", { "Find Acceptable Owners": sfError(400, "MALFORMED_QUERY") }, 422, "Acceptable owner lookup failed: MALFORMED_QUERY"],
      ["lead timeout", { "Read Lead For Owner": { networkError: "ETIMEDOUT" } }, 503, "Lead read failed: NO_RESPONSE"],
    ];
    for (const [name, routes, httpCode, error] of cases) {
      const { run, body, writes } = await ask(routes);
      expect(run.response?.httpCode, name).toBe(httpCode);
      expect(body, name).toMatchObject({ status: "error", error, retryable: httpCode === 503 });
      expect(writes, name).toEqual([]);
    }
  });

  it("is read by the app's client", async () => {
    const out = await postLeadAction(changeOwner(), { fetch: workflowFetch({ salesforce: salesforce() }) });
    expect(out).toMatchObject({ ok: true, httpStatus: 200, response: { status: "updated", ownerApplied: true, taskMoved: 1 } });
    const skipped = await postLeadAction(changeOwner(), { fetch: workflowFetch({ salesforce: salesforce({ "Find New Owner": rows([]) }) }) });
    expect(skipped).toMatchObject({ ok: true, response: { status: "skipped", reason: "owner_not_found" } });
  });
});
