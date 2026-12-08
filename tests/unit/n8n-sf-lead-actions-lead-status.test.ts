import { describe, expect, it, vi } from "vitest";
import { leadActionErrorBodySchema, leadStatusResponseSchema } from "@/server/salesforce/lead-actions";
import { postLeadAction } from "@/server/salesforce/n8n-client";
import { FakeRedis, TEST_TOKEN, loadWorkflow, nodeByName, targets, type SfReply } from "./n8n-sf-lead-actions-harness";
import { LEAD, USERS, actionsWf, fakeSalesforce, leadStatus, rows, sendAction, sfError, workflowFetch } from "./n8n-sf-lead-actions-fixtures";

// postLeadAction() signs with N8N_SIGNING_SECRET from the settings; never read the database here.
vi.mock("@/server/settings/integrations", () => ({ integrationSettings: async () => ({ N8N_SIGNING_SECRET: "n8n-lead-actions-test-secret" }) }));

/** lead_status of n8n/sf-lead-actions.json (spec 8.4, amendment 4): read-only. */

const countWf = loadWorkflow("sf-lead-contact-count.json");
const COUNT_ID = "REPLACE_WITH_SF_LEAD_CONTACT_COUNT_ID";
const subWorkflows = { [COUNT_ID]: countWf };

const leadRow = (over: Record<string, unknown> = {}) => ({
  attributes: { type: "Lead" },
  Id: LEAD,
  IsDeleted: false,
  MasterRecordId: null,
  IsConverted: false,
  OwnerId: USERS.rep,
  Status: "Working - Contacted",
  csbs__Status_Detail__c: "Meeting Booked",
  Meeting_booked_time__c: "2026-12-10T15:00:00.000+0000",
  Meeting_No_Show_Date_Time__c: null,
  Last_Status_Change_Date_Time__c: "2026-12-09T18:02:11.000+0000",
  Last_Status_Detail_Change__c: "2026-12-09T18:02:11.000+0000",
  ...over,
});

const history = (Field: string, DataType: string, OldValue: unknown, NewValue: unknown, CreatedDate: string, CreatedById: string, userType: string | null = "Standard") => ({
  attributes: { type: "LeadHistory" },
  Field,
  DataType,
  OldValue,
  NewValue,
  CreatedDate,
  CreatedById,
  CreatedBy: userType === null ? { attributes: { type: "Name" } } : { attributes: { type: "User" }, UserType: userType },
});

const count = (n: number): SfReply => ({ status: 200, body: { totalSize: n, done: true, records: [] } });

function salesforce(over: Record<string, SfReply> = {}) {
  return fakeSalesforce({
    "Read Lead Status": rows([leadRow()]),
    "Read Lead History": rows([]),
    "Find Rep Users": rows([{ Id: USERS.rep }]),
    "Read Lead Email": rows([{ Email: "ana@example.com" }]),
    "Count Open Leads": count(0),
    "Count Contacts": count(0),
    ...over,
  });
}

const ask = (over: Record<string, SfReply> = {}, opts: Parameters<typeof sendAction>[1] = {}) => {
  const redis = new FakeRedis();
  return sendAction(leadStatus(), { salesforce: salesforce(over), subWorkflows, redis, ...opts }).then((run) => ({ run, redis }));
};

