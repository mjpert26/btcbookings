import { afterEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import * as nodeCrypto from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildLeadPayload } from "@/server/salesforce/settings";
import { leadLinkOutcome, type LeadLinkAnswer } from "@/server/salesforce/lead-link";
import { toSalesforceId18 } from "@/lib/salesforce-id";

/**
 * Static checks of n8n/sf-lead-create.json and offline runs of its Code nodes. The Code
 * nodes are executed with stand-ins for the n8n globals ($, $input, $env), so the decision
 * rules, the SOQL escaping and the response contract are tested without an n8n instance.
 */

type N8nNode = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: Record<string, unknown> & { jsCode?: string };
  credentials?: Record<string, { id: string; name: string }>;
  onError?: string;
  alwaysOutputData?: boolean;
};
type Connection = { node: string; type: string; index: number };
type Workflow = {
  name: string;
  nodes: N8nNode[];
  connections: Record<string, { main: Connection[][] }>;
  settings: Record<string, unknown>;
};

const wf = JSON.parse(readFileSync(fileURLToPath(new URL("../../n8n/sf-lead-create.json", import.meta.url)), "utf8")) as Workflow;
const byName = new Map(wf.nodes.map((n) => [n.name, n]));

function node(name: string): N8nNode {
  const n = byName.get(name);
  if (!n) throw new Error(`Missing node ${name}`);
  return n;
}

function jsCode(name: string): string {
  const c = node(name).parameters.jsCode;
  if (typeof c !== "string") throw new Error(`${name} has no jsCode`);
  return c;
}

function targets(name: string, output: number): string[] {
  return (wf.connections[name]?.main[output] ?? []).map((c) => c.node);
}

function ifExpression(name: string): string {
  const p = node(name).parameters as { conditions: { conditions: { leftValue: string }[] } };
  return p.conditions.conditions[0].leftValue;
}

/** Stand-in for n8n's $(): data of nodes that ran; unexecuted nodes throw, like n8n. */
function dollar(ran: Record<string, unknown>) {
  return (name: string) => {
    if (!(name in ran)) throw new Error(`Node '${name}' has not been executed`);
    return { first: () => ({ json: ran[name] }) };
  };
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

type Item = { json: Record<string, unknown> };

async function runCode(name: string, ran: Record<string, unknown>, input: unknown = {}): Promise<Record<string, unknown>> {
  const fn = new AsyncFunction("$", "$input", "$env", "require", jsCode(name));
  const out = (await fn.call({}, dollar(ran), { first: () => ({ json: input }) }, {}, () => {
    throw new Error("require is not available here");
  })) as Item[];
  expect(out).toHaveLength(1);
  return out[0].json;
}

/** Renders an n8n "={{ ... }}" parameter with the given node data. */
function render(template: string, ran: Record<string, unknown>): string {
  expect(template.startsWith("=")).toBe(true);
  return template.slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_m, expr: string) => String(new Function("$", `return (${expr});`)(dollar(ran))));
}

const SECRET = "n8n-test-secret";
const BOOKING = "11111111-1111-4111-8111-111111111111";
const LEAD = "00QHp00000AbCdEIAA";
const LEAD2 = "00QHp00000ZyXwVIAA";
const ISO = "001Hp00002abcdeIAA";

function payload(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    idempotencyKey: BOOKING,
    bookingId: BOOKING,
    mode: "match_or_create",
    isReschedule: false,
    lead: { FirstName: "Ana", LastName: "Ruiz", Email: "Ana@Example.com", Company: "Ruiz Bakery", Phone: "+13055550100", csbs__ISO__c: ISO },
    owner: { mode: "assigned_host", ownerEmail: "rep@bigthinkcapital.com" },
    autoAssign: false,
    meeting: {
      startUtc: "2026-10-05T14:00:00Z",
      endUtc: "2026-10-05T14:30:00Z",
      eventTypeName: "Consult",
      hostEmail: "rep@bigthinkcapital.com",
      hostName: "Rep One",
      isReschedule: false,
    },
    options: { createTask: false, createNote: false, setMeetingBookedFields: false },
    noteText: "Two trucks",
    sourceLabel: "Acme Partners BTC Scheduler",
    mobilePhone: "+13055550100",
    isoName: "Acme Partners",
    source: "btc-scheduler",
    ...over,
  };
}

