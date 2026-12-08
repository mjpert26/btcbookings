import { describe, expect, it } from "vitest";
import { jsCode, loadWorkflow, nodeByName, runWorkflow, targets } from "./n8n-sf-lead-actions-harness";
import { LEAD, fakeSalesforce, rows, sfError } from "./n8n-sf-lead-actions-fixtures";

/**
 * n8n/sf-lead-contact-count.json ("BTC Scheduler - SF Lead Contact Count", spec 8.1): the one
 * step of lead_status that reads a merchant's email. It counts other open Leads and Contacts
 * with the Lead's email and returns the counts only, and keeps no execution data.
 */

const sub = loadWorkflow("sf-lead-contact-count.json");
const TOKEN = "token-from-the-parent";
const MERCHANT = "O'Brien.Ana@Example.com";

const count = (n: number) => ({ status: 200, body: { totalSize: n, done: true, records: [] } });
const run = (routes: Parameters<typeof fakeSalesforce>[0], input: Record<string, unknown> = { leadId: LEAD, token: TOKEN }) =>
  runWorkflow(sub, { input, salesforce: fakeSalesforce(routes) });

describe("n8n/sf-lead-contact-count.json: structure", () => {
  it("is a sub-workflow without a webhook that keeps no execution data", () => {
    expect(sub.name).toBe("BTC Scheduler - SF Lead Contact Count");
    expect(sub.active ?? false).toBe(false);
    expect(sub.settings).toEqual({
      executionOrder: "v1",
      saveDataSuccessExecution: "none",
      saveDataErrorExecution: "none",
      saveManualExecutions: false,
      callerPolicy: "workflowsFromSameOwner",
      timezone: "America/New_York",
    });
    const trigger = nodeByName(sub, "When Called");
    expect(trigger).toMatchObject({ type: "n8n-nodes-base.executeWorkflowTrigger", typeVersion: 1.1, parameters: { inputSource: "passthrough" } });
    for (const type of ["n8n-nodes-base.webhook", "n8n-nodes-base.respondToWebhook", "n8n-nodes-base.executeWorkflow", "n8n-nodes-base.redis"]) {
      expect(sub.nodes.filter((n) => n.type === type), type).toEqual([]);
    }
  });

  it("has a consistent graph that always ends in Return Counts", () => {
    const VERSIONS: Record<string, number> = {
      "n8n-nodes-base.executeWorkflowTrigger": 1.1,
      "n8n-nodes-base.code": 2,
      "n8n-nodes-base.if": 2.2,
      "n8n-nodes-base.httpRequest": 4.3,
      "n8n-nodes-base.stickyNote": 1,
    };
    const ids = new Set(sub.nodes.map((n) => n.id));
    expect(ids.size).toBe(sub.nodes.length);
    expect(new Set(sub.nodes.map((n) => n.position.join(","))).size).toBe(sub.nodes.length);
    for (const n of sub.nodes) {
      expect(VERSIONS[n.type], n.name).toBe(n.typeVersion);
      expect(n.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    }
    for (const [src, conn] of Object.entries(sub.connections)) {
      for (const out of conn.main) expect(out.length, src).toBeLessThanOrEqual(1);
    }
    for (const n of sub.nodes.filter((x) => x.type === "n8n-nodes-base.if")) {
      expect(targets(sub, n.name, 0), n.name).toHaveLength(1);
      expect(targets(sub, n.name, 1), n.name).toHaveLength(1);
    }
    // n8n hands the last node's item to the caller, so every path must end in Return Counts.
    const ends = sub.nodes.filter((n) => n.type !== "n8n-nodes-base.stickyNote" && !(sub.connections[n.name]?.main ?? []).some((o) => o.length)).map((n) => n.name);
    expect(ends).toEqual(["Return Counts"]);
    expect(targets(sub, "When Called", 0)).toEqual(["Check Input"]);
    expect(targets(sub, "Check Input", 0)).toEqual(["Input Valid?"]);
    expect([targets(sub, "Input Valid?", 0), targets(sub, "Input Valid?", 1)]).toEqual([["Read Lead Email"], ["Return Counts"]]);
    expect(targets(sub, "Read Lead Email", 0)).toEqual(["Build Count Queries"]);
    expect(targets(sub, "Build Count Queries", 0)).toEqual(["Count Needed?"]);
    expect([targets(sub, "Count Needed?", 0), targets(sub, "Count Needed?", 1)]).toEqual([["Count Open Leads"], ["Return Counts"]]);
    expect(targets(sub, "Count Open Leads", 0)).toEqual(["Count Contacts"]);
    expect(targets(sub, "Count Contacts", 0)).toEqual(["Return Counts"]);
  });

  it("uses the caller's token and no credential", () => {
    for (const n of sub.nodes) expect(n.credentials, n.name).toBeUndefined();
    for (const n of sub.nodes.filter((x) => x.type === "n8n-nodes-base.httpRequest")) {
      const headers = (n.parameters.headerParameters as { parameters: { name: string; value: string }[] }).parameters;
      expect(headers, n.name).toContainEqual({ name: "Authorization", value: "=Bearer {{ $('When Called').first().json.token }}" });
      expect(n.parameters.method ?? "GET", n.name).toBe("GET");
      expect(n.onError, n.name).toBe("continueRegularOutput");
    }
    expect(() => jsCode(sub, "Return Counts")).not.toThrow();
  });
});

describe("n8n/sf-lead-contact-count.json: counts", () => {
  it("counts other open Leads and Contacts with the Lead's email", async () => {
    const r = await run({
      "Read Lead Email": rows([{ attributes: { type: "Lead" }, Email: ` ${MERCHANT} ` }]),
      "Count Open Leads": count(2),
      "Count Contacts": count(1),
    });
    expect(r.last).toEqual({ openLeads: 2, contacts: 1, error: null, retryable: false });
    expect(r.requests.map((q) => [q.method, q.path, q.soql])).toEqual([
      ["GET", "/query", `SELECT Email FROM Lead WHERE Id = '${LEAD}'`],
      ["GET", "/query", `SELECT COUNT() FROM Lead WHERE Email = 'o\\'brien.ana@example.com' AND IsConverted = false AND Id != '${LEAD}'`],
      ["GET", "/query", "SELECT COUNT() FROM Contact WHERE Email = 'o\\'brien.ana@example.com'"],
    ]);
    for (const q of r.requests) expect(q.headers.Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("answers 0 and 0 without a count query when the Lead has no email or is gone", async () => {
    for (const lead of [rows([{ Email: null }]), rows([{ Email: "  " }]), rows([])]) {
      const r = await run({ "Read Lead Email": lead });
      expect(r.last).toEqual({ openLeads: 0, contacts: 0, error: null, retryable: false });
      expect(r.requests).toHaveLength(1);
    }
  });

  it("reports failures with codes only, never the email", async () => {
    const email = rows([{ Email: MERCHANT }]);
    const cases: [string, Parameters<typeof fakeSalesforce>[0], string, boolean][] = [
      ["read 503", { "Read Lead Email": sfError(503, "SERVER_UNAVAILABLE") }, "Lead email read failed: SERVER_UNAVAILABLE", true],
      ["read timeout", { "Read Lead Email": { networkError: "ETIMEDOUT" } }, "Lead email read failed: NO_RESPONSE", true],
      ["read garbled", { "Read Lead Email": { status: 200, body: "<html>" } }, "Lead email read failed: MALFORMED", true],
      ["leads 400", { "Read Lead Email": email, "Count Open Leads": sfError(400, "MALFORMED_QUERY"), "Count Contacts": count(0) }, "Open Lead count failed: MALFORMED_QUERY", false],
      ["contacts timeout", { "Read Lead Email": email, "Count Open Leads": count(0), "Count Contacts": { networkError: "socket hang up" } }, "Contact count failed: NO_RESPONSE", true],
      ["contacts garbled", { "Read Lead Email": email, "Count Open Leads": count(0), "Count Contacts": { status: 200, body: { done: true } } }, "Contact count failed: MALFORMED", true],
    ];
    for (const [name, routes, error, retryable] of cases) {
      const r = await run(routes);
      expect(r.last, name).toEqual({ openLeads: null, contacts: null, error, retryable });
      expect(JSON.stringify(r.last), name).not.toMatch(/example\.com|brien/i);
    }
  });

  it("refuses input without a Lead Id or a token, before any request", async () => {
    for (const input of [{ leadId: "001Hp00002abcdeIAA", token: TOKEN }, { leadId: LEAD }, { leadId: LEAD, token: "" }, {}]) {
      const r = await run({}, input);
      expect(r.last).toEqual({ openLeads: null, contacts: null, error: "invalid input", retryable: false });
      expect(r.requests).toEqual([]);
    }
  });
});