describe("n8n/sf-lead-actions.json: lead_status", () => {
  it("is wired from the Action switch to Outcome and calls the contact count sub-workflow", () => {
    expect(targets(actionsWf, "Action", 1)).toEqual(["Read Lead Status"]);
    expect(targets(actionsWf, "Read Lead Status", 0)).toEqual(["Read Lead History"]);
    expect(targets(actionsWf, "Read Lead History", 0)).toEqual(["Find Rep Users"]);
    expect(targets(actionsWf, "Find Rep Users", 0)).toEqual(["Count Other Records?"]);
    expect([targets(actionsWf, "Count Other Records?", 0), targets(actionsWf, "Count Other Records?", 1)]).toEqual([["Build Count Input"], ["Lead Status Result"]]);
    expect(targets(actionsWf, "Build Count Input", 0)).toEqual(["Count Other Records"]);
    expect(targets(actionsWf, "Count Other Records", 0)).toEqual(["Lead Status Result"]);
    expect(targets(actionsWf, "Lead Status Result", 0)).toEqual(["Outcome"]);
    const sub = nodeByName(actionsWf, "Count Other Records");
    expect(sub.type).toBe("n8n-nodes-base.executeWorkflow");
    // The sub-workflow's id is set after it is imported (see the sticky note).
    expect(sub.parameters).toMatchObject({
      workflowId: { __rl: true, value: COUNT_ID, mode: "id", cachedResultName: "BTC Scheduler - SF Lead Contact Count" },
      workflowInputs: { mappingMode: "defineBelow", value: {} },
      mode: "each",
      options: { waitForSubWorkflow: true },
    });
    expect(sub.onError).toBe("continueRegularOutput");
  });

  it("answers ok with all nine Lead fields, times in UTC, and the counts", async () => {
    const { run, redis } = await ask({
      "Read Lead History": rows([
        history("csbs__Status_Detail__c", "Text", "Meeting Booked", "Call Back", "2026-12-10T15:41:07.000+0000", USERS.rep),
        history("Status", "Text", "Working - Contacted", "Application Out", "2026-12-10T10:45:00.000-0500", USERS.rep),
      ]),
      "Count Open Leads": count(1),
      "Count Contacts": count(2),
    });
    expect(run.response?.httpCode).toBe(200);
    expect(run.response?.body).toEqual({
      status: "ok",
      action: "lead_status",
      leadId: LEAD,
      reason: null,
      error: null,
      retryable: false,
      problems: [],
      replayed: false,
      lead: {
        isDeleted: false,
        merged: false,
        isConverted: false,
        status: "Working - Contacted",
        statusDetail: "Meeting Booked",
        meetingBookedTime: "2026-12-10T15:00:00Z",
        noShowStampedAt: null,
        lastStatusChangeAt: "2026-12-09T18:02:11Z",
        lastStatusDetailChangeAt: "2026-12-09T18:02:11Z",
      },
      rep: { resolved: true, userIds: [USERS.rep] },
      owner: { atStart: USERS.rep, now: USERS.rep },
      otherRecords: { openLeads: 1, contacts: 2 },
      changes: [
        { field: "csbs__Status_Detail__c", at: "2026-12-10T15:41:07Z", actor: "user", oldValue: "Meeting Booked", newValue: "Call Back" },
        { field: "Status", at: "2026-12-10T15:45:00Z", actor: "user", oldValue: "Working - Contacted", newValue: "Application Out" },
      ],
      truncated: false,
    });
    // The app reads it as a complete answer.
    const parsed = leadStatusResponseSchema.parse(run.response?.body);
    expect(parsed).toMatchObject({ status: "ok", truncated: false, problems: [] });

    // Read-only: GET requests only, the Lead by queryAll, no Redis.
    expect(run.requests.map((r) => [r.method, r.path])).toEqual([
      ["GET", "/queryAll"],
      ["GET", "/query"],
      ["GET", "/query"],
      ["GET", "/query"],
      ["GET", "/query"],
      ["GET", "/query"],
    ]);
    for (const r of run.requests) expect(r.headers.Authorization).toBe(`Bearer ${TEST_TOKEN}`);
    expect(redis.ops).toEqual([]);
    expect(run.ran).not.toContain("Idempotency Lookup");
    // The merchant's email stays inside the sub-workflow.
    expect(JSON.stringify(run.outputs["Count Other Records"])).not.toContain("example.com");
    expect(JSON.stringify(run.response)).not.toContain("example.com");
  });

  it("classifies actors: integration users and AutomatedProcess are integration, anyone else a user", async () => {
    const at = "2026-12-10T15:10:00.000+0000";
    const { run } = await ask({
      "Read Lead History": rows([
        history("Status", "Text", "A", "B", at, USERS.integration),
        history("Status", "Text", "B", "C", at, USERS.portal.slice(0, 15)),
        history("Status", "Text", "C", "D", at, "005Hp00000FlowXAAA", "AutomatedProcess"),
        history("Status", "Text", "D", "E", at, USERS.manager),
        history("Status", "Text", "E", "F", at, "005Hp00000GuestAAA", null),
        history("leadConverted", "Boolean", false, true, at, USERS.rep),
      ]),
    });
    const changes = run.response?.body.changes as { actor: string; oldValue: unknown; newValue: unknown }[];
    expect(changes.map((c) => c.actor)).toEqual(["integration", "integration", "integration", "user", "user", "user"]);
    expect(changes[5]).toMatchObject({ oldValue: false, newValue: true });
    expect(leadStatusResponseSchema.parse(run.response?.body).changes![5]).toMatchObject({ oldValue: "false", newValue: "true" });
  });

  it("keeps the Id rows of an owner change and rewinds the owner at the start", async () => {
    const { run } = await ask({
      "Read Lead Status": rows([leadRow({ OwnerId: USERS.newRep })]),
      "Read Lead History": rows([
        history("Owner", "EntityId", USERS.oldRep, USERS.rep, "2026-12-10T15:05:00.000+0000", USERS.integration),
        history("Owner", "Text", "Old Rep", "Rep One", "2026-12-10T15:05:00.000+0000", USERS.integration),
        history("Owner", "EntityId", USERS.rep, USERS.newRep, "2026-12-10T16:00:00.000+0000", USERS.manager),
        history("Owner", "Text", "Rep One", "New Rep", "2026-12-10T16:00:00.000+0000", USERS.manager),
      ]),
    });
    const body = run.response!.body;
    expect(body.owner).toEqual({ atStart: USERS.oldRep, now: USERS.newRep });
    expect(body.changes).toEqual([
      { field: "Owner", at: "2026-12-10T15:05:00Z", actor: "integration", oldValue: USERS.oldRep, newValue: USERS.rep },
      { field: "Owner", at: "2026-12-10T16:00:00Z", actor: "user", oldValue: USERS.rep, newValue: USERS.newRep },
    ]);
    // Names never leave n8n.
    expect(JSON.stringify(body)).not.toMatch(/Old Rep|Rep One|New Rep/);
  });

  it("resolves the rep by email and override, active or not", async () => {
    const both = await ask({ "Find Rep Users": rows([{ Id: USERS.rep }, { Id: "005Hp00000RepTwAAA" }]) });
    expect(both.run.response?.body.rep).toEqual({ resolved: true, userIds: [USERS.rep, "005Hp00000RepTwAAA"] });
    const none = await ask({ "Find Rep Users": rows([]) });
    expect(none.run.response?.body.rep).toEqual({ resolved: false, userIds: [] });
    const override = await sendAction(leadStatus({ rep: { email: "rep@bigthinkcapital.com", sfUserId: USERS.rep } }), { salesforce: salesforce(), subWorkflows });
    expect(override.requests[2].soql).toBe(`SELECT Id FROM User WHERE Email = 'rep@bigthinkcapital.com' OR Username = 'rep@bigthinkcapital.com' OR Id = '${USERS.rep}'`);
  });

  it("marks the history truncated at 200 rows or a second page", async () => {
    const many = Array.from({ length: 200 }, (_, i) => history("Status", "Text", "A", "B", `2026-12-10T15:${String(i % 60).padStart(2, "0")}:00.000+0000`, USERS.integration));
    const full = await ask({ "Read Lead History": rows(many) });
    expect(full.run.response?.body).toMatchObject({ status: "ok", truncated: true, problems: ["LeadHistory has more rows than one answer holds"] });
    const paged = await ask({ "Read Lead History": rows([], { done: false, nextRecordsUrl: "/services/data/v60.0/query/01g-2000" }) });
    expect(paged.run.response?.body).toMatchObject({ truncated: true });
    expect(leadStatusResponseSchema.parse(paged.run.response?.body).truncated).toBe(true);
  });

  it("fails safe on a malformed time: truncated, the field named, the value passed on unchanged", async () => {
    const { run } = await ask({ "Read Lead Status": rows([leadRow({ Meeting_No_Show_Date_Time__c: "yesterday" })]) });
    const body = run.response!.body;
    expect(body).toMatchObject({ status: "ok", truncated: true, problems: ["Salesforce answered malformed values: lead.noShowStampedAt"] });
    expect((body.lead as Record<string, unknown>).noShowStampedAt).toBe("yesterday");
    const parsed = leadStatusResponseSchema.parse(body);
    expect(parsed.truncated).toBe(true);
    expect(parsed.lead?.noShowStampedAt).toBeNull();

    const badChange = await ask({ "Read Lead History": rows([history("Status", "Text", "A", "B", "not a time", USERS.rep)]) });
    expect(badChange.run.response?.body).toMatchObject({ truncated: true, problems: ["Salesforce answered malformed values: changes"] });
    expect(leadStatusResponseSchema.parse(badChange.run.response?.body)).toMatchObject({ truncated: true, changes: null });

    const badFlag = await ask({ "Read Lead Status": rows([leadRow({ IsConverted: "no" })]) });
    expect(badFlag.run.response?.body).toMatchObject({ truncated: true, problems: ["Salesforce answered malformed values: lead.isConverted"] });
  });

  it("answers not_found for a Lead that does not exist, without counting", async () => {
    const { run } = await ask({ "Read Lead Status": rows([]) });
    expect(run.response).toMatchObject({ httpCode: 200, body: { status: "not_found", leadId: LEAD, lead: null, error: null } });
    expect(run.ran).not.toContain("Count Other Records");
    expect(leadStatusResponseSchema.parse(run.response?.body)).toMatchObject({ status: "not_found", lead: null, problems: [] });
  });

  it("reports deleted and merged Leads", async () => {
    const merged = await ask({ "Read Lead Status": rows([leadRow({ IsDeleted: true, MasterRecordId: "00Q5e00000ZyXwVEAV" })]), "Read Lead Email": rows([]) });
    expect(merged.run.response?.body).toMatchObject({ status: "ok", lead: { isDeleted: true, merged: true }, otherRecords: { openLeads: 0, contacts: 0 } });
    const deleted = await ask({ "Read Lead Status": rows([leadRow({ IsDeleted: true })]), "Read Lead Email": rows([]) });
    expect(deleted.run.response?.body).toMatchObject({ status: "ok", lead: { isDeleted: true, merged: false } });
  });

  it("answers 503 or 422 when a read fails, with codes only", async () => {
    const cases: [string, Record<string, SfReply>, number, string][] = [
      ["lead 503", { "Read Lead Status": sfError(503, "SERVER_UNAVAILABLE") }, 503, "Lead read failed: SERVER_UNAVAILABLE"],
      ["history 400", { "Read Lead History": sfError(400, "INVALID_FIELD") }, 422, "Lead history read failed: INVALID_FIELD"],
      ["rep timeout", { "Find Rep Users": { networkError: "ETIMEDOUT" } }, 503, "Rep lookup failed: NO_RESPONSE"],
      ["count 503", { "Count Contacts": sfError(503, "SERVER_UNAVAILABLE") }, 503, "Contact count failed: SERVER_UNAVAILABLE"],
      ["count query refused", { "Count Open Leads": sfError(400, "MALFORMED_QUERY") }, 422, "Open Lead count failed: MALFORMED_QUERY"],
    ];
    for (const [name, routes, httpCode, error] of cases) {
      const { run } = await ask(routes);
      expect(run.response?.httpCode, name).toBe(httpCode);
      expect(run.response?.body, name).toMatchObject({ status: "error", action: "lead_status", error, retryable: httpCode === 503 });
      expect(leadActionErrorBodySchema.safeParse(run.response?.body).success, name).toBe(true);
      expect(JSON.stringify(run.response), name).not.toMatch(/example\.com/);
    }
    // The sub-workflow id was not set after import: retried until it is.
    const missing = await ask({}, { subWorkflows: {} });
    expect(missing.run.response).toMatchObject({ httpCode: 503, body: { error: "Contact count sub-workflow failed", retryable: true } });
  });

  it("is read by the app's client", async () => {
    const out = await postLeadAction(leadStatus(), { fetch: workflowFetch({ salesforce: salesforce(), subWorkflows }) });
    expect(out).toMatchObject({ ok: true, httpStatus: 200, response: { status: "ok", truncated: false, rep: { resolved: true } } });
  });
});