async function verify(body: Record<string, unknown>, opts: { secret?: string; ts?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = "sha256=" + createHmac("sha256", opts.secret ?? SECRET).update(`${ts}.${raw}`).digest("hex");
  const fn = new AsyncFunction("$", "$input", "$env", "require", jsCode("Verify Signature"));
  const out = (await fn.call(
    { helpers: { getBinaryDataBuffer: async () => Buffer.from(raw, "utf8") } },
    dollar({}),
    { first: () => ({ json: { headers: { "x-btc-timestamp": ts, "x-btc-signature": sig, "idempotency-key": String(body.bookingId) } }, binary: { data: {} } }) },
    { BTC_SCHEDULER_N8N_SIGNING_SECRET: SECRET },
    (m: string) => {
      if (m !== "crypto") throw new Error(`unexpected require(${m})`);
      return nodeCrypto;
    },
  )) as Item[];
  return out[0].json as { ok: boolean; httpCode?: number; response?: { error: string }; inviteeEmail?: string | null; inviteeEmailEsc?: string | null; payload?: Record<string, unknown> };
}

describe("n8n/sf-lead-create.json: structure", () => {
  it("is an importable workflow with a consistent node graph", () => {
    expect(wf.name).toBe("BTC Scheduler - SF Lead Create");
    expect(wf.settings).toMatchObject({ executionOrder: "v1" });

    const names = wf.nodes.map((n) => n.name);
    expect(new Set(names).size).toBe(names.length);
    const ids = wf.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of wf.nodes) {
      expect(n.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(n.position).toHaveLength(2);
      expect(n.position.every((v) => Number.isFinite(v))).toBe(true);
    }
    const positions = wf.nodes.map((n) => n.position.join(","));
    expect(new Set(positions).size).toBe(positions.length);

    // The same node type versions as the rest of the file (and the poller workflow).
    const VERSIONS: Record<string, number> = {
      "n8n-nodes-base.webhook": 2,
      "n8n-nodes-base.code": 2,
      "n8n-nodes-base.if": 2.2,
      "n8n-nodes-base.redis": 1,
      "n8n-nodes-base.executeWorkflow": 1.2,
      "n8n-nodes-base.httpRequest": 4.3,
      "n8n-nodes-base.respondToWebhook": 1.1,
      "n8n-nodes-base.stickyNote": 1,
    };
    for (const n of wf.nodes) expect(VERSIONS[n.type], `${n.name} (${n.type})`).toBe(n.typeVersion);

    // Every connection source and target exists, and every node is reachable from the webhook.
    for (const [src, conn] of Object.entries(wf.connections)) {
      expect(byName.has(src), src).toBe(true);
      for (const output of conn.main) {
        for (const c of output) {
          expect(byName.has(c.node), `${src} -> ${c.node}`).toBe(true);
          expect(c).toMatchObject({ type: "main", index: 0 });
        }
      }
    }
    const seen = new Set<string>(["Lead Webhook"]);
    const queue = ["Lead Webhook"];
    while (queue.length) {
      for (const output of wf.connections[queue.shift()!]?.main ?? []) {
        for (const c of output) {
          if (seen.has(c.node)) continue;
          seen.add(c.node);
          queue.push(c.node);
        }
      }
    }
    const unreachable = wf.nodes.filter((n) => n.type !== "n8n-nodes-base.stickyNote" && !seen.has(n.name)).map((n) => n.name);
    expect(unreachable).toEqual([]);

    // IF nodes have both branches wired.
    for (const n of wf.nodes.filter((x) => x.type === "n8n-nodes-base.if")) {
      expect(wf.connections[n.name]?.main, n.name).toHaveLength(2);
      expect(targets(n.name, 0).length, `${n.name} true`).toBeGreaterThan(0);
      expect(targets(n.name, 1).length, `${n.name} false`).toBeGreaterThan(0);
    }
  });

  it("calls the token broker and the shared Meeting Booked writer", () => {
    expect((node("Get SF Token").parameters.workflowId as { value: string }).value).toBe("7wen5ULQg7DBlCvC");
    const writer = node("Write Meeting Booked");
    expect(writer.type).toBe("n8n-nodes-base.executeWorkflow");
    expect(writer.parameters).toMatchObject({
      workflowId: { __rl: true, value: "yVjvBOx5E3Zc36rX", mode: "id" },
      mode: "each",
      options: { waitForSubWorkflow: true },
    });
    // Passthrough: no input schema, so the item from Build Writer Input is sent as is.
    expect(writer.parameters.workflowInputs).toEqual({ mappingMode: "defineBelow", value: {} });
    expect(writer.onError).toBe("continueRegularOutput");
    expect(targets("Build Writer Input", 0)).toEqual(["Write Meeting Booked"]);
    expect(targets("Write Meeting Booked", 0)).toEqual(["Remember Update?"]);
    for (const r of ["Idempotency Lookup", "Remember Result", "Remember Update"]) {
      expect(node(r).credentials?.redis.id).toBe("4i3m00SkLAc8SzwE");
    }
  });

  it("routes 'create' mode through the original insert path", () => {
    // The optional partner duplicate check sits between the token and the match (section below).
    expect(targets("Get SF Token", 0)).toEqual(["Partner Check?"]);
    expect(targets("Partner Check?", 1)).toEqual(["Match Existing Lead?"]);
    expect(targets("Match Existing Lead?", 0)).toEqual(["Find Existing Lead"]);
    expect(targets("Match Existing Lead?", 1)).toEqual(["Owner By Email?"]);
    expect(ifExpression("Match Existing Lead?")).toContain("payload.mode !== 'create'");
    // Check Lead Contact sits between the lookup and the decision (contract 2; a passthrough otherwise).
    expect(targets("Find Existing Lead", 0)).toEqual(["Check Lead Contact"]);
    expect(targets("Check Lead Contact", 0)).toEqual(["Decide Action"]);
    expect(targets("Use Existing Lead?", 0)).toEqual(["Build Writer Input"]);
    expect(targets("Create New Lead?", 0)).toEqual(["Owner By Email?"]);
    // A skip goes through the optional Skipped Converted log; everything else reaches Final Result.
    expect(targets("Create New Lead?", 1)).toEqual(["Log Skipped Converted?"]);
    expect(targets("Log Skipped Converted?", 1)).toEqual(["Final Result"]);
    // The optional note and task run only in 'create' mode; the shared writer adds them otherwise.
    expect(ifExpression("Create Note?")).toContain("payload.mode === 'create'");
    expect(ifExpression("Create Task?")).toContain("payload.mode === 'create'");
    expect(ifExpression("Write Meeting Booked?")).toContain("payload.mode !== 'create'");
    expect(targets("Write Meeting Booked?", 1)).toEqual(["Final Result"]);
    // The insert itself is unchanged: never retried inside n8n, Sforce-Auto-Assign always sent.
    const create = node("Create Lead") as N8nNode & { retryOnFail?: boolean };
    expect(create.retryOnFail).toBeUndefined();
    expect(JSON.stringify(create.parameters)).toContain("Sforce-Auto-Assign");
  });

  it("compiles every Code node", () => {
    // The decision node has no await, so it compiles as a plain function body.
    expect(() => new Function("$", "$input", jsCode("Decide Action"))).not.toThrow();
    for (const n of wf.nodes.filter((x) => x.type === "n8n-nodes-base.code")) {
      expect(() => new AsyncFunction("$", "$input", "$env", "require", n.parameters.jsCode!), n.name).not.toThrow();
    }
  });
});

describe("n8n/sf-lead-create.json: Verify Signature and Find Existing Lead", () => {
  it("escapes the invitee's email for SOQL like the Calendly flow", async () => {
    const v = await verify(payload({ lead: { ...(payload().lead as object), Email: " O'Brien\\x@Example.com " } }));
    expect(v.ok).toBe(true);
    expect(v.inviteeEmail).toBe("o'brien\\x@example.com");
    // Backslash first, then the quote.
    expect(v.inviteeEmailEsc).toBe("o\\'brien\\\\x@example.com");

    const url = render(node("Find Existing Lead").parameters.url as string, {
      "Verify Signature": { sf_base: "https://bigthink.my.salesforce.com/services/data/v60.0", inviteeEmailEsc: v.inviteeEmailEsc },
    });
    const [base, query] = url.split("?q=");
    expect(base).toBe("https://bigthink.my.salesforce.com/services/data/v60.0/query");
    expect(decodeURIComponent(query)).toBe(
      "SELECT Id, Email, IsConverted, Status, OwnerId, csbs__ISO__c, CreatedDate FROM Lead WHERE Email = 'o\\'brien\\\\x@example.com' ORDER BY CreatedDate DESC, Id DESC LIMIT 5",
    );
  });

  it("validates the new fields and keeps old payloads in create mode", async () => {
    const legacy = payload();
    delete legacy.mode;
    delete legacy.isReschedule;
    const v = await verify(legacy);
    expect(v.ok).toBe(true);
    expect(v.payload).toMatchObject({ mode: "create", isReschedule: false });
    expect(v.inviteeEmailEsc).toBeNull();

    expect((await verify(payload({ mode: "upsert" }))).response?.error).toMatch(/mode/);
    expect((await verify(payload({ isReschedule: "yes" }))).response?.error).toMatch(/isReschedule/);
    expect((await verify(payload({ noteText: 5 }))).response?.error).toMatch(/noteText/);
    expect((await verify(payload({ lead: { LastName: "Ruiz", Company: "X" } }))).response?.error).toMatch(/lead\.Email/);
    const noHost = payload({ meeting: { ...(payload().meeting as object), hostEmail: null } });
    expect((await verify(noHost)).response?.error).toMatch(/meeting\.hostEmail/);
    // Create mode does not need the email or host for matching.
    expect((await verify(payload({ mode: "create", meeting: { ...(payload().meeting as object), hostEmail: null } }))).ok).toBe(true);

    const bad = await verify(payload(), { secret: "wrong" });
    expect(bad).toMatchObject({ ok: false, httpCode: 401 });
    const stale = await verify(payload(), { ts: Math.floor(Date.now() / 1000) - 600 });
    expect(stale).toMatchObject({ ok: false, httpCode: 401 });
  });
});

describe("n8n/sf-lead-create.json: Verify Signature contract 2 (leadId)", () => {
  type Verified = Awaited<ReturnType<typeof verify>> & { leadId?: string | null };
  const v2 = (over: Record<string, unknown> = {}) => payload({ contract: 2, leadId: LEAD, ...over });

  it("accepts a Lead Id with contract 2 and passes the validated Id on", async () => {
    const v = (await verify(v2())) as Verified;
    expect(v.ok).toBe(true);
    expect(v.leadId).toBe(LEAD);
    expect(v.payload).toMatchObject({ contract: 2, leadId: LEAD });
    // 15 characters are accepted as well.
    expect(((await verify(v2({ leadId: "00QHp00000AbCdE" }))) as Verified).leadId).toBe("00QHp00000AbCdE");
  });

  it("accepts leadId only with contract 2, and contract 2 only with a valid 00Q leadId", async () => {
    expect((await verify(payload({ leadId: LEAD }))).response?.error).toMatch(/leadId/);
    expect((await verify(payload({ contract: 1, leadId: LEAD }))).response?.error).toMatch(/leadId/);
    for (const leadId of [undefined, null, "", "001Hp00002abcdeIAA", "00QHp00000AbCd", "00QHp00000AbCdE' OR Id != '", 42]) {
      const r = await verify(v2({ leadId }));
      expect(r, String(leadId)).toMatchObject({ ok: false, httpCode: 422 });
      expect(r.response?.error, String(leadId)).toMatch(/leadId/);
    }
    for (const contract of [3, "2", 0, true]) {
      expect((await verify(v2({ contract }))).response?.error, String(contract)).toMatch(/contract/);
    }
  });

  it("needs the invitee's email and the host's email in every mode", async () => {
    const noEmail = { lead: { LastName: "Ruiz", Company: "X" } };
    const noHost = { meeting: { ...(payload().meeting as object), hostEmail: null } };
    for (const mode of ["create", "match_or_create", "update_only"]) {
      expect((await verify(v2({ mode, ...noEmail }))).response?.error, mode).toMatch(/lead\.Email/);
      expect((await verify(v2({ mode, ...noHost }))).response?.error, mode).toMatch(/meeting\.hostEmail/);
      const ok = (await verify(v2({ mode }))) as Verified;
      expect(ok.ok, mode).toBe(true);
      // The contact check compares the invitee's email, also in create mode.
      expect(ok.inviteeEmail, mode).toBe("ana@example.com");
    }
  });

  it("leaves contract 1 payloads as they were", async () => {
    for (const p of [payload(), payload({ contract: 1 }), payload({ contract: null, leadId: null })]) {
      const v = (await verify(p)) as Verified;
      expect(v.ok).toBe(true);
      expect(v.leadId).toBeNull();
    }
    const legacy = payload({ mode: "create" });
    expect(((await verify(legacy)) as Verified).inviteeEmail).toBeNull();
  });
});

describe("n8n/sf-lead-create.json: match by Lead Id (contract 2)", () => {
  type Verified = Awaited<ReturnType<typeof verify>> & { leadId?: string | null };
  const v2 = (over: Record<string, unknown> = {}) => payload({ contract: 2, leadId: LEAD, ...over });
  const found = (...records: unknown[]) => ({ statusCode: 200, body: { totalSize: records.length, done: true, records } });
  const byId = (over: Record<string, unknown> = {}) => ({
    Id: LEAD,
    Email: "ana@example.com",
    Phone: null,
    MobilePhone: null,
    IsConverted: false,
    Status: "Open",
    csbs__ISO__c: "001Hp00002zzzzzIAA",
    ...over,
  });

  it("matches existing Leads for a Lead Id in every mode, create included", () => {
    const expr = /^=\{\{([\s\S]+)\}\}$/.exec(ifExpression("Match Existing Lead?"))![1];
    const decide = (json: Record<string, unknown>) => evaluate(expr, { "Verify Signature": json }, {});
    expect(decide({ payload: { mode: "create" }, leadId: null })).toBe(false);
    expect(decide({ payload: { mode: "create" }, leadId: LEAD })).toBe(true);
    expect(decide({ payload: { mode: "match_or_create" }, leadId: null })).toBe(true);
    expect(decide({ payload: { mode: "update_only" }, leadId: LEAD })).toBe(true);
    expect(node("Check Lead Contact").type).toBe("n8n-nodes-base.code");
  });

  it("finds the Lead by Id with its email and phones", async () => {
    const v = (await verify(v2())) as Verified;
    const url = render(node("Find Existing Lead").parameters.url as string, { "Verify Signature": v });
    expect(decodeURIComponent(url.split("?q=")[1])).toBe(
      `SELECT Id, Email, Phone, MobilePhone, IsConverted, Status, OwnerId, csbs__ISO__c, CreatedDate FROM Lead WHERE Id = '${LEAD}' LIMIT 1`,
    );
  });

  describe("Check Lead Contact", () => {
    const check = async (lead: Record<string, unknown> | null, over: Record<string, unknown> = {}, leadId: string | null = LEAD) => {
      const p = v2(over);
      const lookup = lead ? found(lead) : found();
      return runCode("Check Lead Contact", { "Verify Signature": { payload: p, leadId, inviteeEmail: "ana@example.com" } }, lookup);
    };

    it("compares the Lead's email with the invitee's, trimmed and without regard to case", async () => {
      expect((await check(byId({ Email: "  ANA@Example.COM " }))).contactMatch).toBe(true);
      expect((await check(byId({ Email: "someone@example.com" }))).contactMatch).toBe(false);
      // An email that differs is a mismatch even when a phone number matches.
      expect((await check(byId({ Email: "someone@example.com", Phone: "+13055550100" }))).contactMatch).toBe(false);
    });

    it("compares the last 10 digits of Phone or MobilePhone only when the Lead has no email", async () => {
      expect((await check(byId({ Email: null, Phone: "(305) 555-0100" }))).contactMatch).toBe(true);
      expect((await check(byId({ Email: "", MobilePhone: "305.555.0100" }))).contactMatch).toBe(true);
      expect((await check(byId({ Email: null, Phone: "+1 305 555 0199", MobilePhone: "+1 786 555 0100" }))).contactMatch).toBe(false);
      expect((await check(byId({ Email: null, Phone: null, MobilePhone: null }))).contactMatch).toBe(false);
      // No invitee phone, a short number or a placeholder never matches.
      expect((await check(byId({ Email: null, Phone: "+13055550100" }), { mobilePhone: null })).contactMatch).toBe(false);
      expect((await check(byId({ Email: null, Phone: "555-0100" }), { mobilePhone: "555-0100" })).contactMatch).toBe(false);
      expect((await check(byId({ Email: null, Phone: "0000000000" }), { mobilePhone: "+1 000 000 0000" })).contactMatch).toBe(false);
    });

    it("passes other requests and empty lookups through", async () => {
      const lookup = found(byId());
      const none = await runCode("Check Lead Contact", { "Verify Signature": { payload: payload(), leadId: null, inviteeEmail: "ana@example.com" } }, lookup);
      expect(none).toEqual({ ...lookup, contactMatch: null });
      expect((await check(null)).contactMatch).toBeNull();
    });
  });

  describe("Decide Action", () => {
    const decide = (lookup: unknown, over: Record<string, unknown> = {}) =>
      runCode("Decide Action", { "Verify Signature": { payload: v2(over), leadId: LEAD } }, lookup);
    const checked = (contactMatch: boolean | null, ...records: unknown[]) => ({ ...found(...records), contactMatch });

    it("updates the Lead found by Id when it matches the invitee", async () => {
      for (const mode of ["create", "match_or_create", "update_only"]) {
        expect(await decide(checked(true, byId()), { mode }), mode).toMatchObject({
          action: "update",
          created: false,
          leadId: LEAD,
          existingIso: "001Hp00002zzzzzIAA",
          effective_mode: "update",
        });
      }
    });

    it("never creates a Lead: not found, mismatch and converted are skips", async () => {
      for (const mode of ["create", "match_or_create", "update_only"]) {
        expect(await decide(checked(null), { mode }), mode).toMatchObject({ action: "skip", reason: "lead_id_not_found", matchedConvertedId: null });
      }
      expect(await decide(checked(false, byId()))).toMatchObject({ action: "skip", reason: "lead_contact_mismatch", matchedConvertedId: null });
      // A converted Lead of someone else is a mismatch: nothing about it is logged.
      expect(await decide(checked(false, byId({ IsConverted: true })))).toMatchObject({ action: "skip", reason: "lead_contact_mismatch" });
      expect(await decide(checked(true, byId({ IsConverted: true })))).toMatchObject({ action: "skip", reason: "converted_lead", matchedConvertedId: LEAD });
      expect(await decide(checked(true, byId({ IsConverted: true })), { isReschedule: true })).toMatchObject({ action: "skip", reason: "converted_lead" });
    });

    it("classifies lookup failures as before", async () => {
      expect(await decide({ statusCode: 503, body: "unavailable", contactMatch: null })).toMatchObject({ action: "error", retryable: true });
    });
  });
});

describe("n8n/sf-lead-create.json: Decide Action", () => {
  const decide = (p: Record<string, unknown>, lookup: unknown) => runCode("Decide Action", { "Verify Signature": { payload: p } }, lookup);
  const found = (...records: unknown[]) => ({ statusCode: 200, body: { totalSize: records.length, done: true, records } });
  const open = (Id: string, iso: string | null = ISO) => ({ Id, Email: "ana@example.com", IsConverted: false, Status: "Open", csbs__ISO__c: iso });
  const converted = (Id: string) => ({ Id, Email: "ana@example.com", IsConverted: true, Status: "Converted", csbs__ISO__c: null });

  it("updates the newest open Lead and records the existing ISO", async () => {
    const d = await decide(payload(), found(converted(LEAD2), open(LEAD, "001Hp00002zzzzzIAA")));
    expect(d).toMatchObject({ action: "update", created: false, leadId: LEAD, existingIso: "001Hp00002zzzzzIAA", effective_mode: "create" });
    expect((await decide(payload({ mode: "update_only" }), found(open(LEAD)))).action).toBe("update");
  });

  it("skips a converted Lead instead of creating a duplicate", async () => {
    const d = await decide(payload(), found(converted(LEAD2)));
    expect(d).toMatchObject({ action: "skip", reason: "converted_lead", matchedConvertedId: LEAD2 });
    expect(d.message).toBe("Existing CONVERTED lead found - not creating a duplicate");
  });

  it("creates only in match_or_create mode and never on a reschedule", async () => {
    expect(await decide(payload(), found())).toMatchObject({ action: "create", created: true, effective_mode: "create" });
    expect(await decide(payload({ mode: "update_only" }), found())).toMatchObject({ action: "skip", reason: "no_open_lead", effective_mode: "update" });
    expect(await decide(payload({ isReschedule: true }), found())).toMatchObject({
      action: "skip",
      reason: "reschedule_no_open_lead",
      effective_mode: "update",
      is_reschedule: true,
    });
    expect(await decide(payload({ isReschedule: true }), found(open(LEAD)))).toMatchObject({ action: "update", leadId: LEAD, is_reschedule: true });
  });

  it("classifies lookup failures", async () => {
    expect(await decide(payload(), { statusCode: 503, body: "unavailable" })).toMatchObject({ action: "error", retryable: true });
    expect(await decide(payload(), { error: { message: "ETIMEDOUT" } })).toMatchObject({ action: "error", retryable: true });
    const malformed = await decide(payload(), { statusCode: 400, body: [{ errorCode: "MALFORMED_QUERY", message: "bad" }] });
    expect(malformed).toMatchObject({ action: "error", retryable: false });
    expect(malformed.error).toMatch(/MALFORMED_QUERY/);
    expect(await decide(payload(), { statusCode: 401, body: [{ errorCode: "INVALID_SESSION_ID" }] })).toMatchObject({ action: "error", retryable: true });
  });
});

describe("n8n/sf-lead-create.json: Build Writer Input", () => {
  const verified = (p: Record<string, unknown>) => ({ payload: p, inviteeEmail: "ana@example.com" });

  it("maps the BTC payload to the shared writer contract for a matched Lead", async () => {
    const decision = { action: "update", created: false, leadId: LEAD, existingIso: "001Hp00002zzzzzIAA", effective_mode: "update", is_reschedule: true };
    const input = await runCode("Build Writer Input", { "Verify Signature": verified(payload({ isReschedule: true })), "Decide Action": decision });
    expect(input).toEqual({
      lead_id: LEAD,
      rep_email: "rep@bigthinkcapital.com",
      rep_name: "Rep One",
      iso_id: ISO,
      iso_name: "Acme Partners",
      source_label: "Acme Partners BTC Scheduler",
      set_owner: true,
      start_time: "2026-10-05T14:00:00Z",
      end_time: "2026-10-05T14:30:00Z",
      event_type: "Consult",
      calendly_uri: `btc-scheduler:${BOOKING}`,
      invitee_name: "Ana Ruiz",
      invitee_email: "ana@example.com",
      invitee_phone: "+13055550100",
      invitee_company: "Ruiz Bakery",
      mobile_phone: "+13055550100",
      note_text: "Two trucks",
      write_calendar_event: false,
      unmapped: false,
      effective_mode: "update",
      existing_iso: "001Hp00002zzzzzIAA",
      is_reschedule: true,
      created: false,
    });
  });

  it("uses the inserted Lead and the owner mode for a created Lead", async () => {
    const p = payload({ owner: { mode: "fixed", ownerId: "005Hp00000AbCdEIAA" }, noteText: null, isoName: null, mobilePhone: null });
    const input = await runCode("Build Writer Input", {
      "Verify Signature": verified(p),
      "Decide Action": { action: "create", created: true, effective_mode: "create" },
      "Classify Lead Response": { status: "created", leadId: LEAD2 },
    });
    expect(input).toMatchObject({ lead_id: LEAD2, created: true, set_owner: false, existing_iso: "", note_text: "", iso_name: "", mobile_phone: "" });
  });
});

describe("n8n/sf-lead-create.json: Final Result and Replay", () => {
  const ok = { ok: true, skipped: false, problems: [], patch_ok: true, note_ok: true, task_ok: true, lead_id: LEAD, rep_resolved: true };
  const finalFor = (ran: Record<string, unknown>) => runCode("Final Result", { "Idempotency Lookup": {}, ...ran });
  const verified = (over: Record<string, unknown> = {}) => ({ payload: payload(over) });

  it("reports an updated Lead with the writer's problems", async () => {
    const r = await finalFor({
      "Verify Signature": verified(),
      "Decide Action": { action: "update", leadId: LEAD },
      "Write Meeting Booked": { ...ok, task_ok: false, problems: ["Lead_Log_Detail__c insert failed"] },
      "Remember Update": {},
    });
    expect(r).toEqual({
      httpCode: 200,
      response: {
        status: "updated",
        leadId: LEAD,
        matchedRecordId: null,
        error: null,
        retryable: false,
        problems: ["Lead_Log_Detail__c insert failed", "Task create failed"],
        partnerCheck: null,
        matchedBy: "email",
        contract: 1,
      },
    });
  });

  it("reports skips, lookup errors and writer failures", async () => {
    const skipped = await finalFor({ "Verify Signature": verified(), "Decide Action": { action: "skip", reason: "converted_lead", matchedConvertedId: LEAD2 } });
    expect(skipped).toMatchObject({ httpCode: 200, response: { status: "skipped", leadId: null, matchedConvertedId: LEAD2, reason: "converted_lead", problems: [] } });

    const lookup = await finalFor({ "Verify Signature": verified(), "Decide Action": { action: "error", error: "Lead lookup failed: HTTP_503", retryable: true } });
    expect(lookup).toMatchObject({ httpCode: 503, response: { status: "error", retryable: true } });

    const crashed = await finalFor({ "Verify Signature": verified(), "Decide Action": { action: "update", leadId: LEAD }, "Write Meeting Booked": { error: "Workflow does not exist" } });
    expect(crashed).toMatchObject({ httpCode: 503, response: { status: "error", retryable: true } });
    expect((crashed.response as { error: string }).error).toMatch(/Meeting Booked writer failed/);

    const writerSkipped = await finalFor({
      "Verify Signature": verified(),
      "Decide Action": { action: "update", leadId: LEAD },
      "Write Meeting Booked": { ok: false, skipped: true, reason: "missing rep_email" },
    });
    expect(writerSkipped).toMatchObject({ httpCode: 422, response: { status: "error", retryable: false } });
  });

  it("adds the writer's result to a Lead created in match_or_create mode", async () => {
    const r = await finalFor({
      "Verify Signature": verified(),
      "Decide Action": { action: "create" },
      "Classify Lead Response": { status: "created", leadId: LEAD, matchedRecordId: null, error: null, retryable: false, problems: [] },
      "Remember Result": {},
      "Write Meeting Booked": { ...ok, note_ok: false },
    });
    expect(r).toMatchObject({ httpCode: 200, response: { status: "created", leadId: LEAD, problems: ["Note create failed"] } });

    const dup = await finalFor({
      "Verify Signature": verified(),
      "Decide Action": { action: "create" },
      "Classify Lead Response": { status: "duplicate", leadId: null, matchedRecordId: "006Hp00000AbCdE", error: "Duplicate phone", retryable: false, problems: [] },
      "Remember Result": {},
    });
    expect(dup).toMatchObject({ httpCode: 200, response: { status: "duplicate", matchedRecordId: "006Hp00000AbCdE", problems: [] } });
  });

  it("keeps the 'create' mode result unchanged", async () => {
    const p = { mode: "create", options: { createTask: true, createNote: true, setMeetingBookedFields: false }, campaignId: "701Hp000001AbCdIAK" };
    const r = await finalFor({
      "Verify Signature": verified(p),
      "Classify Lead Response": { status: "created", leadId: LEAD, matchedRecordId: null, error: null, retryable: false, problems: ["Owner lookup failed; Lead created with the default owner"] },
      "Remember Result": {},
      "Add Campaign Member": { statusCode: 201, body: { id: "00vHp000001AbCd" } },
      "Create ContentNote": { statusCode: 400, body: [] },
      "Create Task": { statusCode: 201, body: { id: "00THp000001AbCd" } },
    });
    expect(r).toEqual({
      httpCode: 200,
      response: {
        status: "created",
        leadId: LEAD,
        matchedRecordId: null,
        error: null,
        retryable: false,
        problems: ["Owner lookup failed; Lead created with the default owner", "Note create failed"],
        partnerCheck: null,
        matchedBy: "created",
        contract: 1,
      },
    });
  });

  it("reads a Redis SET that passed its input through as saved, even when that input carries an error", async () => {
    // n8n's Redis SET outputs its input item; a failed item comes out as { error } instead.
    const dup = { status: "duplicate", leadId: LEAD2, matchedRecordId: LEAD2, error: "Duplicate rule matched", retryable: false, problems: [] };
    const p = { mode: "create", options: { createTask: false, createNote: false, setMeetingBookedFields: false } };
    const passed = await finalFor({ "Verify Signature": verified(p), "Classify Lead Response": dup, "Remember Result": { ...dup } });
    expect(passed.response).toMatchObject({ status: "duplicate", error: "Duplicate rule matched", problems: [] });
    const failed = await finalFor({ "Verify Signature": verified(p), "Classify Lead Response": dup, "Remember Result": { error: "ECONNREFUSED" } });
    expect((failed.response as { problems: string[] }).problems).toEqual(["Redis idempotency record not saved"]);
    const notRun = await finalFor({ "Verify Signature": verified(p), "Classify Lead Response": dup });
    expect((notRun.response as { problems: string[] }).problems).toEqual(["Redis idempotency record not saved"]);
  });

  it("replays stored results without calling Salesforce", async () => {
    const replay = (cached: unknown) =>
      runCode("Replay Stored Result", {
        "Idempotency Lookup": { cached: JSON.stringify(cached) },
        "Verify Signature": { payload: payload() },
        "Replay Partner Check": {},
      });
    expect(await replay({ status: "created", leadId: LEAD })).toMatchObject({ httpCode: 200, response: { status: "existing", leadId: LEAD } });
    expect(await replay({ status: "updated", leadId: LEAD })).toMatchObject({ httpCode: 200, response: { status: "updated", leadId: LEAD } });
    expect(await replay({ status: "duplicate", leadId: null, error: "Duplicate rule matched" })).toMatchObject({ response: { status: "duplicate" } });
  });
});

describe("n8n/sf-lead-create.json: matchedBy and contract", () => {
  const ok = { ok: true, skipped: false, problems: [], patch_ok: true, note_ok: true, task_ok: true, rep_resolved: true };
  const finalFor = (ran: Record<string, unknown>) => runCode("Final Result", { "Idempotency Lookup": {}, ...ran });
  const v1 = { payload: payload({ contract: 1 }), leadId: null };
  const v2 = { payload: payload({ contract: 2, leadId: LEAD }), leadId: LEAD };
  const pick = (r: Record<string, unknown>) => {
    const res = r.response as Record<string, unknown>;
    return { status: res.status, matchedBy: res.matchedBy, contract: res.contract };
  };

  it("says how the Lead was found and echoes the contract", async () => {
    const updated = { "Decide Action": { action: "update", leadId: LEAD }, "Write Meeting Booked": ok, "Remember Update": {} };
    expect(pick(await finalFor({ "Verify Signature": v1, ...updated }))).toEqual({ status: "updated", matchedBy: "email", contract: 1 });
    expect(pick(await finalFor({ "Verify Signature": v2, ...updated }))).toEqual({ status: "updated", matchedBy: "lead_id", contract: 2 });
    const created = { status: "created", leadId: LEAD, matchedRecordId: null, error: null, retryable: false, problems: [] };
    expect(pick(await finalFor({ "Verify Signature": v1, "Decide Action": { action: "create" }, "Classify Lead Response": created, "Remember Result": {}, "Write Meeting Booked": ok }))).toEqual({
      status: "created",
      matchedBy: "created",
      contract: 1,
    });
    for (const reason of ["lead_id_not_found", "lead_contact_mismatch", "converted_lead"]) {
      expect(pick(await finalFor({ "Verify Signature": v2, "Decide Action": { action: "skip", reason } }))).toEqual({ status: "skipped", matchedBy: null, contract: 2 });
    }
    expect(pick(await finalFor({ "Verify Signature": v2, "Decide Action": { action: "error", error: "x", retryable: true } }))).toEqual({ status: "error", matchedBy: null, contract: 2 });
    const dup = { status: "duplicate", leadId: LEAD2, matchedRecordId: LEAD2, error: "Duplicate rule matched", retryable: false, problems: [] };
    expect(pick(await finalFor({ "Verify Signature": v1, "Decide Action": { action: "create" }, "Classify Lead Response": dup, "Remember Result": dup }))).toEqual({
      status: "duplicate",
      matchedBy: null,
      contract: 1,
    });
    // A payload from an app version without a contract is contract 1.
    expect(pick(await finalFor({ "Verify Signature": { payload: payload() }, ...updated })).contract).toBe(1);
    // The transient partner check failure answers before anything else, with the contract.
    const pc = await finalFor({ "Verify Signature": v2, "Classify Partner Check": { kind: null, error: "Partner duplicate check failed: HTTP_503", retryable: true } });
    expect(pc).toMatchObject({ httpCode: 503, response: { status: "error", matchedBy: null, contract: 2 } });
  });

  it("stores both in the Redis records", () => {
    const stored = (nodeName: string, ran: Record<string, unknown>, json: unknown) =>
      JSON.parse(renderWith(node(nodeName).parameters.value as string, ran, json)) as Record<string, unknown>;
    const created = { status: "created", leadId: LEAD, matchedRecordId: null, error: null };
    expect(stored("Remember Result", { "Verify Signature": v1 }, created)).toEqual({ ...created, matchedBy: "created", contract: 1 });
    const dup = { status: "duplicate", leadId: null, matchedRecordId: LEAD2, error: "Duplicate rule matched" };
    expect(stored("Remember Result", { "Verify Signature": v1 }, dup)).toEqual({ ...dup, matchedBy: null, contract: 1 });
    const decided = { "Decide Action": { action: "update", leadId: LEAD } };
    expect(stored("Remember Update", { "Verify Signature": v2, ...decided }, ok)).toEqual({
      status: "updated",
      leadId: LEAD,
      matchedRecordId: null,
      error: null,
      matchedBy: "lead_id",
      contract: 2,
    });
    expect(stored("Remember Update", { "Verify Signature": v1, ...decided }, ok)).toMatchObject({ matchedBy: "email", contract: 1 });
  });

  it("returns them on a replay, and null for records stored before them", async () => {
    const replay = (cached: unknown) =>
      runCode("Replay Stored Result", { "Idempotency Lookup": { cached: JSON.stringify(cached) }, "Verify Signature": v2, "Replay Partner Check": {} });
    expect(await replay({ status: "updated", leadId: LEAD, matchedBy: "lead_id", contract: 2 })).toMatchObject({
      httpCode: 200,
      response: { status: "updated", leadId: LEAD, matchedBy: "lead_id", contract: 2 },
    });
    expect(await replay({ status: "created", leadId: LEAD, matchedBy: "created", contract: 1 })).toMatchObject({ response: { status: "existing", matchedBy: "created", contract: 1 } });
    expect(await replay({ status: "updated", leadId: LEAD })).toMatchObject({ response: { status: "updated", matchedBy: null, contract: null } });
    expect(await replay({ status: "updated", leadId: LEAD, matchedBy: "guess", contract: 7 })).toMatchObject({ response: { matchedBy: null, contract: null } });
  });

  it("describes contract 2 in the sticky note", () => {
    const note = String(node("Sticky Contract").parameters.content);
    for (const text of ["contract: 2", "leadId", "Check Lead Contact", "lead_contact_mismatch", "lead_id_not_found", "matchedBy"]) {
      expect(note).toContain(text);
    }
  });
});

// ---------------------------------------------------------------------------
// Partner extras (docs/partner-extras.md)
// ---------------------------------------------------------------------------

/** Like runCode, and also returns the names of the nodes the code asked for with $(). */
async function runTracked(name: string, ran: Record<string, unknown>, input: unknown = {}) {
  const asked: string[] = [];
  const $ = (n: string) => {
    asked.push(n);
    return dollar(ran)(n);
  };
  const fn = new AsyncFunction("$", "$input", "$env", "require", jsCode(name));
  const out = (await fn.call({}, $, { first: () => ({ json: input }) }, {}, () => {
    throw new Error("require is not available here");
  })) as Item[];
  expect(out).toHaveLength(1);
  return { json: out[0].json, asked };
}

const PARTNER_NODES = {
  "Replay Partner Check": "n8n-nodes-base.redis",
  "Partner Check?": "n8n-nodes-base.if",
  "Partner Check Lookup": "n8n-nodes-base.redis",
  "Partner Check Needed?": "n8n-nodes-base.if",
  "Find Partner Lead": "n8n-nodes-base.httpRequest",
  "Find Partner Opportunity": "n8n-nodes-base.httpRequest",
  "Classify Partner Check": "n8n-nodes-base.code",
  "Partner Check Retry?": "n8n-nodes-base.if",
  "Remember Partner Check": "n8n-nodes-base.redis",
  "Log Skipped Converted?": "n8n-nodes-base.if",
  "Lead Log Lookup": "n8n-nodes-base.redis",
  "Lead Log Needed?": "n8n-nodes-base.if",
  "Log Skipped Converted": "n8n-nodes-base.httpRequest",
  "Remember Lead Log": "n8n-nodes-base.redis",
} as const;

describe("n8n/sf-lead-create.json: partner extras structure", () => {
  it("adds the partner check and Skipped Converted nodes with the file's conventions", () => {
    for (const [name, type] of Object.entries(PARTNER_NODES)) {
      const n = node(name) as N8nNode & { retryOnFail?: boolean };
      expect(n.type, name).toBe(type);
      if (type === "n8n-nodes-base.redis" || type === "n8n-nodes-base.httpRequest") {
        expect(n.onError, name).toBe("continueRegularOutput");
        expect(n.alwaysOutputData, name).toBe(true);
      }
      if (type === "n8n-nodes-base.redis") {
        expect(n.credentials, name).toEqual({ redis: { id: "4i3m00SkLAc8SzwE", name: "api n8n redis" } });
      }
      if (type === "n8n-nodes-base.httpRequest") {
        expect(n.credentials, name).toBeUndefined();
        expect(n.parameters.options, name).toEqual({ response: { response: { fullResponse: true, neverError: true } }, timeout: 15000 });
        expect(JSON.stringify(n.parameters.headerParameters), name).toContain("=Bearer {{ $('Get SF Token').first().json.access_token }}");
      }
      if (type === "n8n-nodes-base.if") {
        const p = n.parameters as { conditions: { conditions: { operator: unknown }[]; options: { typeValidation: string } }; looseTypeValidation: boolean };
        expect(p.conditions.conditions, name).toHaveLength(1);
        expect(p.conditions.conditions[0].operator, name).toEqual({ type: "boolean", operation: "true", singleValue: true });
        expect(p.conditions.options.typeValidation, name).toBe("loose");
        expect(p.looseTypeValidation, name).toBe(true);
      }
    }
    // No node of the workflow carries a Salesforce credential: the token broker authenticates.
    for (const n of wf.nodes) expect(Object.keys(n.credentials ?? {}).filter((k) => k.toLowerCase().startsWith("salesforce")), n.name).toEqual([]);
  });

  it("wires the new nodes as the spec's connection table", () => {
    expect(targets("Already Processed?", 0)).toEqual(["Replay Partner Check"]);
    expect(targets("Replay Partner Check", 0)).toEqual(["Replay Stored Result"]);
    expect(targets("Get SF Token", 0)).toEqual(["Partner Check?"]);
    expect([targets("Partner Check?", 0), targets("Partner Check?", 1)]).toEqual([["Partner Check Lookup"], ["Match Existing Lead?"]]);
    expect(targets("Partner Check Lookup", 0)).toEqual(["Partner Check Needed?"]);
    expect([targets("Partner Check Needed?", 0), targets("Partner Check Needed?", 1)]).toEqual([["Find Partner Lead"], ["Match Existing Lead?"]]);
    expect(targets("Find Partner Lead", 0)).toEqual(["Find Partner Opportunity"]);
    expect(targets("Find Partner Opportunity", 0)).toEqual(["Classify Partner Check"]);
    expect(targets("Classify Partner Check", 0)).toEqual(["Partner Check Retry?"]);
    expect([targets("Partner Check Retry?", 0), targets("Partner Check Retry?", 1)]).toEqual([["Final Result"], ["Remember Partner Check"]]);
    expect(targets("Remember Partner Check", 0)).toEqual(["Match Existing Lead?"]);
    expect(targets("Create New Lead?", 1)).toEqual(["Log Skipped Converted?"]);
    expect([targets("Log Skipped Converted?", 0), targets("Log Skipped Converted?", 1)]).toEqual([["Lead Log Lookup"], ["Final Result"]]);
    expect(targets("Lead Log Lookup", 0)).toEqual(["Lead Log Needed?"]);
    expect([targets("Lead Log Needed?", 0), targets("Lead Log Needed?", 1)]).toEqual([["Log Skipped Converted"], ["Final Result"]]);
    expect(targets("Log Skipped Converted", 0)).toEqual(["Remember Lead Log"]);
    expect(targets("Remember Lead Log", 0)).toEqual(["Final Result"]);
  });

  it("reads and writes the two new Redis keys with a 30-day TTL", () => {
    for (const name of ["Replay Partner Check", "Partner Check Lookup"]) {
      expect(node(name).parameters).toMatchObject({ operation: "get", propertyName: "partnerCheckCached", key: "={{ $('Verify Signature').first().json.partnerCheckKey }}", keyType: "automatic" });
    }
    expect(node("Lead Log Lookup").parameters).toMatchObject({ operation: "get", propertyName: "leadLogCached", key: "={{ $('Verify Signature').first().json.leadLogKey }}" });
    expect(node("Remember Partner Check").parameters).toMatchObject({
      operation: "set",
      key: "={{ $('Verify Signature').first().json.partnerCheckKey }}",
      value: "={{ JSON.stringify($('Classify Partner Check').first().json) }}",
      keyType: "string",
      expire: true,
      ttl: 2592000,
    });
    expect(node("Remember Lead Log").parameters).toMatchObject({ operation: "set", key: "={{ $('Verify Signature').first().json.leadLogKey }}", expire: true, ttl: 2592000 });
    // The stored value records whether the insert succeeded; only ok: true stops a second row.
    const value = String(node("Remember Lead Log").parameters.value);
    const saved = (json: unknown) => {
      const expr = /^=\{\{([\s\S]+)\}\}$/.exec(value)![1];
      return JSON.parse(new Function("$json", `return (${expr});`)(json) as string) as unknown;
    };
    expect(saved({ statusCode: 201, body: { id: "a0X000000000001", success: true } })).toEqual({ ok: true, id: "a0X000000000001" });
    expect(saved({ statusCode: 400, body: [{ errorCode: "REQUIRED_FIELD_MISSING" }] })).toEqual({ ok: false, id: null });
    expect(saved({ error: { message: "ETIMEDOUT" } })).toEqual({ ok: false, id: null });
  });

  it("retries the read-only lookups but never the Lead Log insert", () => {
    for (const name of ["Find Partner Lead", "Find Partner Opportunity"]) {
      expect(node(name)).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
    }
    const log = node("Log Skipped Converted") as N8nNode & { retryOnFail?: boolean };
    expect(log.retryOnFail).toBeUndefined();
    expect(log.parameters).toMatchObject({ method: "POST", sendBody: true, specifyBody: "json" });
    expect(String(log.parameters.url).endsWith("/sobjects/Lead_Log_Detail__c")).toBe(true);
    expect((log.parameters.headerParameters as { parameters: { name: string; value: string }[] }).parameters).toContainEqual({ name: "Sforce-Auto-Assign", value: "FALSE" });
  });

  it("describes the extras in the sticky note", () => {
    const note = String(node("Sticky Contract").parameters.content);
    for (const text of ["options.partnerDuplicateCheck", "options.logSkippedConverted", "partnerCheck", "btc-scheduler:partner-check:<bookingId>", "btc-scheduler:lead-log:<bookingId>", "Skipped Converted"]) {
      expect(note).toContain(text);
    }
  });
});

describe("n8n/sf-lead-create.json: Verify Signature partner fields", () => {
  type Verified = { ok: boolean; httpCode?: number; response?: { error: string } } & Record<string, unknown>;
  const withOptions = (over: Record<string, unknown>, rest: Record<string, unknown> = {}) =>
    payload({ options: { createTask: false, createNote: false, setMeetingBookedFields: false, ...over }, ...rest });

  it("validates the option types and requires the invitee's email for the check, in every mode", async () => {
    expect((await verify(withOptions({ partnerDuplicateCheck: "yes" }))).response?.error).toMatch(/options\.partnerDuplicateCheck/);
    expect(await verify(withOptions({ logSkippedConverted: "yes" }))).toMatchObject({ ok: false, httpCode: 422 });
    expect((await verify(withOptions({ logSkippedConverted: 1 }))).response?.error).toMatch(/options\.logSkippedConverted/);
    const noEmail = { lead: { LastName: "Ruiz", Company: "X" } };
    expect((await verify(withOptions({ partnerDuplicateCheck: true }, { ...noEmail, mode: "create" }))).response?.error).toMatch(/lead\.Email/);
    expect(await verify(withOptions({ partnerDuplicateCheck: true }, { ...noEmail, mode: "create" }))).toMatchObject({ httpCode: 422 });
    // Absent or null options are false.
    expect((await verify(withOptions({ partnerDuplicateCheck: null }, { ...noEmail, mode: "create" }))).ok).toBe(true);
    expect((await verify(payload({ options: {} }))).ok).toBe(true);
  });

  it("builds escaped partner queries, with the phone only when it is a real number", async () => {
    const v = (await verify(withOptions({ partnerDuplicateCheck: true }, { lead: { ...(payload().lead as object), Email: " O'Brien\\x@Example.com " }, mobilePhone: "+1 305-555-0100" }))) as Verified;
    expect(v.ok).toBe(true);
    expect(v.partnerEmail).toBe("o'brien\\x@example.com");
    expect(v.partnerCheckKey).toBe(`btc-scheduler:partner-check:${BOOKING}`);
    expect(v.leadLogKey).toBe(`btc-scheduler:lead-log:${BOOKING}`);
    expect(v.partnerLeadSoql).toBe(
      "SELECT Id, Email, Phone, Last_Note__c, CreatedDate FROM Lead WHERE IsConverted = false AND (Email = 'o\\'brien\\\\x@example.com' OR Phone = '+1 305-555-0100') ORDER BY CreatedDate DESC, Id DESC LIMIT 200",
    );
    expect(v.partnerOppSoql).toBe(
      "SELECT OpportunityId, Opportunity.Last_Note_Days__c, Opportunity.CreatedDate FROM OpportunityContactRole WHERE Contact.Email = 'o\\'brien\\\\x@example.com' OR Contact.Phone = '+1 305-555-0100' ORDER BY Opportunity.CreatedDate DESC LIMIT 1",
    );
    const url = render(node("Find Partner Lead").parameters.url as string, { "Verify Signature": v });
    expect(url.startsWith("https://bigthink.my.salesforce.com/services/data/v60.0/query?q=")).toBe(true);
    expect(decodeURIComponent(url.split("?q=")[1])).toBe(v.partnerLeadSoql);
    expect(decodeURIComponent(render(node("Find Partner Opportunity").parameters.url as string, { "Verify Signature": v }).split("?q=")[1])).toBe(v.partnerOppSoql);

    for (const phone of ["", null, "555-0100", "+10000000000", "5555555555"]) {
      const w = (await verify(withOptions({ partnerDuplicateCheck: true }, { mobilePhone: phone }))) as Verified;
      expect(w.ok, String(phone)).toBe(true);
      expect(w.partnerLeadSoql, String(phone)).toBe(
        "SELECT Id, Email, Phone, Last_Note__c, CreatedDate FROM Lead WHERE IsConverted = false AND (Email = 'ana@example.com') ORDER BY CreatedDate DESC, Id DESC LIMIT 200",
      );
      expect(w.partnerOppSoql, String(phone)).not.toContain("Phone");
    }
  });

  it("orders the partner Lead query like Find Existing Lead, so both pick the same Lead", async () => {
    const v = (await verify(withOptions({ partnerDuplicateCheck: true }))) as Verified & { inviteeEmailEsc: string };
    const existing = decodeURIComponent(render(node("Find Existing Lead").parameters.url as string, { "Verify Signature": v }).split("?q=")[1]);
    const order = (soql: string) => /ORDER BY (.+) LIMIT \d+$/.exec(soql)?.[1];
    // CreatedDate has one-second precision; the Id breaks ties in the same direction in both queries.
    expect(order(existing)).toBe("CreatedDate DESC, Id DESC");
    expect(order(v.partnerLeadSoql as string)).toBe(order(existing));
    // Phone-only matches must not crowd the email match out of the result.
    expect(Number(/LIMIT (\d+)$/.exec(v.partnerLeadSoql as string)?.[1])).toBeGreaterThanOrEqual(200);
  });

  it("sends no partner queries when the option is off", async () => {
    for (const p of [payload(), withOptions({ partnerDuplicateCheck: false })]) {
      const v = (await verify(p)) as Verified;
      expect(v).toMatchObject({ ok: true, partnerEmail: null, partnerLeadSoql: null, partnerOppSoql: null });
    }
  });
});

describe("n8n/sf-lead-create.json: Classify Partner Check", () => {
  const records = (...r: unknown[]) => ({ statusCode: 200, body: { totalSize: r.length, done: true, records: r } });
  const leadRow = (Id: string, Email: string, note: unknown) => ({ Id, Email, Phone: "+13055550100", Last_Note__c: note, CreatedDate: "2026-11-01T00:00:00.000+0000" });
  const oppRow = (days: unknown) => ({ OpportunityId: "006Hp00000AbCdEIAA", Opportunity: { Last_Note_Days__c: days, CreatedDate: "2026-10-01T00:00:00.000+0000" } });
  const classify = (lead: unknown, opp: unknown = records()) =>
    runCode("Classify Partner Check", { "Verify Signature": { partnerEmail: "ana@example.com" }, "Find Partner Lead": lead, "Find Partner Opportunity": opp });

  it("prefers an email match over a newer phone-only match", async () => {
    const r = await classify(records(leadRow(LEAD2, "other@example.com", 1), leadRow(LEAD, "Ana@Example.com", 10)));
    expect(r).toEqual({ kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 10, matchedBy: "email", error: null, retryable: false });
    expect(await classify(records(leadRow(LEAD2, "other@example.com", 2)))).toMatchObject({ kind: "lead_recent", recordId: LEAD2, matchedBy: "phone" });
  });

  it("finds the email match behind many newer phone-only matches", async () => {
    const phoneOnly = Array.from({ length: 150 }, (_, i) => leadRow(`00QHp00000Ph${String(i).padStart(3, "0")}IAA`, `other${i}@example.com`, 1));
    const r = await classify(records(...phoneOnly, leadRow(LEAD, "ana@example.com", 10)));
    expect(r).toMatchObject({ kind: "lead_stale", recordId: LEAD, matchedBy: "email" });
  });

  it("uses the 3-day Lead and 7-day Opportunity windows, inclusive", async () => {
    expect((await classify(records(leadRow(LEAD, "ana@example.com", 3)))).kind).toBe("lead_recent");
    expect((await classify(records(leadRow(LEAD, "ana@example.com", 3.5)))).kind).toBe("lead_stale");
    expect(await classify(records(leadRow(LEAD, "ana@example.com", null)))).toMatchObject({ kind: "lead_stale", noteDays: null });
    expect(await classify(records(), records(oppRow(7)))).toEqual({
      kind: "opp_recent",
      recordType: "opportunity",
      recordId: "006Hp00000AbCdEIAA",
      noteDays: 7,
      matchedBy: null,
      error: null,
      retryable: false,
    });
    expect((await classify(records(), records(oppRow(8)))).kind).toBe("opp_stale");
    expect((await classify(records(), records())).kind).toBe("none");
  });

  it("classifies lookup failures", async () => {
    expect(await classify({ statusCode: 503, body: "unavailable" })).toMatchObject({ kind: null, retryable: true, error: "Partner duplicate check failed: HTTP_503" });
    expect(await classify({ error: { message: "ETIMEDOUT" } })).toMatchObject({ kind: null, retryable: true, error: "Partner duplicate check failed: NO_RESPONSE" });
    expect(await classify({ statusCode: 400, body: [{ errorCode: "MALFORMED_QUERY", message: "bad" }] })).toMatchObject({
      kind: "unavailable",
      retryable: false,
      error: "Partner duplicate check failed: MALFORMED_QUERY",
    });
    // A Lead match ignores the Opportunity query.
    expect(await classify(records(leadRow(LEAD, "ana@example.com", 1)), { statusCode: 503, body: "x" })).toMatchObject({ kind: "lead_recent", retryable: false });
    expect(await classify(records(), { statusCode: 429, body: [{ errorCode: "REQUEST_LIMIT_EXCEEDED" }] })).toMatchObject({ retryable: true });
  });
});

describe("n8n/sf-lead-create.json: partner check on the Lead found by Id (contract 2)", () => {
  type Verified = Awaited<ReturnType<typeof verify>> & Record<string, unknown>;
  const v2 = (over: Record<string, unknown> = {}) =>
    payload({ contract: 2, leadId: LEAD, options: { createTask: false, createNote: false, setMeetingBookedFields: false, partnerDuplicateCheck: true }, ...over });
  const records = (...r: unknown[]) => ({ statusCode: 200, body: { totalSize: r.length, done: true, records: r } });
  const byId = (over: Record<string, unknown> = {}) => ({ Id: LEAD, Email: "ana@example.com", Phone: null, MobilePhone: null, Last_Note__c: 1, CreatedDate: "2026-11-01T00:00:00.000+0000", ...over });

  it("queries the open Lead with the requested Id, and Opportunities by the invitee's email as before", async () => {
    const v = (await verify(v2())) as Verified;
    expect(v.partnerLeadSoql).toBe(`SELECT Id, Email, Phone, MobilePhone, Last_Note__c, CreatedDate FROM Lead WHERE IsConverted = false AND Id = '${LEAD}' LIMIT 1`);
    expect(v.partnerOppSoql).toBe(
      "SELECT OpportunityId, Opportunity.Last_Note_Days__c, Opportunity.CreatedDate FROM OpportunityContactRole WHERE Contact.Email = 'ana@example.com' OR Contact.Phone = '+13055550100' ORDER BY Opportunity.CreatedDate DESC LIMIT 1",
    );
  });

  it("classifies that Lead and says how it matches the invitee", async () => {
    const classify = async (lead: unknown, opp: unknown = records()) => {
      const v = (await verify(v2())) as Verified;
      return runCode("Classify Partner Check", { "Verify Signature": v, "Find Partner Lead": lead, "Find Partner Opportunity": opp });
    };
    expect(await classify(records(byId()))).toEqual({ kind: "lead_recent", recordType: "lead", recordId: LEAD, noteDays: 1, matchedBy: "email", error: null, retryable: false });
    expect(await classify(records(byId({ Email: null, MobilePhone: "(305) 555-0100", Last_Note__c: 9 })))).toMatchObject({ kind: "lead_stale", matchedBy: "phone" });
    // Someone else's Lead: still classified (the app sends no partner email for the mismatch skip).
    expect(await classify(records(byId({ Email: "other@example.com", Phone: "+13055550100" })))).toMatchObject({ kind: "lead_recent", recordId: LEAD, matchedBy: null });
    // No open Lead with the Id: the Opportunity by email decides.
    expect(await classify(records(), records({ OpportunityId: "006Hp00000AbCdEIAA", Opportunity: { Last_Note_Days__c: 2 } }))).toMatchObject({ kind: "opp_recent" });
  });
});

describe("n8n/sf-lead-create.json: partner IF expressions", () => {
  const needed = (name: string, ran: Record<string, unknown>) => render(ifExpression(name), ran);

  it("runs the partner check unless a classified result is stored", () => {
    const at = (v: unknown) => needed("Partner Check Needed?", { "Partner Check Lookup": { partnerCheckCached: v } });
    expect(at(JSON.stringify({ kind: "lead_stale", recordId: LEAD }))).toBe("false");
    expect(at(undefined)).toBe("true");
    expect(at(null)).toBe("true");
    expect(at("")).toBe("true");
    expect(at("{not json")).toBe("true");
    expect(at(JSON.stringify({ kind: null, retryable: true }))).toBe("true");
    expect(needed("Partner Check?", { "Verify Signature": { payload: payload({ options: { partnerDuplicateCheck: true } }) } })).toBe("true");
    expect(needed("Partner Check?", { "Verify Signature": { payload: payload({ options: {} }) } })).toBe("false");
    expect(needed("Partner Check Retry?", { "Classify Partner Check": { retryable: true } })).toBe("true");
    expect(needed("Partner Check Retry?", { "Classify Partner Check": { kind: "none", retryable: false } })).toBe("false");
  });

  it("writes the Lead Log row unless a successful one is stored", () => {
    const at = (v: unknown) => needed("Lead Log Needed?", { "Lead Log Lookup": { leadLogCached: v } });
    expect(at(JSON.stringify({ ok: true, id: "a0X000000000001" }))).toBe("false");
    expect(at(JSON.stringify({ ok: false, id: null }))).toBe("true");
    expect(at(undefined)).toBe("true");
    expect(at("garbage{")).toBe("true");
    const log = (d: Record<string, unknown>, opt: unknown) =>
      needed("Log Skipped Converted?", { "Decide Action": d, "Verify Signature": { payload: payload({ options: { logSkippedConverted: opt } }) } });
    expect(log({ action: "skip", reason: "converted_lead" }, true)).toBe("true");
    expect(log({ action: "skip", reason: "converted_lead" }, false)).toBe("false");
    expect(log({ action: "skip", reason: "no_open_lead" }, true)).toBe("false");
    expect(log({ action: "error", error: "Lead lookup failed" }, true)).toBe("false");
    // Contract 2 (A11): a converted Lead found by Id ends skipped with nothing written, log row included.
    const byId = needed("Log Skipped Converted?", {
      "Decide Action": { action: "skip", reason: "converted_lead" },
      "Verify Signature": { payload: payload({ contract: 2, leadId: LEAD, options: { logSkippedConverted: true } }), leadId: LEAD },
    });
    expect(byId).toBe("false");
  });
});

describe("n8n/sf-lead-create.json: Log Skipped Converted body", () => {
  afterEach(() => vi.useRealTimers());
  const body = (p: Record<string, unknown>, d: Record<string, unknown> = { action: "skip", reason: "converted_lead", matchedConvertedId: LEAD2 }) =>
    JSON.parse(render(node("Log Skipped Converted").parameters.jsonBody as string, { "Verify Signature": { payload: p, inviteeEmail: "ana@example.com" }, "Decide Action": d })) as Record<
      string,
      unknown
    >;

  it("mirrors the Renaissance Growth row with the page ISO and the New York business date", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-03T03:30:00Z") });
    expect(body(payload())).toEqual({
      Lead_Id_Text__c: LEAD2,
      Sending_ISO__c: ISO,
      Full_Name__c: "Ana Ruiz",
      Email__c: "ana@example.com",
      Phone__c: "+13055550100",
      Company__c: "Ruiz Bakery",
      Date_Received__c: "2026-12-02",
      Received_At__c: "2026-12-03T03:30:00.000Z",
      Outcome__c: "Skipped Converted",
      Is_Reschedule__c: false,
    });
    expect(body(payload({ isReschedule: true })).Is_Reschedule__c).toBe(true);
  });

  it("truncates long values, drops empty ones and never sets Lead__c, Prior_ISO__c or OwnerId", () => {
    const long = body(payload({ lead: { FirstName: "A".repeat(100), LastName: "B".repeat(100), Email: "ana@example.com", Phone: "9".repeat(50), Company: "C".repeat(300) } }), {
      action: "skip",
      reason: "converted_lead",
      matchedConvertedId: null,
    });
    expect((long.Full_Name__c as string).length).toBe(121);
    expect((long.Phone__c as string).length).toBe(40);
    expect((long.Company__c as string).length).toBe(255);
    // No ISO and no converted Lead id: the fields are left out, not sent empty.
    expect(long).not.toHaveProperty("Sending_ISO__c");
    expect(long).not.toHaveProperty("Lead_Id_Text__c");
    expect(long.Is_Reschedule__c).toBe(false);
    const bare = body(payload({ lead: { LastName: "Ruiz", Email: "ana@example.com", Company: "  " } }));
    expect(bare).toMatchObject({ Full_Name__c: "Ruiz", Company__c: "Unknown" });
    expect(bare).not.toHaveProperty("Phone__c");
    for (const b of [long, bare]) for (const k of ["Lead__c", "Prior_ISO__c", "OwnerId"]) expect(b).not.toHaveProperty(k);
  });
});

