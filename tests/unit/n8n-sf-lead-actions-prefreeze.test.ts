import { describe, expect, it } from "vitest";
import {
  LEAD_EMAIL_PLACEHOLDER,
  connectionFromEnv,
  contactCountQueries,
  goLiveQueries,
  main,
  runQuery,
  workflowQueries,
  type SoqlQuery,
} from "../../scripts/n8n-sf-lead-actions-prefreeze-soql";
import { BOOKING, LEAD, TASK, changeOwner, clearTask, createTask, leadStatus, verifyBody } from "./n8n-sf-lead-actions-fixtures";
import { loadWorkflow, nodeByName, runCode } from "./n8n-sf-lead-actions-harness";

/**
 * scripts/n8n-sf-lead-actions-prefreeze-soql.ts: the read-only SOQL run of spec 16.3 before the
 * workflow files are frozen. The strings come from the workflow files themselves, and a run
 * makes GET query requests only and prints shapes and counts, never record values.
 */

const INSTANCE = "https://bigthink.my.salesforce.com";
const TOKEN = "00D-secret-session-token";
const OPTS = { leadId: LEAD, since: "2026-12-10T15:00:00Z", rep: "rep@bigthinkcapital.com", bookingId: BOOKING, taskId: TASK };

type Call = { url: URL; method: string; headers: Record<string, string> };

