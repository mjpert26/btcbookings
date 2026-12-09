import { describe, expect, it } from "vitest";
import { FakeRedis, TEST_TOKEN, jsCode, loadWorkflow, nodeByName, type RunResult, type SfReply } from "./n8n-sf-lead-actions-harness";
import { BOOKING, LEAD, TASK, USERS, actionsWf, changeOwner, clearTask, createTask, fakeSalesforce, leadStatus, rows, sendAction, sfError } from "./n8n-sf-lead-actions-fixtures";

/**
 * Privacy and import notes of the Lead Actions workflows (spec 8.1 and 8.2): answers carry Ids,
 * picklist values, codes and counts only, never names, emails or the token, whatever Salesforce
 * answers; the merchant's email never leaves the sub-workflow; the sticky notes say how to import.
 */

const countWf = loadWorkflow("sf-lead-contact-count.json");
const COUNT_ID = "REPLACE_WITH_SF_LEAD_CONTACT_COUNT_ID";
const MERCHANT = "ana.ruiz@example.com";
const NAMES = ["Ana Ruiz", "Rep One", "Old Rep", "New Rep"];

/** Salesforce answers stuffed with names and emails that must never reach an answer. */
const chatty = (over: Record<string, SfReply> = {}) =>
  fakeSalesforce({
    "Find New Owner": rows([{ Id: USERS.newRep, Username: "new.rep@bigthinkcapital.com", Name: "New Rep", Email: "new.rep@bigthinkcapital.com" }]),
    "Find Acceptable Owners": rows([{ Id: USERS.oldRep, Name: "Old Rep", Email: "old.rep@bigthinkcapital.com" }, { Id: USERS.newRep, Name: "New Rep" }]),
    "Read Lead For Owner": rows([{ Id: LEAD, IsDeleted: false, MasterRecordId: null, IsConverted: false, OwnerId: USERS.oldRep, Status: "Working - Contacted", Name: "Ana Ruiz", Email: MERCHANT }]),
    "Patch Lead Owner": { status: 204 },
    "Find Meeting Tasks": rows([{ Id: "00THp00000MtgOnAAA", OwnerId: USERS.oldRep, Subject: "Meeting Booked" }]),
    "Move Meeting Tasks": { status: 200, body: [{ id: "00THp00000MtgOnAAA", success: true, errors: [] }] },
    "Read Owner Back": rows([{ OwnerId: USERS.newRep, Owner: { Name: "New Rep" } }]),
    "Read Lead Status": rows([
      {
        Id: LEAD,
        IsDeleted: false,
        MasterRecordId: null,
        IsConverted: false,
        OwnerId: USERS.rep,
        Status: "Working - Contacted",
        csbs__Status_Detail__c: "Meeting Booked",
        Meeting_booked_time__c: "2026-12-10T15:00:00.000+0000",
        Meeting_No_Show_Date_Time__c: null,
        Last_Status_Change_Date_Time__c: null,
        Last_Status_Detail_Change__c: null,
        Name: "Ana Ruiz",
        Email: MERCHANT,
      },
    ]),
    "Read Lead History": rows([
      { Field: "Owner", DataType: "EntityId", OldValue: USERS.oldRep, NewValue: USERS.rep, CreatedDate: "2026-12-10T15:01:00.000+0000", CreatedById: USERS.manager, CreatedBy: { UserType: "Standard", Name: "Rep One" } },
      { Field: "Owner", DataType: "Text", OldValue: "Old Rep", NewValue: "Rep One", CreatedDate: "2026-12-10T15:01:00.000+0000", CreatedById: USERS.manager, CreatedBy: { UserType: "Standard" } },
    ]),
    "Find Rep Users": rows([{ Id: USERS.rep, Name: "Rep One", Email: "rep@bigthinkcapital.com" }]),
    "Read Lead Email": rows([{ Email: MERCHANT }]),
    "Count Open Leads": { status: 200, body: { totalSize: 1, done: true, records: [] } },
    "Count Contacts": { status: 200, body: { totalSize: 0, done: true, records: [] } },
    "Find Task Owner": rows([{ Id: USERS.rep, Username: "rep@bigthinkcapital.com", Name: "Rep One" }]),
    "Read Lead For Task": rows([{ Id: LEAD, IsDeleted: false, IsConverted: false, Name: "Ana Ruiz" }]),
    "Find Existing Task": rows([]),
    "Insert Task": { status: 201, body: { id: "00THp00000NoShwAAA", success: true, errors: [] } },
    "Read Task": rows([{ Id: TASK, Subject: `BTC Scheduler: Rep No-Show [${BOOKING}]`, Description: "Scheduled ..." }]),
    "Patch Task": { status: 204 },
    ...over,
  });