describe("n8n/sf-lead-create.json: Final Result with partner extras", () => {
  const verified = (options: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
    payload: payload({ options: { createTask: false, createNote: false, setMeetingBookedFields: false, ...options }, ...over }),
  });
  const stale = { kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 21, matchedBy: "email", error: null, retryable: false };
  const ok = { ok: true, skipped: false, problems: [], patch_ok: true, note_ok: true, task_ok: true, lead_id: LEAD, rep_resolved: true };
  const skip = { action: "skip", reason: "converted_lead", matchedConvertedId: LEAD2 };

  it("answers a retryable partner check failure with 503 before anything else", async () => {
    const r = await runTracked("Final Result", {
      "Idempotency Lookup": {},
      "Verify Signature": verified({ partnerDuplicateCheck: true }),
      "Classify Partner Check": { kind: null, error: "Partner duplicate check failed: HTTP_503", retryable: true },
    });
    expect(r.json).toEqual({
      httpCode: 503,
      response: {
        status: "error",
        leadId: null,
        matchedRecordId: null,
        error: "Partner duplicate check failed: HTTP_503",
        retryable: true,
        problems: [],
        partnerCheck: null,
        matchedBy: null,
        contract: 1,
      },
    });
    expect(r.asked).not.toContain("Decide Action");
    expect(r.asked).not.toContain("Classify Lead Response");
  });

  it("returns partnerCheck from this run, else from Redis, else null when the option is off", async () => {
    const updated = { "Idempotency Lookup": {}, "Decide Action": { action: "update", leadId: LEAD }, "Write Meeting Booked": ok, "Remember Update": {} };
    const fromRun = await finalWith({ ...updated, "Verify Signature": verified({ partnerDuplicateCheck: true }), "Classify Partner Check": stale, "Remember Partner Check": {} });
    expect(fromRun.response).toMatchObject({ status: "updated", problems: [], partnerCheck: { kind: "lead_stale", recordType: "lead", recordId: LEAD, noteDays: 21, matchedBy: "email" } });
    expect(Object.keys(fromRun.response.partnerCheck as object).sort()).toEqual(["kind", "matchedBy", "noteDays", "recordId", "recordType"]);

    const cached = await finalWith({ ...updated, "Verify Signature": verified({ partnerDuplicateCheck: true }), "Partner Check Lookup": { partnerCheckCached: JSON.stringify({ ...stale, kind: "opp_recent", recordType: "opportunity", recordId: "006Hp00000AbCdEIAA", noteDays: 2, matchedBy: null }) } });
    expect(cached.response.partnerCheck).toEqual({ kind: "opp_recent", recordType: "opportunity", recordId: "006Hp00000AbCdEIAA", noteDays: 2, matchedBy: null });

    const off = await finalWith({ ...updated, "Verify Signature": verified({ partnerDuplicateCheck: false }), "Classify Partner Check": stale });
    expect(off.response.partnerCheck).toBeNull();

    const unavailable = await finalWith({
      ...updated,
      "Verify Signature": verified({ partnerDuplicateCheck: true }),
      "Classify Partner Check": { ...stale, kind: "unavailable", recordType: null, recordId: null, noteDays: null, matchedBy: null, error: "Partner duplicate check failed: MALFORMED_QUERY" },
      "Remember Partner Check": {},
    });
    expect(unavailable).toMatchObject({ httpCode: 200, response: { status: "updated", partnerCheck: { kind: "unavailable" } } });
    expect(unavailable.response.problems).toEqual(["Partner duplicate check unavailable: Partner duplicate check failed: MALFORMED_QUERY"]);
  });

  it("reports a partner check this run could not store in Redis", async () => {
    const updated = { "Idempotency Lookup": {}, "Decide Action": { action: "update", leadId: LEAD }, "Write Meeting Booked": ok, "Remember Update": {} };
    const on = verified({ partnerDuplicateCheck: true });
    const failed = await finalWith({ ...updated, "Verify Signature": on, "Classify Partner Check": stale, "Remember Partner Check": { error: "ECONNREFUSED" } });
    expect(failed.response).toMatchObject({ status: "updated", partnerCheck: { kind: "lead_stale" } });
    expect(failed.response.problems).toEqual(["Redis partner check record not saved"]);
    // A node that did not run at all is reported the same way.
    expect((await finalWith({ ...updated, "Verify Signature": on, "Classify Partner Check": stale })).response.problems).toEqual(["Redis partner check record not saved"]);
    expect((await finalWith({ ...updated, "Verify Signature": on, "Classify Partner Check": stale, "Remember Partner Check": {} })).response.problems).toEqual([]);
    // Answered from Redis (Partner Check Needed? false): nothing was stored in this run.
    const cached = await runTracked("Final Result", {
      ...updated,
      "Verify Signature": on,
      "Partner Check Lookup": { partnerCheckCached: JSON.stringify(stale) },
    });
    expect((cached.json.response as { problems: string[] }).problems).toEqual([]);
    expect(cached.asked).not.toContain("Remember Partner Check");
    // Also reported for a skip and a created Lead.
    const skipped = await finalWith({ "Idempotency Lookup": {}, "Verify Signature": on, "Decide Action": skip, "Classify Partner Check": { ...stale, kind: "none", recordType: null, recordId: null, noteDays: null, matchedBy: null }, "Remember Partner Check": { error: "x" } });
    expect(skipped.response.problems).toEqual(["Redis partner check record not saved"]);
    const created = await finalWith({
      "Idempotency Lookup": {},
      "Verify Signature": verified({ partnerDuplicateCheck: true }, { mode: "create" }),
      "Classify Lead Response": { status: "created", leadId: LEAD, problems: [] },
      "Remember Result": {},
      "Classify Partner Check": { ...stale, kind: "none" },
      "Remember Partner Check": { error: "x" },
    });
    expect(created.response).toMatchObject({ status: "created", problems: ["Redis partner check record not saved"] });

    // Remember Partner Check passes its input through: an unavailable check carries an error
    // of its own, which is not a failed write.
    const unavailable = { ...stale, kind: "unavailable", recordType: null, recordId: null, noteDays: null, matchedBy: null, error: "Partner duplicate check failed: MALFORMED_QUERY" };
    const stored = await finalWith({ ...updated, "Verify Signature": on, "Classify Partner Check": unavailable, "Remember Partner Check": { ...unavailable } });
    expect(stored.response.problems).toEqual(["Partner duplicate check unavailable: Partner duplicate check failed: MALFORMED_QUERY"]);
    const lost = await finalWith({ ...updated, "Verify Signature": on, "Classify Partner Check": unavailable, "Remember Partner Check": { error: "ECONNREFUSED" } });
    expect(lost.response.problems).toEqual(["Partner duplicate check unavailable: Partner duplicate check failed: MALFORMED_QUERY", "Redis partner check record not saved"]);
  });

  it("reports the Skipped Converted insert in problems[] without changing the skip", async () => {
    const base = { "Idempotency Lookup": {}, "Verify Signature": verified({ logSkippedConverted: true }), "Decide Action": skip };
    const written = await finalWith({ ...base, "Log Skipped Converted": { statusCode: 201, body: { id: "a0X000000000001", success: true } }, "Remember Lead Log": {} });
    expect(written).toMatchObject({ httpCode: 200, response: { status: "skipped", reason: "converted_lead", matchedConvertedId: LEAD2, problems: [], partnerCheck: null } });

    const failed = await finalWith({ ...base, "Log Skipped Converted": { statusCode: 400, body: [{ errorCode: "REQUIRED_FIELD_MISSING" }] } });
    expect(failed).toMatchObject({ httpCode: 200, response: { status: "skipped", problems: ["Lead Log (Skipped Converted) insert failed"] } });

    const notSaved = await finalWith({ ...base, "Log Skipped Converted": { statusCode: 201, body: { id: "a0X000000000001" } }, "Remember Lead Log": { error: "ECONNREFUSED" } });
    expect(notSaved.response.problems).toEqual(["Redis lead log record not saved"]);

    // Already written on an earlier run: Lead Log Needed? was false and no log node ran.
    expect((await finalWith(base)).response.problems).toEqual([]);

    const off = await runTracked("Final Result", { "Idempotency Lookup": {}, "Verify Signature": verified({ logSkippedConverted: false }), "Decide Action": skip });
    expect((off.json.response as { problems: string[] }).problems).toEqual([]);
    expect(off.asked).not.toContain("Log Skipped Converted");
    expect(off.asked).not.toContain("Remember Lead Log");

    // Contract 2 (A11): no log row is written for a converted Lead found by Id, so none is reported.
    const v = verified({ logSkippedConverted: true }) as { payload: Record<string, unknown> };
    const byId = await runTracked("Final Result", {
      "Idempotency Lookup": {},
      "Verify Signature": { ...v, leadId: LEAD2, payload: { ...v.payload, contract: 2, leadId: LEAD2 } },
      "Decide Action": skip,
    });
    expect(byId.json.response).toMatchObject({ status: "skipped", reason: "converted_lead", problems: [], contract: 2 });
    expect(byId.asked).not.toContain("Log Skipped Converted");
  });

  async function finalWith(ran: Record<string, unknown>) {
    return (await runCode("Final Result", ran)) as { httpCode: number; response: Record<string, unknown> & { problems: string[] } };
  }
});