/** A fake Salesforce REST API answering by SOQL text. */
function fakeApi(answer: (soql: string) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, method: init?.method ?? "GET", headers: { ...((init?.headers ?? {}) as Record<string, string>) } });
    const { status, body } = answer(url.searchParams.get("q") ?? "");
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("pre-freeze SOQL script", () => {
  it("takes every query string from the workflow files", async () => {
    const queries = await workflowQueries(OPTS);
    const byName = Object.fromEntries(queries.map((q) => [q.name, q])) as Record<string, SoqlQuery>;
    const soql = async (body: unknown) => (await verifyBody(body)).soql as Record<string, string>;
    const status = await soql(leadStatus());
    const owner = await soql(changeOwner({ newOwner: { email: OPTS.rep, sfUserId: null }, acceptableOwners: [{ email: OPTS.rep, sfUserId: null }] }));
    const task = await soql(createTask());
    const clear = await soql(clearTask());

    expect(byName["lead_status: Lead"]).toEqual({ name: "lead_status: Lead", endpoint: "queryAll", soql: status.lead, show: "shape" });
    expect(byName["lead_status: LeadHistory"]).toMatchObject({ endpoint: "query", soql: status.history });
    expect(byName["lead_status: LeadHistory"].soql).toContain("TYPEOF CreatedBy WHEN User THEN UserType END");
    expect(byName["lead_status: rep users"]).toMatchObject({ endpoint: "query", soql: status.rep });
    expect(byName["create_task: Task guard"]).toMatchObject({ endpoint: "query", soql: task.taskGuard });
    expect(byName["create_task: owner"].soql).toBe(task.owner);
    expect(byName["create_task: Lead"]).toMatchObject({ endpoint: "queryAll", soql: task.lead });
    expect(byName["change_owner: new owner"].soql).toBe(owner.newOwner);
    expect(byName["change_owner: acceptable owners"].soql).toBe(owner.acceptable);
    expect(byName["change_owner: Lead"]).toMatchObject({ endpoint: "queryAll", soql: owner.lead });
    expect(byName["change_owner: owner read-back"].soql).toBe(owner.ownerBack);
    expect(byName["clear_task: Task"].soql).toBe(clear.task);

    // The contact count queries of the sub-workflow, with the Lead's email.
    const sub = loadWorkflow("sf-lead-contact-count.json");
    const input = await runCode(sub, "Check Input", {}, { json: { leadId: LEAD, token: "t" } });
    expect(byName["contact count: Lead email"]).toMatchObject({ endpoint: "query", soql: input[0].json.leadSoql, show: "shape" });
    const counts = await contactCountQueries(LEAD, "o'brien@example.com");
    const built = await runCode(sub, "Build Count Queries", { "Check Input": input[0].json, "Read Lead Email": { statusCode: 200, body: { done: true, records: [{ Email: "o'brien@example.com" }] } } });
    expect(counts.map((q) => q.soql)).toEqual([built[0].json.leadsSoql, built[0].json.contactsSoql]);
    expect(counts.every((q) => q.show === "count")).toBe(true);
    // Printed without a real email.
    expect(byName["contact count: open Leads"].soql).toContain(LEAD_EMAIL_PLACEHOLDER);
    expect(byName["contact count: Contacts"].soql).toContain(LEAD_EMAIL_PLACEHOLDER);

    for (const q of [...queries, ...goLiveQueries()]) expect(q.soql, q.name).toMatch(/^SELECT /);
  });

  it("lists the go-live checks of spec 16.3", () => {
    const text = goLiveQueries().map((q) => q.soql).join("\n");
    expect(text).toContain("FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = 'Lead'");
    for (const field of ["'Status'", "'csbs__Status_Detail__c'", "'OwnerId'", "'Meeting_booked_time__c'", "'Meeting_No_Show_Date_Time__c'", "'Last_Status_Change_Date_Time__c'", "'Last_Status_Detail_Change__c'"]) {
      expect(text).toContain(field);
    }
    expect(text).toContain("IsFieldHistoryTracked");
    expect(text).toContain("PermissionSet.Name = 'VR_Owner_Change_Lead'");
    expect(text).toContain("FROM Duplicate_Check_Settings__c");
  });

  it("prints the queries without a token or a run", async () => {
    const out: string[] = [];
    const code = await main(["--lead", LEAD, "--since", OPTS.since, "--rep", OPTS.rep], {}, (l) => out.push(l));
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain((await workflowQueries({ ...OPTS, taskId: null }))[0].soql);
    expect(text).toContain("TYPEOF CreatedBy WHEN User THEN UserType END");
    expect(text).not.toContain("clear_task: Task");
  });

  it("refuses bad arguments and a run without a Salesforce instance and token", async () => {
    const out: string[] = [];
    expect(await main([], {}, (l) => out.push(l))).toBe(2);
    expect(await main(["--lead", "001Hp00002abcdeIAA"], {}, (l) => out.push(l))).toBe(2);
    expect(await main(["--lead", LEAD, "--since", "2026-12-10"], {}, (l) => out.push(l))).toBe(2);
    expect(await main(["--lead", LEAD, "--rep", "x' OR Id != null"], {}, (l) => out.push(l))).toBe(2);
    expect(await main(["--lead", LEAD, "--run"], {}, (l) => out.push(l))).toBe(2);
    expect(() => connectionFromEnv({ SF_INSTANCE_URL: "http://bigthink.my.salesforce.com", SF_ACCESS_TOKEN: TOKEN })).toThrow(/https/);
    expect(() => connectionFromEnv({ SF_INSTANCE_URL: "https://evil.example.com", SF_ACCESS_TOKEN: TOKEN })).toThrow(/salesforce\.com/);
    expect(() => connectionFromEnv({ SF_INSTANCE_URL: INSTANCE })).toThrow(/SF_ACCESS_TOKEN/);
    expect(out.join("\n")).not.toContain(TOKEN);
  });

  it("runs a query with GET only and reports its shape, never its values", async () => {
    const api = fakeApi(() => ({
      status: 200,
      body: { totalSize: 1, done: true, records: [{ attributes: { type: "LeadHistory" }, Field: "Status", OldValue: "ana@example.com", CreatedBy: { attributes: { type: "User" }, UserType: "Standard" } }] },
    }));
    const conn = { instanceUrl: INSTANCE, token: TOKEN, fetch: api.fetchImpl };
    const report = await runQuery(conn, { name: "lead_status: LeadHistory", endpoint: "query", soql: "SELECT Field FROM LeadHistory", show: "shape" });
    expect(report).toEqual({ name: "lead_status: LeadHistory", httpStatus: 200, errorCode: null, totalSize: 1, done: true, fields: ["CreatedBy.UserType", "Field", "OldValue"], values: null });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0].method).toBe("GET");
    expect(api.calls[0].url.origin + api.calls[0].url.pathname).toBe(`${INSTANCE}/services/data/v60.0/query`);
    expect(api.calls[0].headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.stringify(report)).not.toContain("ana@example.com");

    const failed = await runQuery({ ...conn, fetch: fakeApi(() => ({ status: 400, body: [{ errorCode: "INVALID_FIELD", message: "No such column 'UserType' on ana@example.com" }] })).fetchImpl }, {
      name: "x",
      endpoint: "query",
      soql: "SELECT Id FROM Lead",
      show: "shape",
    });
    expect(failed).toMatchObject({ httpStatus: 400, errorCode: "INVALID_FIELD", fields: null });
    expect(JSON.stringify(failed)).not.toContain("ana@example.com");

    await expect(runQuery(conn, { name: "write", endpoint: "query", soql: "DELETE FROM Lead", show: "shape" })).rejects.toThrow(/SELECT/);
  });

  it("runs the pre-freeze set and the counts without printing the merchant's email or the token", async () => {
    const api = fakeApi((soql) => {
      if (soql.startsWith("SELECT Email FROM Lead")) return { status: 200, body: { totalSize: 1, done: true, records: [{ attributes: { type: "Lead" }, Email: "ana.ruiz@example.com" }] } };
      if (soql.startsWith("SELECT COUNT()")) return { status: 200, body: { totalSize: 3, done: true, records: [] } };
      if (soql.includes("FROM FieldDefinition")) {
        return { status: 200, body: { totalSize: 1, done: true, records: [{ attributes: { type: "FieldDefinition" }, QualifiedApiName: "Status", DataType: "Picklist", IsFieldHistoryTracked: true }] } };
      }
      if (soql.includes("FROM UserRole") || soql.includes("PowerPartner")) return { status: 200, body: { totalSize: 0, done: true, records: [] } };
      return { status: 200, body: { totalSize: 1, done: true, records: [{ attributes: { type: "X" }, Id: "005Hp00000RepOnAAA", Name: "Rep One" }] } };
    });
    const out: string[] = [];
    const code = await main(["--lead", LEAD, "--since", OPTS.since, "--rep", OPTS.rep, "--run", "--go-live"], { SF_INSTANCE_URL: INSTANCE, SF_ACCESS_TOKEN: TOKEN }, (l) => out.push(l), api.fetchImpl);
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(api.calls.every((c) => c.method === "GET" && c.url.origin === INSTANCE && /^\/services\/data\/v60\.0\/(query|queryAll)$/.test(c.url.pathname))).toBe(true);
    // Both counts ran with the Lead's real email, which is never printed.
    const countCalls = api.calls.map((c) => c.url.searchParams.get("q") ?? "").filter((q) => q.startsWith("SELECT COUNT() FROM Lead WHERE Email") || q.startsWith("SELECT COUNT() FROM Contact"));
    expect(countCalls).toHaveLength(2);
    expect(countCalls[0]).toContain("ana.ruiz@example.com");
    expect(text).not.toContain("ana.ruiz@example.com");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("Rep One");
    expect(text).toMatch(/contact count: open Leads: HTTP 200, 3 rows/);
    // Metadata checks print their values.
    expect(text).toContain("IsFieldHistoryTracked=true");
    expect(text).toMatch(/partner/i);
  });

  it("reports a failed partner visibility check as failed, never as zero rows", async () => {
    const run = async (answer: (soql: string, url: URL) => { status: number; body: unknown } | null) => {
      const calls: URL[] = [];
      const fetchImpl = (async (input: unknown) => {
        const url = new URL(String(input));
        calls.push(url);
        const soql = url.searchParams.get("q") ?? "";
        const special = answer(soql, url);
        const { status, body } = special ?? { status: 200, body: { totalSize: 0, done: true, records: [] } };
        return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
      }) as unknown as typeof fetch;
      const out: string[] = [];
      const code = await main(["--lead", LEAD, "--run", "--go-live"], { SF_INSTANCE_URL: INSTANCE, SF_ACCESS_TOKEN: TOKEN }, (l) => out.push(l), fetchImpl);
      return { code, text: out.join("\n") };
    };
    const partnerLines = (text: string) => text.split("\n").filter((l) => l.startsWith("partner visibility"));
    const ROLE = "00EHp000000RoleAAA";
    const GROUP = "00GHp000000GrpAAAA";

    // The UserRole query answers 500.
    const roleFailed = await run((soql) => (soql.includes("FROM UserRole") ? { status: 500, body: [{ errorCode: "UNKNOWN_EXCEPTION", message: "x" }] } : null));
    expect(roleFailed.code).toBe(1);
    expect(partnerLines(roleFailed.text).join("\n")).toMatch(/query failed/);
    expect(roleFailed.text).not.toMatch(/0 partner roles/);
    expect(roleFailed.text).not.toContain("NaN");

    // A follow-up page of the Group query fails.
    const pageFailed = await run((soql, url) => {
      if (soql.includes("FROM UserRole")) return { status: 200, body: { totalSize: 1, done: true, records: [{ Id: ROLE }] } };
      if (soql.includes("FROM Group WHERE")) return { status: 200, body: { totalSize: 2, done: false, nextRecordsUrl: "/services/data/v60.0/query/01gNext-2000", records: [{ Id: GROUP }] } };
      if (url.pathname.endsWith("/01gNext-2000")) return { status: 503, body: [{ errorCode: "SERVER_UNAVAILABLE", message: "x" }] };
      return null;
    });
    expect(pageFailed.code).toBe(1);
    expect(partnerLines(pageFailed.text).join("\n")).toMatch(/query failed/);
    expect(pageFailed.text).not.toMatch(/role groups,/);

    // A LeadShare count fails.
    const shareFailed = await run((soql) => {
      if (soql.includes("FROM UserRole")) return { status: 200, body: { totalSize: 1, done: true, records: [{ Id: ROLE }] } };
      if (soql.includes("FROM Group WHERE")) return { status: 200, body: { totalSize: 1, done: true, records: [{ Id: GROUP }] } };
      if (soql.includes("FROM LeadShare")) return { status: 500, body: [{ errorCode: "UNKNOWN_EXCEPTION", message: "x" }] };
      return null;
    });
    expect(shareFailed.code).toBe(1);
    expect(partnerLines(shareFailed.text).join("\n")).toMatch(/query failed/);
    expect(shareFailed.text).not.toContain("NaN");

    // The user mapping check also fails closed.
    const fetchImpl = fakeApi((soql) => (soql.includes("FROM User WHERE") ? { status: 500, body: [{ errorCode: "UNKNOWN_EXCEPTION", message: "x" }] } : { status: 200, body: { totalSize: 0, done: true, records: [] } })).fetchImpl;
    const out: string[] = [];
    const code = await main(["--lead", LEAD, "--run", "--users-list", "one@bigthinkcapital.com"], { SF_INSTANCE_URL: INSTANCE, SF_ACCESS_TOKEN: TOKEN }, (l) => out.push(l), fetchImpl);
    expect(out.join("\n")).toContain("one@bigthinkcapital.com: query failed");
    expect(code).toBe(1);
  });

  it("compares the strict and Lead Create rules for a list of BTC users", async () => {
    const api = fakeApi((soql) => {
      const strictRows: Record<string, unknown[]> = {
        "one@bigthinkcapital.com": [{ Id: "005Hp00000OneOnAAA", Username: "one@bigthinkcapital.com" }],
        "two@bigthinkcapital.com": [{ Id: "005Hp00000TwoAaAAA", Username: "two.a@bigthinkcapital.com" }, { Id: "005Hp00000TwoBbAAA", Username: "two.b@bigthinkcapital.com" }],
        "three@bigthinkcapital.com": [],
      };
      const plainRows: Record<string, unknown[]> = {
        "one@bigthinkcapital.com": [{ Id: "005Hp00000OneOnAAA" }],
        "two@bigthinkcapital.com": [{ Id: "005Hp00000TwoBbAAA" }],
        "three@bigthinkcapital.com": [{ Id: "005Hp00000ThrOnAAA" }],
      };
      const email = /'([^']+@[^']+)'/.exec(soql)?.[1] ?? "";
      const records = (soql.includes("UserType = 'Standard'") ? strictRows[email] : plainRows[email]) ?? [];
      return { status: 200, body: { totalSize: records.length, done: true, records } };
    });
    const out: string[] = [];
    const code = await main(
      ["--lead", LEAD, "--run", "--users-list", "one@bigthinkcapital.com,two@bigthinkcapital.com,three@bigthinkcapital.com"],
      { SF_INSTANCE_URL: INSTANCE, SF_ACCESS_TOKEN: TOKEN },
      (l) => out.push(l),
      api.fetchImpl,
    );
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("one@bigthinkcapital.com: strict 005Hp00000OneOnAAA, Lead Create 005Hp00000OneOnAAA");
    expect(text).toContain("two@bigthinkcapital.com: strict ambiguous, Lead Create 005Hp00000TwoBbAAA (rules differ)");
    expect(text).toContain("three@bigthinkcapital.com: strict not found, Lead Create 005Hp00000ThrOnAAA (rules differ)");
    // Lead Create's own lookup, as its Resolve Owner node writes it.
    const resolve = String(nodeByName(loadWorkflow("sf-lead-create.json"), "Resolve Owner").parameters.url);
    expect(resolve).toContain("SELECT Id, Name FROM User WHERE Email = '${$('Verify Signature').first().json.ownerEmailEsc}' AND IsActive = true LIMIT 1");
    expect(api.calls.map((c) => c.url.searchParams.get("q"))).toContain("SELECT Id, Name FROM User WHERE Email = 'three@bigthinkcapital.com' AND IsActive = true LIMIT 1");
  });
});