/** Realistic Lead and history replies for the main workflow's own queries. */
const SELECTED_ONLY: Record<string, SfReply> = {
  "Read Lead Status": rows([
    {
      Id: LEAD,
      IsDeleted: false,
      MasterRecordId: null,
      IsConverted: false,
      OwnerId: USERS.rep,
      Status: "Working - Contacted",
      csbs__Status_Detail__c: "Meeting Booked",
      Meeting_booked_time__c: "2026-12-10T15:00:00.000+0000",
      Meeting_No_Show_Date_Time__c: null,
      Last_Status_Change_Date_Time__c: null,
      Last_Status_Detail_Change__c: null,
    },
  ]),
  "Find Rep Users": rows([{ Id: USERS.rep }]),
};

const leaks = (text: string) => [/@/, new RegExp(TEST_TOKEN), ...NAMES.map((n) => new RegExp(n))].filter((re) => re.test(text)).map(String);

describe("n8n/sf-lead-actions.json: privacy", () => {
  it("answers with Ids, picklist values, codes and counts only, whatever Salesforce sends", async () => {
    const requests = [changeOwner(), leadStatus(), createTask(), clearTask()];
    const failures: Record<string, SfReply>[] = [
      {},
      {
        "Find New Owner": sfError(400, "MALFORMED_QUERY"),
        "Read Lead Status": sfError(503, "SERVER_UNAVAILABLE"),
        "Find Task Owner": sfError(503, "SERVER_UNAVAILABLE"),
        "Read Task": sfError(400, "INVALID_FIELD"),
      },
      { "Patch Lead Owner": sfError(400, "FIELD_CUSTOM_VALIDATION_EXCEPTION"), "Count Contacts": sfError(400, "MALFORMED_QUERY"), "Insert Task": sfError(400, "REQUIRED_FIELD_MISSING"), "Patch Task": sfError(400, "FIELD_INTEGRITY_EXCEPTION") },
    ];
    let runs = 0;
    for (const req of requests) {
      for (const over of failures) {
        const run: RunResult = await sendAction(req, { salesforce: chatty(over), redis: new FakeRedis(), subWorkflows: { [COUNT_ID]: countWf } });
        runs++;
        expect(run.response, req.action).not.toBeNull();
        expect(leaks(JSON.stringify(run.response)), `${req.action} ${Object.keys(over).join(",")}`).toEqual([]);
      }
    }
    expect(runs).toBe(12);
  });

  it("keeps the merchant's email inside the sub-workflow, which saves no execution data", async () => {
    // Salesforce returns only the selected fields: the main workflow never selects a Lead's Email
    // or Name, so its Lead and history replies here carry none.
    const run = await sendAction(leadStatus(), { salesforce: chatty(SELECTED_ONLY), subWorkflows: { [COUNT_ID]: countWf } });
    const mainQueries = run.requests.filter((r) => !r.node.includes(" / ") && r.soql !== null).map((r) => String(r.soql));
    expect(mainQueries.length).toBeGreaterThanOrEqual(3);
    for (const q of mainQueries) expect(q.slice(0, q.indexOf(" FROM "))).not.toMatch(/\b(Email|Name)\b/);
    expect(run.response?.body).toMatchObject({ status: "ok", otherRecords: { openLeads: 1, contacts: 0 } });
    // Every node output of this workflow (kept for failed executions during the pilot) is free
    // of the merchant's email; the sub-workflow returns its counts only.
    expect(JSON.stringify(run.outputs)).not.toContain(MERCHANT);
    expect(run.outputs["Count Other Records"]).toEqual({ openLeads: 1, contacts: 0, error: null, retryable: false });
    expect(countWf.settings).toMatchObject({ saveDataSuccessExecution: "none", saveDataErrorExecution: "none" });
  });

  it("reads the signing secret only in Verify Signature and holds no secret of its own", () => {
    for (const wf of [actionsWf, countWf]) {
      for (const n of wf.nodes) {
        const text = JSON.stringify(n.parameters);
        if (n.name !== "Verify Signature" && n.type !== "n8n-nodes-base.stickyNote") expect(text, n.name).not.toContain("$env");
        expect(text, n.name).not.toMatch(/xox[abp]-|sk_live|-----BEGIN|Bearer [A-Za-z0-9!._-]{20,}/);
        expect(text, n.name).not.toMatch(/"password"|"apiKey"/);
      }
    }
  });
});