describe("n8n/sf-lead-create.json: Build Writer Input with the partner check", () => {
  const verified = (options: Record<string, unknown>) => ({ payload: payload({ options }), inviteeEmail: "ana@example.com" });
  const decision = { action: "update", created: false, leadId: LEAD, existingIso: "001Hp00002zzzzzIAA", effective_mode: "create", is_reschedule: false };
  const recent = (recordId: string) => ({ kind: "lead_recent", recordType: "lead", recordId, noteDays: 1, matchedBy: "email", error: null, retryable: false });

  it("keeps the owner and ISO of the recent Lead the check matched", async () => {
    const input = await runCode("Build Writer Input", { "Verify Signature": verified({ partnerDuplicateCheck: true }), "Decide Action": decision, "Classify Partner Check": recent(LEAD) });
    expect(input).toMatchObject({ lead_id: LEAD, iso_id: "", existing_iso: "", set_owner: false });
    // On a retry the check result comes from Redis.
    const cached = await runCode("Build Writer Input", {
      "Verify Signature": verified({ partnerDuplicateCheck: true }),
      "Decide Action": decision,
      "Partner Check Lookup": { partnerCheckCached: JSON.stringify(recent(LEAD)) },
    });
    expect(cached).toMatchObject({ iso_id: "", existing_iso: "", set_owner: false });
  });

  it("leaves other matches, created Leads and pages without the option unchanged", async () => {
    const unchanged = { iso_id: ISO, existing_iso: "001Hp00002zzzzzIAA", set_owner: true };
    expect(await runCode("Build Writer Input", { "Verify Signature": verified({ partnerDuplicateCheck: true }), "Decide Action": decision, "Classify Partner Check": recent(LEAD2) })).toMatchObject(unchanged);
    expect(
      await runCode("Build Writer Input", { "Verify Signature": verified({ partnerDuplicateCheck: true }), "Decide Action": decision, "Classify Partner Check": { ...recent(LEAD), kind: "lead_stale" } }),
    ).toMatchObject(unchanged);
    expect(await runCode("Build Writer Input", { "Verify Signature": verified({ partnerDuplicateCheck: false }), "Decide Action": decision, "Classify Partner Check": recent(LEAD) })).toMatchObject(unchanged);
    const created = await runCode("Build Writer Input", {
      "Verify Signature": verified({ partnerDuplicateCheck: true }),
      "Decide Action": { action: "create", created: true, effective_mode: "create" },
      "Classify Lead Response": { status: "created", leadId: LEAD },
      "Classify Partner Check": recent(LEAD),
    });
    expect(created).toMatchObject({ lead_id: LEAD, iso_id: ISO, existing_iso: "", set_owner: true, created: true });
  });
});

describe("n8n/sf-lead-create.json: recent Lead protection on a reschedule", () => {
  const decision = { action: "update", created: false, leadId: LEAD, existingIso: "001Hp00002zzzzzIAA", effective_mode: "update", is_reschedule: true };
  const reschedule = (options: Record<string, unknown>) => ({
    payload: payload({ isReschedule: true, options: { createTask: false, createNote: false, setMeetingBookedFields: false, partnerDuplicateCheck: false, ...options } }),
    inviteeEmail: "ana@example.com",
  });

  it("keeps the owner and ISO of the Lead the first booking's check protected", async () => {
    const kept = await runCode("Build Writer Input", { "Verify Signature": reschedule({ partnerProtectLeadId: LEAD }), "Decide Action": decision });
    expect(kept).toMatchObject({ lead_id: LEAD, iso_id: "", existing_iso: "", set_owner: false, is_reschedule: true });
  });

  it("moves any other Lead as before", async () => {
    const unchanged = { iso_id: ISO, existing_iso: "001Hp00002zzzzzIAA", set_owner: true };
    expect(await runCode("Build Writer Input", { "Verify Signature": reschedule({ partnerProtectLeadId: LEAD2 }), "Decide Action": decision })).toMatchObject(unchanged);
    expect(await runCode("Build Writer Input", { "Verify Signature": reschedule({ partnerProtectLeadId: null }), "Decide Action": decision })).toMatchObject(unchanged);
    expect(await runCode("Build Writer Input", { "Verify Signature": reschedule({}), "Decide Action": decision })).toMatchObject(unchanged);
  });

  it("accepts only a Lead Id or null", async () => {
    const opts = (v: unknown) => payload({ isReschedule: true, options: { partnerProtectLeadId: v } });
    expect((await verify(opts(LEAD))).ok).toBe(true);
    expect((await verify(opts(null))).ok).toBe(true);
    for (const bad of ["001Hp00002abcdeIAA", "00Q' OR Id != '", 42, true]) {
      expect((await verify(opts(bad))).response?.error, String(bad)).toMatch(/options\.partnerProtectLeadId/);
    }
  });
});