describe("n8n/sf-lead-actions.json: import notes", () => {
  it("describes the contract, Redis keys, stored outcomes and import steps in the sticky note", () => {
    const note = String(nodeByName(actionsWf, "Sticky Contract").parameters.content);
    for (const text of [
      "src/server/salesforce/lead-actions.ts",
      "btc-scheduler:lead-action:<idempotencyKey>",
      "btc-scheduler:lead-action:inflight:<idempotencyKey>",
      "in_flight",
      "updated, unchanged, converted_lead, lead_not_found, lead_merged",
      "created, existing, skipped converted_lead",
      "cleared, skipped task_not_found",
      "Sforce-Auto-Assign: FALSE",
      "7wen5ULQg7DBlCvC",
      "tPYBDOQFrX8Bp1vZ",
      "book.bigthinkcapital.com",
      "inactive",
      COUNT_ID,
      "saveDataErrorExecution",
      "overrideOwnerGuard",
      "005Hp00000j5OGEIA2",
    ]) {
      expect(note, text).toContain(text);
    }
    const subNote = String(nodeByName(countWf, "Sticky Contract").parameters.content);
    for (const text of ["{ leadId, token }", "never the email", "no execution data", "last node"]) expect(subNote, text).toContain(text);
  });

  it("names the sub-workflow by a placeholder id that the import replaces", () => {
    const uses = actionsWf.nodes.filter((n) => JSON.stringify(n.parameters).includes(COUNT_ID) && n.type !== "n8n-nodes-base.stickyNote").map((n) => n.name);
    expect(uses).toEqual(["Count Other Records"]);
  });

  it("keeps the Salesforce user constants of the spec in the code that uses them", () => {
    expect(jsCode(actionsWf, "Lead Status Result")).toContain("['005Vy00000TpHNtIAN', '005Vy00000a8wLRIAY']");
    expect(jsCode(actionsWf, "Decide Owner Change")).toContain("PARKING_OWNER_ID = '005Hp00000j5OGEIA2'");
    expect(jsCode(actionsWf, "Decide Owner Change")).toContain("INTEGRATION_OWNER_ID = '005Vy00000TpHNtIAN'");
  });

  it("keeps the Salesforce answer helpers identical in every Code node that uses them", () => {
    const block = (code: string) => {
      const start = code.indexOf("// --- Salesforce answer helpers");
      const end = code.indexOf("// --- end of Salesforce answer helpers ---");
      return start >= 0 && end > start ? code.slice(start, end) : null;
    };
    const copies = [actionsWf, countWf].flatMap((wf) => wf.nodes.filter((n) => n.type === "n8n-nodes-base.code").map((n) => block(String(n.parameters.jsCode)))).filter((b): b is string => b !== null);
    expect(copies.length).toBeGreaterThanOrEqual(10);
    expect(new Set(copies).size).toBe(1);
  });
});