describe("n8n/sf-lead-create.json: Replay Stored Result with the partner check", () => {
  it("reads the record from Idempotency Lookup and returns the stored partner check when the option is on", async () => {
    const stored = JSON.stringify({ kind: "lead_recent", recordType: "lead", recordId: LEAD, noteDays: 1, matchedBy: "phone", error: null, retryable: false });
    const run = (options: Record<string, unknown>, cachedCheck: unknown) =>
      runTracked("Replay Stored Result", {
        "Idempotency Lookup": { cached: JSON.stringify({ status: "updated", leadId: LEAD }) },
        "Verify Signature": { payload: payload({ options }) },
        "Replay Partner Check": { partnerCheckCached: cachedCheck },
      });
    const on = await run({ partnerDuplicateCheck: true }, stored);
    expect(on.asked).toContain("Idempotency Lookup");
    expect(on.json).toMatchObject({
      httpCode: 200,
      response: { status: "updated", leadId: LEAD, partnerCheck: { kind: "lead_recent", recordType: "lead", recordId: LEAD, noteDays: 1, matchedBy: "phone" } },
    });
    expect(Object.keys((on.json.response as { partnerCheck: object }).partnerCheck).sort()).toEqual(["kind", "matchedBy", "noteDays", "recordId", "recordType"]);
    expect(((await run({ partnerDuplicateCheck: false }, stored)).json.response as { partnerCheck: unknown }).partnerCheck).toBeNull();
    expect(((await run({ partnerDuplicateCheck: true }, null)).json.response as { partnerCheck: unknown }).partnerCheck).toBeNull();
    expect(((await run({ partnerDuplicateCheck: true }, "{bad")).json.response as { partnerCheck: unknown }).partnerCheck).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Graph walk: whole runs through the connections, from Verify Signature to Respond. Code
// nodes run as above; IF nodes evaluate their condition; Salesforce (HTTP), Redis and the
// sub-workflows are stubbed. Proves that a payload with both partner options off, absent or
// explicitly false, takes the same nodes, makes the same Salesforce calls and Redis writes
// and returns the same response as before the partner extras (plus partnerCheck: null).
// ---------------------------------------------------------------------------

type WalkStubs = {
  /** Redis contents before the run, by key. */
  redis?: Record<string, string>;
  /** Output of each HTTP Request node, by node name. */
  http?: Record<string, unknown>;
  /** Output of the shared Meeting Booked writer. */
  writer?: Record<string, unknown>;
};

type Walk = {
  path: string[];
  httpCode: number;
  response: Record<string, unknown> & { problems: string[] };
  /** Redis keys written, in order. */
  redisWrites: string[];
  /** Salesforce calls as "<node> <method>", in order. */
  calls: string[];
  ran: Record<string, Record<string, unknown>>;
  /** Redis contents after the run, by key. */
  redis: Record<string, string>;
};

type IfParams = { conditions: { conditions: { leftValue: string; rightValue?: string; operator: { operation: string } }[] } };

const WRITER_OK = { ok: true, skipped: false, problems: [], patch_ok: true, note_ok: true, task_ok: true, rep_resolved: true };

function evaluate(expression: string, ran: Record<string, unknown>, json: unknown): unknown {
  return new Function("$", "$json", `return (${expression});`)(dollar(ran), json);
}

function renderWith(template: string, ran: Record<string, unknown>, json: unknown): string {
  if (!template.startsWith("=")) return template;
  return template.slice(1).replace(/\{\{([\s\S]+?)\}\}/g, (_m, e: string) => {
    const v = evaluate(e, ran, json);
    return typeof v === "string" ? v : JSON.stringify(v);
  });
}

async function walk(body: Record<string, unknown>, stubs: WalkStubs = {}): Promise<Walk> {
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = "sha256=" + createHmac("sha256", SECRET).update(`${ts}.${raw}`).digest("hex");
  const redis: Record<string, string> = { ...stubs.redis };
  const ran: Record<string, Record<string, unknown>> = {};
  const path: string[] = [];
  const redisWrites: string[] = [];
  const calls: string[] = [];
  let name = "Verify Signature";
  let input: Record<string, unknown> = { headers: { "x-btc-timestamp": ts, "x-btc-signature": sig, "idempotency-key": String(body.bookingId) } };
  for (let step = 0; step < 100; step++) {
    const n = node(name);
    path.push(name);
    let out: Record<string, unknown>;
    let output = 0;
    switch (n.type) {
      case "n8n-nodes-base.code": {
        const fn = new AsyncFunction("$", "$input", "$env", "require", jsCode(name));
        const current = input;
        const items = (await fn.call(
          { helpers: { getBinaryDataBuffer: async () => Buffer.from(raw, "utf8") } },
          dollar(ran),
          { first: () => ({ json: current, binary: { data: {} } }) },
          { BTC_SCHEDULER_N8N_SIGNING_SECRET: SECRET },
          (m: string) => {
            if (m !== "crypto") throw new Error(`unexpected require(${m})`);
            return nodeCrypto;
          },
        )) as Item[];
        expect(items, name).toHaveLength(1);
        out = items[0].json;
        break;
      }
      case "n8n-nodes-base.if": {
        const c = (n.parameters as unknown as IfParams).conditions.conditions[0];
        const v = evaluate(/^=\{\{([\s\S]+)\}\}$/.exec(c.leftValue)![1], ran, input);
        const op = c.operator.operation;
        let pass: boolean;
        if (op === "true") pass = v === true;
        else if (op === "notEmpty") pass = v !== null && v !== undefined && String(v) !== "";
        else if (op === "equals") pass = String(v) === c.rightValue;
        else throw new Error(`${name}: unsupported IF operation ${op}`);
        output = pass ? 0 : 1;
        out = input;
        break;
      }
      case "n8n-nodes-base.redis": {
        const p = n.parameters as { operation: string; key: string; value?: string; propertyName?: string };
        const key = renderWith(p.key, ran, input);
        if (p.operation === "get") {
          out = { ...input, [p.propertyName!]: key in redis ? redis[key] : null };
        } else {
          // A Redis SET passes its input item through.
          redis[key] = renderWith(p.value!, ran, input);
          redisWrites.push(key);
          out = input;
        }
        break;
      }
      case "n8n-nodes-base.httpRequest": {
        calls.push(`${name} ${(n.parameters.method as string | undefined) ?? "GET"}`);
        // The expressions must render with the data of this run.
        renderWith(n.parameters.url as string, ran, input);
        if (typeof n.parameters.jsonBody === "string") renderWith(n.parameters.jsonBody, ran, input);
        const stub = stubs.http?.[name];
        if (stub === undefined) throw new Error(`No stub for ${name}`);
        out = stub as Record<string, unknown>;
        break;
      }
      case "n8n-nodes-base.executeWorkflow":
        out = name === "Get SF Token" ? { access_token: "token" } : (stubs.writer ?? WRITER_OK);
        break;
      case "n8n-nodes-base.respondToWebhook": {
        const p = n.parameters as { responseBody: string; options: { responseCode: string } };
        return {
          path,
          httpCode: Number(renderWith(p.options.responseCode, ran, input)),
          response: JSON.parse(renderWith(p.responseBody, ran, input)) as Walk["response"],
          redisWrites,
          calls,
          ran,
          redis,
        };
      }
      default:
        throw new Error(`Unhandled node type ${n.type}`);
    }
    ran[name] = out;
    const next = targets(name, output);
    expect(next, `${name} output ${output}`).toHaveLength(1);
    name = next[0];
    input = out;
  }
  throw new Error("The walk did not reach Respond");
}

describe("n8n/sf-lead-create.json: graph walk", () => {
  const LEAD_KEY = `btc-scheduler:lead:${BOOKING}`;
  const CHECK_KEY = `btc-scheduler:partner-check:${BOOKING}`;
  const LOG_KEY = `btc-scheduler:lead-log:${BOOKING}`;
  const OPP = "006Hp00000AbCdEIAA";
  const records = (...r: unknown[]) => ({ statusCode: 200, body: { totalSize: r.length, done: true, records: r } });
  const existing = (Id: string, IsConverted: boolean) => ({ Id, Email: "ana@example.com", IsConverted, Status: "Open", csbs__ISO__c: "001Hp00002zzzzzIAA" });
  const written = { statusCode: 201, body: { id: "a0X000000000001", success: true, errors: [] } };
  const http = {
    // Resolve Owner returns the body only (no full response).
    "Resolve Owner": { totalSize: 1, done: true, records: [{ Id: "005Hp00000AbCdEIAA", Name: "Rep One" }] },
    "Create Lead": { statusCode: 201, body: { id: LEAD, success: true, errors: [] } },
    "Add Campaign Member": written,
    "Create ContentNote": written,
    "Link Note To Lead": written,
    "Create Task": written,
  };
  const followUps = { createTask: true, createNote: true, setMeetingBookedFields: true };
  const body = (over: Record<string, unknown> = {}) => payload({ campaignId: "701Hp000001AbCdIAK", ...over, options: { ...followUps } });

  const START = ["Verify Signature", "Signature Valid?", "Idempotency Lookup", "Already Processed?"];
  const TOKEN = ["Get SF Token", "Partner Check?", "Match Existing Lead?"];
  const MATCH = ["Find Existing Lead", "Check Lead Contact", "Decide Action", "Use Existing Lead?"];
  const INSERT = ["Owner By Email?", "Resolve Owner", "Build Lead Body", "Create Lead", "Classify Lead Response", "Remember Result?"];
  const END = ["Final Result", "Respond"];
  const SKIP = [...START, ...TOKEN, ...MATCH, "Create New Lead?", "Log Skipped Converted?", ...END];
  // The partner nodes an options-off run passes: two IF nodes that are false and the replay's Redis read.
  const PASSED_OFF = ["Partner Check?", "Log Skipped Converted?", "Replay Partner Check"];

  type Case = {
    label: string;
    body: Record<string, unknown>;
    stubs: WalkStubs;
    path: string[];
    calls: string[];
    redisWrites: string[];
    httpCode: number;
    response: Record<string, unknown>;
  };
  const off: Case[] = [
    {
      label: "create mode, Lead created",
      body: body({ mode: "create" }),
      stubs: { http },
      path: [
        ...START,
        ...TOKEN,
        ...INSERT,
        "Remember Result",
        "Lead Created?",
        "Add To Campaign?",
        "Add Campaign Member",
        "Create Note?",
        "Encode Note",
        "Create ContentNote",
        "Link Note To Lead",
        "Create Task?",
        "Create Task",
        "Write Meeting Booked?",
        ...END,
      ],
      calls: ["Resolve Owner GET", "Create Lead POST", "Add Campaign Member POST", "Create ContentNote POST", "Link Note To Lead POST", "Create Task POST"],
      redisWrites: [LEAD_KEY],
      httpCode: 200,
      response: { status: "created", leadId: LEAD, problems: [] },
    },
    {
      label: "create mode, duplicate",
      body: body({ mode: "create" }),
      stubs: {
        http: {
          ...http,
          "Create Lead": {
            statusCode: 400,
            body: [{ errorCode: "DUPLICATES_DETECTED", message: "dup", duplicateResult: { matchResults: [{ matchRecords: [{ record: { Id: LEAD2 } }] }] } }],
          },
        },
      },
      path: [...START, ...TOKEN, ...INSERT, "Remember Result", "Lead Created?", ...END],
      calls: ["Resolve Owner GET", "Create Lead POST"],
      redisWrites: [LEAD_KEY],
      httpCode: 200,
      response: { status: "duplicate", leadId: LEAD2, matchedRecordId: LEAD2, error: "Duplicate rule matched", problems: [] },
    },
    {
      label: "create mode, Salesforce 503",
      body: body({ mode: "create" }),
      stubs: { http: { ...http, "Create Lead": { statusCode: 503, body: "unavailable" } } },
      path: [...START, ...TOKEN, ...INSERT, ...END],
      calls: ["Resolve Owner GET", "Create Lead POST"],
      redisWrites: [],
      httpCode: 503,
      response: { status: "error", retryable: true, problems: [] },
    },
    {
      label: "match_or_create, open Lead updated",
      body: body(),
      stubs: { http: { ...http, "Find Existing Lead": records(existing(LEAD, false)) } },
      path: [...START, ...TOKEN, ...MATCH, "Build Writer Input", "Write Meeting Booked", "Remember Update?", "Remember Update", ...END],
      calls: ["Find Existing Lead GET"],
      redisWrites: [LEAD_KEY],
      httpCode: 200,
      response: { status: "updated", leadId: LEAD, problems: [] },
    },
    {
      label: "match_or_create, converted Lead skipped",
      body: body(),
      stubs: { http: { ...http, "Find Existing Lead": records(existing(LEAD2, true)) } },
      path: SKIP,
      calls: ["Find Existing Lead GET"],
      redisWrites: [],
      httpCode: 200,
      response: { status: "skipped", reason: "converted_lead", matchedConvertedId: LEAD2, problems: [] },
    },
    {
      label: "reschedule, converted Lead skipped",
      body: body({ isReschedule: true }),
      stubs: { http: { ...http, "Find Existing Lead": records(existing(LEAD2, true)) } },
      path: SKIP,
      calls: ["Find Existing Lead GET"],
      redisWrites: [],
      httpCode: 200,
      response: { status: "skipped", reason: "converted_lead", problems: [] },
    },
    {
      label: "update_only, no Lead",
      body: body({ mode: "update_only" }),
      stubs: { http: { ...http, "Find Existing Lead": records() } },
      path: SKIP,
      calls: ["Find Existing Lead GET"],
      redisWrites: [],
      httpCode: 200,
      response: { status: "skipped", reason: "no_open_lead", matchedConvertedId: null, problems: [] },
    },
    {
      label: "match_or_create, no Lead so one is created",
      body: body(),
      stubs: { http: { ...http, "Find Existing Lead": records() } },
      path: [
        ...START,
        ...TOKEN,
        ...MATCH,
        "Create New Lead?",
        ...INSERT,
        "Remember Result",
        "Lead Created?",
        "Add To Campaign?",
        "Add Campaign Member",
        "Create Note?",
        "Create Task?",
        "Write Meeting Booked?",
        "Build Writer Input",
        "Write Meeting Booked",
        "Remember Update?",
        ...END,
      ],
      calls: ["Find Existing Lead GET", "Resolve Owner GET", "Create Lead POST", "Add Campaign Member POST"],
      redisWrites: [LEAD_KEY],
      httpCode: 200,
      response: { status: "created", leadId: LEAD, problems: [] },
    },
    {
      label: "match_or_create, lookup 503",
      body: body(),
      stubs: { http: { ...http, "Find Existing Lead": { statusCode: 503, body: "unavailable" } } },
      path: SKIP,
      calls: ["Find Existing Lead GET"],
      redisWrites: [],
      httpCode: 503,
      response: { status: "error", error: "Lead lookup failed: HTTP_503", retryable: true, problems: [] },
    },
    {
      label: "match_or_create, writer failed",
      body: body(),
      stubs: { http: { ...http, "Find Existing Lead": records(existing(LEAD, false)) }, writer: { error: { message: "boom" } } },
      path: [...START, ...TOKEN, ...MATCH, "Build Writer Input", "Write Meeting Booked", "Remember Update?", ...END],
      calls: ["Find Existing Lead GET"],
      redisWrites: [],
      httpCode: 503,
      response: { status: "error", error: "Meeting Booked writer failed: boom", retryable: true, problems: [] },
    },
    {
      label: "replay of a created Lead",
      body: body(),
      stubs: { redis: { [LEAD_KEY]: JSON.stringify({ status: "created", leadId: LEAD }) }, http },
      path: [...START, "Replay Partner Check", "Replay Stored Result", "Respond"],
      calls: [],
      redisWrites: [],
      httpCode: 200,
      response: { status: "existing", leadId: LEAD, problems: [] },
    },
    {
      label: "replay of an unreadable record",
      body: body(),
      stubs: { redis: { [LEAD_KEY]: "{bad" }, http },
      path: [...START, "Replay Partner Check", "Replay Stored Result", "Respond"],
      calls: [],
      redisWrites: [],
      httpCode: 422,
      response: { status: "error", error: "unreadable idempotency record in Redis", retryable: false, problems: [] },
    },
  ];

  const forms: [string, Record<string, unknown>][] = [
    ["options absent", {}],
    ["options false", { logSkippedConverted: false, partnerDuplicateCheck: false, partnerProtectLeadId: null }],
  ];
  for (const c of off) {
    for (const [form, options] of forms) {
      it(`takes the base path with the partner options off: ${c.label} (${form})`, async () => {
        const r = await walk({ ...c.body, options: { ...(c.body.options as object), ...options } }, c.stubs);
        expect(r.path).toEqual(c.path);
        expect(r.path.filter((x) => x in PARTNER_NODES && !PASSED_OFF.includes(x))).toEqual([]);
        expect(r.calls).toEqual(c.calls);
        expect(r.redisWrites).toEqual(c.redisWrites);
        expect(r.httpCode).toBe(c.httpCode);
        expect(r.response).toMatchObject({ ...c.response, partnerCheck: null });
        if (r.ran["Build Writer Input"]) expect(r.ran["Build Writer Input"]).toMatchObject({ iso_id: ISO, set_owner: true });
      });
    }
  }

  describe("with a Lead Id (contract 2)", () => {
    const v2 = (over: Record<string, unknown> = {}) =>
      payload({ contract: 2, leadId: LEAD, ...over, options: { createTask: true, createNote: true, setMeetingBookedFields: true, logSkippedConverted: true } });
    const lead = (over: Record<string, unknown> = {}) =>
      records({ Id: LEAD, Email: "ana@example.com", Phone: null, MobilePhone: null, IsConverted: false, Status: "Open", csbs__ISO__c: "001Hp00002zzzzzIAA", ...over });
    const WRITE_NODES = [
      "Build Lead Body",
      "Create Lead",
      "Add Campaign Member",
      "Create ContentNote",
      "Link Note To Lead",
      "Create Task",
      "Build Writer Input",
      "Write Meeting Booked",
      "Log Skipped Converted",
    ];

    it("updates the Lead found by Id through the shared writer, in create mode too", async () => {
      for (const mode of ["match_or_create", "create"]) {
        const r = await walk(v2({ mode, campaignId: "701Hp000001AbCdIAK" }), { http: { ...http, "Find Existing Lead": lead() } });
        expect(r.path, mode).toEqual([...START, ...TOKEN, ...MATCH, "Build Writer Input", "Write Meeting Booked", "Remember Update?", "Remember Update", ...END]);
        expect(r.calls, mode).toEqual(["Find Existing Lead GET"]);
        expect(r.redisWrites, mode).toEqual([LEAD_KEY]);
        expect(r.response, mode).toMatchObject({ status: "updated", leadId: LEAD, problems: [] });
        expect(r.ran["Build Writer Input"], mode).toMatchObject({ lead_id: LEAD, effective_mode: "update", invitee_email: "ana@example.com" });
      }
    });

    it("writes nothing for a Lead that does not match the invitee", async () => {
      for (const over of [{ Email: "someone@example.com" }, { Email: "someone@example.com", IsConverted: true }, { Email: null, Phone: "+1 786 555 0199" }]) {
        const r = await walk(v2(), { http: { ...http, "Find Existing Lead": lead(over) } });
        const what = JSON.stringify(over);
        expect(r.path.filter((x) => WRITE_NODES.includes(x)), what).toEqual([]);
        expect(r.calls, what).toEqual(["Find Existing Lead GET"]);
        expect(r.redisWrites, what).toEqual([]);
        expect(r.httpCode, what).toBe(200);
        expect(r.response, what).toMatchObject({ status: "skipped", leadId: null, reason: "lead_contact_mismatch", matchedConvertedId: null, problems: [] });
      }
    });

    it("never creates a Lead when the Id is unknown", async () => {
      for (const mode of ["match_or_create", "create", "update_only"]) {
        const r = await walk(v2({ mode }), { http: { ...http, "Find Existing Lead": records() } });
        expect(r.path.filter((x) => WRITE_NODES.includes(x)), mode).toEqual([]);
        expect(r.calls, mode).toEqual(["Find Existing Lead GET"]);
        expect(r.response, mode).toMatchObject({ status: "skipped", reason: "lead_id_not_found", problems: [] });
      }
    });

    it("keeps the owner and ISO of a recent Lead found by Id under the partner rule", async () => {
      const body = payload({ contract: 2, leadId: LEAD, options: { createTask: false, createNote: false, setMeetingBookedFields: false, partnerDuplicateCheck: true } });
      const partnerLead = records({ Id: LEAD, Email: "ana@example.com", Phone: null, MobilePhone: null, Last_Note__c: 1, CreatedDate: "2026-11-01T00:00:00.000+0000" });
      const r = await walk(body, { http: { ...http, "Find Partner Lead": partnerLead, "Find Partner Opportunity": records(), "Find Existing Lead": lead() } });
      expect(r.ran["Build Writer Input"]).toMatchObject({ lead_id: LEAD, iso_id: "", existing_iso: "", set_owner: false });
      expect(r.response).toMatchObject({ status: "updated", leadId: LEAD, partnerCheck: { kind: "lead_recent", recordId: LEAD, matchedBy: "email" } });
      // A stale Lead found by Id moves to the rep and the page's ISO as before.
      const stale = records({ Id: LEAD, Email: "ana@example.com", Last_Note__c: 30, CreatedDate: "2026-11-01T00:00:00.000+0000" });
      const s2 = await walk(body, { http: { ...http, "Find Partner Lead": stale, "Find Partner Opportunity": records(), "Find Existing Lead": lead() } });
      expect(s2.ran["Build Writer Input"]).toMatchObject({ iso_id: ISO, set_owner: true });
    });

    it("answers a retry after a timeout from Redis, with matchedBy lead_id", async () => {
      const first = await walk(v2(), { http: { ...http, "Find Existing Lead": lead() } });
      expect(first.response).toMatchObject({ status: "updated", leadId: LEAD, matchedBy: "lead_id", contract: 2 });
      // The app timed out before the answer; its retry finds the stored result.
      const again = await walk(v2(), { redis: first.redis, http });
      expect(again.path).toEqual([...START, "Replay Partner Check", "Replay Stored Result", "Respond"]);
      expect(again.calls).toEqual([]);
      expect(again.httpCode).toBe(200);
      expect(again.response).toMatchObject({ status: "updated", leadId: LEAD, matchedBy: "lead_id", contract: 2, problems: [] });
    });

    it("accepts the app's contract 2 request, and the app accepts the workflow's answers", async () => {
      // The app sends a checksummed 18-character Id.
      const ID = toSalesforceId18("00QHp00000AbCdE");
      const app = buildLeadPayload({
        booking: {
          id: BOOKING,
          startAt: new Date("2026-10-05T14:00:00Z"),
          endAt: new Date("2026-10-05T14:30:00Z"),
          inviteeName: "Ana Ruiz",
          inviteeEmail: "Ana@Example.com",
          inviteePhone: "+13055550100",
          inviteeTimezone: "America/New_York",
          language: "en",
        },
        eventTypeName: "Consult",
        host: { email: "rep@bigthinkcapital.com", name: "Rep One" },
        answers: { company: "Ruiz Bakery" },
        leadId: ID,
        settings: {
          field_mapping: {},
          static_values: {},
          campaign_id: null,
          owner_mode: "assigned_host",
          owner_fixed_id: null,
          create_task: false,
          create_note: false,
          set_meeting_booked_fields: true,
          lead_mode: "match_or_create",
          log_skipped_converted: false,
          partner_duplicate_check: false,
        },
      }) as unknown as Record<string, unknown>;
      expect(app).toMatchObject({ leadId: ID, contract: 2 });
      const answer = (r: Walk) => r.response as unknown as LeadLinkAnswer;
      const linked = await walk(app, { http: { ...http, "Find Existing Lead": lead({ Id: ID }) } });
      expect(leadLinkOutcome(ID, answer(linked))).toEqual({ kind: "linked", leadId: ID });
      // The replay after a timeout is accepted as well.
      const replayed = await walk(app, { redis: linked.redis, http });
      expect(leadLinkOutcome(ID, answer(replayed))).toEqual({ kind: "linked", leadId: ID });
      const mismatch = await walk(app, { http: { ...http, "Find Existing Lead": lead({ Id: ID, Email: "someone@example.com" }) } });
      expect(leadLinkOutcome(ID, answer(mismatch))).toEqual({ kind: "skipped", reason: "lead_contact_mismatch" });
      const missing = await walk(app, { http: { ...http, "Find Existing Lead": records() } });
      expect(leadLinkOutcome(ID, answer(missing))).toEqual({ kind: "skipped", reason: "lead_id_not_found" });
      // An answer by email (the same booking sent without the Id) is never accepted for a Lead Id request.
      const { leadId, contract, ...plain } = app;
      void leadId;
      void contract;
      const byEmail = await walk(plain, { http: { ...http, "Find Existing Lead": lead({ Id: ID }) } });
      expect(byEmail.response).toMatchObject({ status: "updated", leadId: ID, matchedBy: "email", contract: 1 });
      expect(leadLinkOutcome(ID, answer(byEmail)).kind).toBe("not_honoured");
    });

    it("skips a converted Lead of the invitee with nothing written, also with the Skipped Converted log on (A11)", async () => {
      for (const mode of ["match_or_create", "update_only", "create"]) {
        const r = await walk(v2({ mode }), { http: { ...http, "Find Existing Lead": lead({ IsConverted: true }), "Log Skipped Converted": written } });
        expect(r.calls).toEqual(["Find Existing Lead GET"]);
        expect(r.redisWrites).not.toContain(`btc-scheduler:lead-log:${BOOKING}`);
        expect(r.response).toMatchObject({ status: "skipped", reason: "converted_lead", matchedConvertedId: LEAD, problems: [] });
      }
    });
  });

  describe("with the partner options on", () => {
    const on = (options: Record<string, unknown>, over: Record<string, unknown> = {}) =>
      payload({ ...over, options: { createTask: false, createNote: false, setMeetingBookedFields: false, ...options } });
    const partnerLead = (note: unknown, Id = LEAD) => records({ Id, Email: "ana@example.com", Phone: "+13055550100", Last_Note__c: note, CreatedDate: "2026-11-01T00:00:00.000+0000" });
    const WRITES = ["Create Lead", "Write Meeting Booked", "Log Skipped Converted"];

    it("runs the check before any write and keeps the owner and ISO of a recent matched Lead", async () => {
      const r = await walk(on({ partnerDuplicateCheck: true }), {
        http: { ...http, "Find Partner Lead": partnerLead(1), "Find Partner Opportunity": records(), "Find Existing Lead": records(existing(LEAD, false)) },
      });
      const firstWrite = r.path.findIndex((x) => WRITES.includes(x));
      expect(r.path.indexOf("Remember Partner Check")).toBeGreaterThan(r.path.indexOf("Classify Partner Check"));
      expect(r.path.indexOf("Remember Partner Check")).toBeLessThan(r.path.indexOf("Find Existing Lead"));
      expect(r.path.indexOf("Find Existing Lead")).toBeLessThan(firstWrite);
      expect(r.ran["Build Writer Input"]).toMatchObject({ iso_id: "", existing_iso: "", set_owner: false });
      expect(r.response).toMatchObject({ status: "updated", problems: [], partnerCheck: { kind: "lead_recent", recordId: LEAD, matchedBy: "email" } });
      expect(r.redisWrites).toEqual([CHECK_KEY, LEAD_KEY]);
    });

    it("answers 503 on a transient check failure, with no write", async () => {
      const r = await walk(on({ partnerDuplicateCheck: true }), { http: { ...http, "Find Partner Lead": { statusCode: 503, body: "x" }, "Find Partner Opportunity": records() } });
      expect(r.httpCode).toBe(503);
      expect(r.response).toMatchObject({ status: "error", retryable: true, partnerCheck: null });
      expect(r.path).not.toContain("Find Existing Lead");
      expect(r.calls).toEqual(["Find Partner Lead GET", "Find Partner Opportunity GET"]);
      expect(r.redisWrites).toEqual([]);
    });

    it("reuses a stored check on a retry and on a replay", async () => {
      const stored = JSON.stringify({ kind: "opp_recent", recordType: "opportunity", recordId: OPP, noteDays: 2, matchedBy: null, error: null, retryable: false });
      const retry = await walk(on({ partnerDuplicateCheck: true }), { redis: { [CHECK_KEY]: stored }, http: { ...http, "Find Existing Lead": records() } });
      expect(retry.calls).not.toContain("Find Partner Lead GET");
      expect(retry.response).toMatchObject({ status: "created", problems: [], partnerCheck: { kind: "opp_recent", recordId: OPP } });
      const replay = await walk(on({ partnerDuplicateCheck: true }), {
        redis: { [CHECK_KEY]: stored, [LEAD_KEY]: JSON.stringify({ status: "created", leadId: LEAD }) },
        http,
      });
      expect(replay.calls).toEqual([]);
      expect(replay.response).toMatchObject({ status: "existing", partnerCheck: { kind: "opp_recent" } });
    });

    it("reports an unavailable check, also when it comes from Redis", async () => {
      const unavailable = "Partner duplicate check unavailable: Partner duplicate check failed: INVALID_FIELD";
      const r = await walk(on({ partnerDuplicateCheck: true }, { mode: "create" }), {
        http: { ...http, "Find Partner Lead": { statusCode: 400, body: [{ errorCode: "INVALID_FIELD" }] }, "Find Partner Opportunity": records() },
      });
      expect(r.response).toMatchObject({ status: "created", partnerCheck: { kind: "unavailable" } });
      expect(r.response.problems).toEqual([unavailable]);
      const again = await walk(on({ partnerDuplicateCheck: true }), {
        redis: { [CHECK_KEY]: JSON.stringify(r.ran["Classify Partner Check"]) },
        http: { ...http, "Find Existing Lead": records(existing(LEAD, false)) },
      });
      expect(again.calls).toEqual(["Find Existing Lead GET"]);
      expect(again.response.problems).toEqual([unavailable]);
    });

    it("writes the Skipped Converted row once", async () => {
      const first = await walk(on({ logSkippedConverted: true }), { http: { ...http, "Find Existing Lead": records(existing(LEAD2, true)), "Log Skipped Converted": written } });
      expect(first.calls).toEqual(["Find Existing Lead GET", "Log Skipped Converted POST"]);
      expect(first.redisWrites).toEqual([LOG_KEY]);
      expect(first.response).toMatchObject({ status: "skipped", reason: "converted_lead", problems: [] });
      const again = await walk(on({ logSkippedConverted: true }), {
        redis: { [LOG_KEY]: JSON.stringify({ ok: true, id: "a0X000000000001" }) },
        http: { ...http, "Find Existing Lead": records(existing(LEAD2, true)) },
      });
      expect(again.calls).toEqual(["Find Existing Lead GET"]);
      expect(again.response.problems).toEqual([]);
      // Only a converted-Lead skip writes the row.
      const none = await walk(on({ logSkippedConverted: true }, { mode: "update_only" }), { http: { ...http, "Find Existing Lead": records() } });
      expect(none.path).not.toContain("Lead Log Lookup");
    });

    it("keeps the owner and ISO of the protected Lead on a reschedule", async () => {
      const r = await walk(on({ partnerDuplicateCheck: false, partnerProtectLeadId: LEAD }, { isReschedule: true }), {
        http: { ...http, "Find Existing Lead": records(existing(LEAD, false)) },
      });
      expect(r.path.filter((x) => x in PARTNER_NODES)).toEqual(["Partner Check?"]);
      expect(r.ran["Build Writer Input"]).toMatchObject({ lead_id: LEAD, iso_id: "", existing_iso: "", set_owner: false, is_reschedule: true });
      expect(r.response).toMatchObject({ status: "updated", leadId: LEAD, partnerCheck: null });
    });
  });
});
