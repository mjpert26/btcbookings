/**
 * Read-only SOQL of spec 16.3 for the n8n workflow "BTC Scheduler - SF Lead Actions" and its
 * sub-workflow "BTC Scheduler - SF Lead Contact Count".
 *
 * The query strings are taken from the workflow files themselves (their Code nodes are run
 * offline), so the run checks exactly what n8n will send. Without --run the script only prints
 * them. With --run it sends each one as a GET request to the Salesforce REST query endpoint and
 * prints the HTTP status, the row count and the field names, never record values (the metadata
 * checks of --go-live print their values). The token is read from the environment and never
 * printed. Nothing is written to Salesforce.
 *
 * Usage (from the repository root):
 *   pnpm exec tsx scripts/n8n-sf-lead-actions-prefreeze-soql.ts --lead <Testing__c Lead Id>
 *     [--since 2026-12-10T15:00:00Z] [--rep rep@bigthinkcapital.com] [--booking <uuid>] [--task <00T Id>]
 *     [--run] [--go-live] [--users <file with one email per line> | --users-list a@x.com,b@x.com]
 *
 *   --run needs SF_INSTANCE_URL (https://<org>.my.salesforce.com) and SF_ACCESS_TOKEN.
 *   --go-live adds the go-live checks: field history tracking and types, the integration user's
 *     VR_Owner_Change_Lead permission set, the duplicate check setting, the user Ids the workflow
 *     names, and partner visibility of Leads (counts only).
 *   --users compares the strict owner rule of change_owner with Lead Create's plain Email rule
 *     for each BTC user's email (needs --run).
 */
import * as nodeCrypto from "node:crypto";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

export const API_VERSION = "v60.0";
export const LEAD_EMAIL_PLACEHOLDER = "<the Lead's email>";

const LEAD_ID = /^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const TASK_ID = /^00T[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const USER_ID = /^005[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;
const SOQL_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
// The email pattern of the app's request schema and of the workflow's Verify Signature.
const EMAIL = /^(?:[A-Za-z0-9_'+\-]+\.)*[A-Za-z0-9_'+\-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9\-]*\.)+[A-Za-z]{2,}$/;
const PLACEHOLDER_EMAIL = "lead.email@placeholder.invalid";

export type SoqlQuery = {
  name: string;
  endpoint: "query" | "queryAll";
  soql: string;
  show: "shape" | "values" | "count";
  /** For "values": the only fields whose values are printed. */
  printFields?: string[];
};
export type PrefreezeOptions = { leadId: string; since: string; rep: string; bookingId: string; taskId?: string | null };

// ---------------------------------------------------------------------------
// Query strings from the workflow files
// ---------------------------------------------------------------------------

type WfNode = { name: string; parameters: { jsCode?: string } };
type Wf = { nodes: WfNode[] };
type Json = Record<string, unknown>;

function loadWorkflow(file: string): Wf {
  return JSON.parse(readFileSync(fileURLToPath(new URL(`../n8n/${file}`, import.meta.url)), "utf8")) as Wf;
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;

/** Runs one Code node offline with the given node outputs and input item (as n8n would). */
async function runCodeNode(wf: Wf, name: string, outputs: Record<string, Json>, input: { json: Json; binary?: Json }, env: Json = {}): Promise<Json> {
  const code = wf.nodes.find((n) => n.name === name)?.parameters.jsCode;
  if (typeof code !== "string") throw new Error(`${name} is not a Code node`);
  const $ = (node: string) => {
    if (!(node in outputs)) throw new Error(`Node '${node}' hasn't been executed`);
    return { first: () => ({ json: outputs[node] }) };
  };
  const helpers = { getBinaryDataBuffer: async () => Buffer.from(String((input.binary?.data as { raw?: string } | undefined)?.raw ?? ""), "utf8") };
  const requireCrypto = (m: string) => {
    if (m !== "crypto") throw new Error(`unexpected require(${m})`);
    return nodeCrypto;
  };
  const out = (await new AsyncFunction("$", "$input", "$env", "require", code).call({ helpers }, $, { first: () => input }, env, requireCrypto)) as { json: Json }[];
  return out[0].json;
}

/** The SOQL that Verify Signature builds for one request. */
async function soqlOf(body: Json): Promise<Record<string, string>> {
  const secret = "prefreeze-offline-only";
  const raw = JSON.stringify(body);
  const ts = String(Math.floor(Date.now() / 1000));
  const headers = {
    "x-btc-timestamp": ts,
    "x-btc-signature": "sha256=" + createHmac("sha256", secret).update(`${ts}.${raw}`, "utf8").digest("hex"),
    "idempotency-key": String(body.idempotencyKey),
  };
  const v = await runCodeNode(loadWorkflow("sf-lead-actions.json"), "Verify Signature", {}, { json: { headers, body }, binary: { data: { raw } } }, {
    BTC_SCHEDULER_N8N_SIGNING_SECRET: secret,
  });
  if (v.ok !== true) throw new Error(`Verify Signature refused the ${String(body.action)} request: ${String((v.response as Json | undefined)?.error)}`);
  return v.soql as Record<string, string>;
}

/** The contact count queries of the sub-workflow for a Lead's email ([] when it has none). */
export async function contactCountQueries(leadId: string, email: string): Promise<SoqlQuery[]> {
  const sub = loadWorkflow("sf-lead-contact-count.json");
  const input = await runCodeNode(sub, "Check Input", {}, { json: { leadId, token: "offline" } });
  const built = await runCodeNode(sub, "Build Count Queries", {
    "Check Input": input,
    "Read Lead Email": { statusCode: 200, body: { done: true, records: [{ Email: email }] } },
  }, { json: {} });
  if (built.count !== true) return [];
  return [
    { name: "contact count: open Leads", endpoint: "query", soql: String(built.leadsSoql), show: "count" },
    { name: "contact count: Contacts", endpoint: "query", soql: String(built.contactsSoql), show: "count" },
  ];
}

/** Every static query of both workflow files for one test Lead. */
export async function workflowQueries(o: PrefreezeOptions): Promise<SoqlQuery[]> {
  const envelope = { source: "btc-scheduler", contract: 1, bookingId: o.bookingId, leadId: o.leadId };
  const rep = { email: o.rep, sfUserId: null };
  const status = await soqlOf({ ...envelope, action: "lead_status", idempotencyKey: `${o.bookingId}:rep_no_show_check:1`, since: o.since, rep });
  const owner = await soqlOf({
    ...envelope,
    action: "change_owner",
    idempotencyKey: `${o.bookingId}:sf_owner:prefreeze`,
    newOwner: rep,
    acceptableOwners: [rep],
    moveMeetingTask: true,
    overrideOwnerGuard: false,
    meeting: { startUtc: o.since, endUtc: o.since },
  });
  const task = await soqlOf({
    ...envelope,
    action: "create_task",
    idempotencyKey: `${o.bookingId}:sf_task:rep_no_show:prefreeze`,
    kind: "rep_no_show",
    owner: rep,
    meeting: { startUtc: o.since, endUtc: o.since, timezone: "America/New_York" },
  });
  const sub = loadWorkflow("sf-lead-contact-count.json");
  const input = await runCodeNode(sub, "Check Input", {}, { json: { leadId: o.leadId, token: "offline" } });
  const counts = (await contactCountQueries(o.leadId, PLACEHOLDER_EMAIL)).map((q) => ({ ...q, soql: q.soql.split(PLACEHOLDER_EMAIL).join(LEAD_EMAIL_PLACEHOLDER) }));

  const queries: SoqlQuery[] = [
    { name: "lead_status: Lead", endpoint: "queryAll", soql: status.lead, show: "shape" },
    { name: "lead_status: LeadHistory", endpoint: "query", soql: status.history, show: "shape" },
    { name: "lead_status: rep users", endpoint: "query", soql: status.rep, show: "shape" },
    { name: "contact count: Lead email", endpoint: "query", soql: String(input.leadSoql), show: "shape" },
    ...counts,
    { name: "create_task: owner", endpoint: "query", soql: task.owner, show: "shape" },
    { name: "create_task: Lead", endpoint: "queryAll", soql: task.lead, show: "shape" },
    { name: "create_task: Task guard", endpoint: "query", soql: task.taskGuard, show: "shape" },
    { name: "change_owner: new owner", endpoint: "query", soql: owner.newOwner, show: "shape" },
    { name: "change_owner: acceptable owners", endpoint: "query", soql: owner.acceptable, show: "shape" },
    { name: "change_owner: Lead", endpoint: "queryAll", soql: owner.lead, show: "shape" },
    { name: "change_owner: owner read-back", endpoint: "query", soql: owner.ownerBack, show: "shape" },
  ];
  if (o.taskId) {
    const clear = await soqlOf({ ...envelope, action: "clear_task", idempotencyKey: `${o.bookingId}:sf_task:rep_no_show_clear:prefreeze`, kind: "rep_no_show", taskId: o.taskId });
    queries.push({ name: "clear_task: Task", endpoint: "query", soql: clear.task, show: "shape" });
  }
  return queries;
}

/** Go-live checks of spec 16.3 that read metadata and configuration (values are printed). */
export function goLiveQueries(): SoqlQuery[] {
  return [
    {
      name: "go-live: Lead field history tracking and types",
      endpoint: "query",
      soql:
        "SELECT QualifiedApiName, DataType, IsFieldHistoryTracked FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = 'Lead' AND QualifiedApiName IN " +
        "('Status', 'csbs__Status_Detail__c', 'OwnerId', 'Meeting_booked_time__c', 'Meeting_No_Show_Date_Time__c', 'Last_Status_Change_Date_Time__c', 'Last_Status_Detail_Change__c')",
      show: "values",
      printFields: ["QualifiedApiName", "DataType", "IsFieldHistoryTracked"],
    },
    {
      name: "go-live: the integration user keeps VR_Owner_Change_Lead",
      endpoint: "query",
      soql: "SELECT COUNT() FROM PermissionSetAssignment WHERE AssigneeId = '005Vy00000TpHNtIAN' AND PermissionSet.Name = 'VR_Owner_Change_Lead'",
      show: "count",
    },
    {
      name: "go-live: duplicate check setting (expected Active__c=false)",
      endpoint: "query",
      soql: "SELECT Active__c FROM Duplicate_Check_Settings__c",
      show: "values",
      printFields: ["Active__c"],
    },
    {
      name: "go-live: users the workflow names (integration users, parking owner)",
      endpoint: "query",
      soql: "SELECT Id, IsActive, UserType FROM User WHERE Id IN ('005Vy00000TpHNtIAN', '005Vy00000a8wLRIAY', '005Hp00000j5OGEIA2')",
      show: "values",
      printFields: ["Id", "IsActive", "UserType"],
    },
  ];
}

// ---------------------------------------------------------------------------
// Running queries (GET only)
// ---------------------------------------------------------------------------

export type Connection = { instanceUrl: string; token: string; fetch?: typeof fetch };

export function connectionFromEnv(env: Record<string, string | undefined>): Connection {
  const raw = env.SF_INSTANCE_URL;
  if (!raw) throw new Error("SF_INSTANCE_URL is required with --run");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("SF_INSTANCE_URL must be an https URL");
  }
  if (url.protocol !== "https:") throw new Error("SF_INSTANCE_URL must be an https URL");
  if (!url.hostname.endsWith(".salesforce.com")) throw new Error("SF_INSTANCE_URL must be a salesforce.com host");
  const token = env.SF_ACCESS_TOKEN;
  if (!token) throw new Error("SF_ACCESS_TOKEN is required with --run");
  return { instanceUrl: url.origin, token };
}

type Answer = { httpStatus: number; errorCode: string | null; body: Json | null };

async function get(conn: Connection, path: string): Promise<Answer> {
  if (!path.startsWith(`/services/data/${API_VERSION}/`)) throw new Error("only Salesforce REST data paths are read");
  const res = await (conn.fetch ?? fetch)(`${conn.instanceUrl}${path}`, { method: "GET", headers: { Authorization: `Bearer ${conn.token}`, Accept: "application/json" } });
  let body: unknown = null;
  try {
    body = JSON.parse(await res.text());
  } catch {
    body = null;
  }
  if (res.ok && body && typeof body === "object" && !Array.isArray(body)) return { httpStatus: res.status, errorCode: null, body: body as Json };
  const first = Array.isArray(body) ? (body[0] as Json | undefined) : (body as Json | null);
  const code = first && typeof first.errorCode === "string" && /^[A-Z_]{1,80}$/.test(first.errorCode) ? first.errorCode : null;
  return { httpStatus: res.status, errorCode: code ?? (res.ok ? "MALFORMED" : null), body: null };
}

async function fetchQuery(conn: Connection, q: SoqlQuery): Promise<Answer> {
  if (!/^SELECT\s/i.test(q.soql.trim())) throw new Error(`${q.name}: only SELECT queries are run`);
  return get(conn, `/services/data/${API_VERSION}/${q.endpoint}?q=${encodeURIComponent(q.soql)}`);
}

/** All rows of a query, following further pages (GET only). */
async function allRows(conn: Connection, q: SoqlQuery): Promise<Json[] | null> {
  let answer = await fetchQuery(conn, q);
  const rows: Json[] = [];
  for (let page = 0; page < 50; page++) {
    if (!answer.body) return null;
    rows.push(...((answer.body.records as Json[] | undefined) ?? []));
    const next = answer.body.nextRecordsUrl;
    if (answer.body.done !== false || typeof next !== "string") return rows;
    answer = await get(conn, next);
  }
  return rows;
}

export type QueryReport = {
  name: string;
  httpStatus: number;
  errorCode: string | null;
  totalSize: number | null;
  done: boolean | null;
  /** Field names of the rows (one level of relationship fields), never values. */
  fields: string[] | null;
  /** Record values, for metadata checks only. */
  values: Json[] | null;
};

function fieldNames(records: Json[]): string[] {
  const names = new Set<string>();
  for (const r of records) {
    for (const [k, v] of Object.entries(r)) {
      if (k === "attributes") continue;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        for (const sub of Object.keys(v)) if (sub !== "attributes") names.add(`${k}.${sub}`);
      } else names.add(k);
    }
  }
  return [...names].sort();
}

export async function runQuery(conn: Connection, q: SoqlQuery): Promise<QueryReport> {
  const a = await fetchQuery(conn, q);
  if (!a.body) return { name: q.name, httpStatus: a.httpStatus, errorCode: a.errorCode, totalSize: null, done: null, fields: null, values: null };
  const records = Array.isArray(a.body.records) ? (a.body.records as Json[]) : [];
  return {
    name: q.name,
    httpStatus: a.httpStatus,
    errorCode: null,
    totalSize: typeof a.body.totalSize === "number" ? a.body.totalSize : null,
    done: a.body.done !== false,
    fields: q.show === "count" ? [] : fieldNames(records),
    values: q.show === "values" ? records.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => (q.printFields ?? []).includes(k)))) : null,
  };
}

export function formatReport(r: QueryReport): string {
  if (r.totalSize === null) return `${r.name}: HTTP ${r.httpStatus}${r.errorCode ? ` ${r.errorCode}` : ""}`;
  const lines = [`${r.name}: HTTP ${r.httpStatus}, ${r.totalSize} rows${r.done ? "" : " (more pages)"}${r.fields && r.fields.length ? `, fields: ${r.fields.join(", ")}` : ""}`];
  for (const v of r.values ?? []) lines.push(`  ${Object.entries(v).map(([k, x]) => `${k}=${String(x)}`).join(" ")}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Go-live: partner visibility and user mapping
// ---------------------------------------------------------------------------

const idList = (ids: string[]) => ids.map((id) => `'${id}'`).join(", ");
const chunks = <T>(list: T[], size: number) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

class QueryFailed extends Error {}

export type CheckResult = { lines: string[]; failed: boolean };

/**
 * Counts of Leads shared with partner roles, their groups and active partner users (spec 16.3).
 * A failed query, follow-up page or count fails the whole check: it is never reported as zero rows.
 */
export async function checkPartnerVisibility(conn: Connection): Promise<CheckResult> {
  const ids = (rows: Json[], field = "Id") => rows.map((r) => r[field]).filter((v): v is string => typeof v === "string" && /^[A-Za-z0-9]{15,18}$/.test(v));
  const select = (name: string, soql: string): SoqlQuery => ({ name, endpoint: "query", soql, show: "shape" });
  const rowsOf = async (q: SoqlQuery) => {
    const rows = await allRows(conn, q);
    if (!rows) throw new QueryFailed(q.name);
    return rows;
  };
  const many = async (name: string, values: string[], build: (list: string) => string, field = "Id") => {
    const out: string[] = [];
    for (const part of chunks(values, 200)) out.push(...ids(await rowsOf(select(name, build(idList(part)))), field));
    return out;
  };
  const shares = async (values: string[]) => {
    let total = 0;
    for (const part of chunks(values, 200)) {
      const a = await fetchQuery(conn, select("LeadShare", `SELECT COUNT() FROM LeadShare WHERE UserOrGroupId IN (${idList(part)})`));
      if (typeof a.body?.totalSize !== "number") throw new QueryFailed("LeadShare");
      total += a.body.totalSize;
    }
    return total;
  };
  try {
    const roles = ids(await rowsOf(select("partner roles", "SELECT Id FROM UserRole WHERE PortalType = 'Partner'")));
    const roleGroups = roles.length ? await many("role groups", roles, (l) => `SELECT Id FROM Group WHERE RelatedId IN (${l})`) : [];
    const publicGroups = roleGroups.length ? await many("public groups", roleGroups, (l) => `SELECT GroupId FROM GroupMember WHERE UserOrGroupId IN (${l})`, "GroupId") : [];
    const groups = [...new Set([...roleGroups, ...publicGroups])];
    const groupShares = groups.length ? await shares(groups) : 0;
    const users = ids(await rowsOf(select("partner users", "SELECT Id FROM User WHERE IsActive = true AND UserType = 'PowerPartner'")));
    const userShares = users.length ? await shares(users) : 0;
    return {
      failed: false,
      lines: [
        `partner visibility: ${roles.length} partner roles, ${roleGroups.length} role groups, ${publicGroups.length} public groups containing them, ${groupShares} LeadShare rows for those groups`,
        `partner visibility: ${users.length} active partner users, ${userShares} LeadShare rows for them`,
        "partner visibility: any LeadShare row means the owner decides Q10 before rep no-shows go to notify mode",
      ],
    };
  } catch (err) {
    if (!(err instanceof QueryFailed)) throw err;
    return {
      failed: true,
      lines: [`partner visibility: query failed (${err.message}); the check did not run, so it says nothing about what partners can see. Fix access and run it again before Q10 is decided`],
    };
  }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/**
 * For each BTC user's email: the Salesforce user under change_owner's strict rule (Username
 * first, active Standard users, ambiguous is an error) and under Lead Create's plain rule (its
 * Resolve Owner node: active user by Email, first row).
 */
export async function checkUserMapping(conn: Connection, emails: string[]): Promise<CheckResult> {
  const lines: string[] = [];
  let failed = false;
  for (const rawEmail of emails) {
    const email = rawEmail.trim().toLowerCase();
    if (!EMAIL.test(email)) {
      lines.push(`${rawEmail.trim()}: not an email address`);
      continue;
    }
    const strictSoql = (
      await soqlOf({
        source: "btc-scheduler",
        contract: 1,
        action: "change_owner",
        idempotencyKey: "user-mapping-check",
        bookingId: "00000000-0000-4000-8000-000000000000",
        leadId: "00Q000000000000AAA",
        newOwner: { email, sfUserId: null },
        acceptableOwners: [{ email, sfUserId: null }],
        moveMeetingTask: false,
        overrideOwnerGuard: false,
        meeting: { startUtc: "2026-01-01T00:00:00Z", endUtc: "2026-01-01T00:00:00Z" },
      })
    ).newOwner;
    const strictRows = await allRows(conn, { name: "strict", endpoint: "query", soql: strictSoql, show: "shape" });
    const plainRows = await allRows(conn, { name: "plain", endpoint: "query", soql: `SELECT Id, Name FROM User WHERE Email = '${esc(email)}' AND IsActive = true LIMIT 1`, show: "shape" });
    if (!strictRows || !plainRows) {
      lines.push(`${email}: query failed`);
      failed = true;
      continue;
    }
    let candidates = strictRows.filter((r) => typeof r.Id === "string" && USER_ID.test(r.Id));
    if (candidates.length > 1) candidates = candidates.filter((r) => typeof r.Username === "string" && r.Username.toLowerCase() === email);
    const strict = candidates.length === 1 ? String(candidates[0].Id) : strictRows.length > 1 ? "ambiguous" : "not found";
    const plain = typeof plainRows[0]?.Id === "string" ? String(plainRows[0].Id) : "none";
    const same = strict === plain || (strict === "not found" && plain === "none");
    lines.push(`${email}: strict ${strict}, Lead Create ${plain}${same ? "" : " (rules differ)"}`);
  }
  return { lines, failed };
}

// ---------------------------------------------------------------------------
// Command line
// ---------------------------------------------------------------------------

const USAGE =
  "usage: tsx scripts/n8n-sf-lead-actions-prefreeze-soql.ts --lead <00Q Id> [--since <YYYY-MM-DDTHH:MM:SSZ>] [--rep <email>] [--booking <uuid>] [--task <00T Id>] " +
  "[--run] [--go-live] [--users <file> | --users-list <a,b>]";

type Args = PrefreezeOptions & { run: boolean; goLive: boolean; users: string[] | null };

function parseArgs(argv: string[]): Args {
  const value = (flag: string) => {
    const i = argv.indexOf(flag);
    if (i < 0) return null;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${flag} needs a value`);
    return v;
  };
  const leadId = value("--lead");
  if (!leadId || !LEAD_ID.test(leadId)) throw new Error("--lead must be a Lead Id (00Q, 15 or 18 characters)");
  const since = value("--since") ?? new Date(Math.floor((Date.now() - 30 * 86400_000) / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  if (!SOQL_DATETIME.test(since)) throw new Error("--since must look like 2026-12-10T15:00:00Z");
  const rep = (value("--rep") ?? "rep@bigthinkcapital.com").toLowerCase();
  if (!EMAIL.test(rep)) throw new Error("--rep must be an email address");
  const bookingId = value("--booking") ?? "00000000-0000-4000-8000-000000000000";
  if (!UUID.test(bookingId)) throw new Error("--booking must be a booking id (uuid)");
  const taskId = value("--task");
  if (taskId !== null && !TASK_ID.test(taskId)) throw new Error("--task must be a Task Id (00T)");
  const file = value("--users");
  const list = value("--users-list");
  const users = file !== null ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim()) : list !== null ? list.split(",").filter((l) => l.trim()) : null;
  const run = argv.includes("--run");
  if (users && !run) throw new Error("--users needs --run");
  return { leadId, since, rep, bookingId, taskId, run, goLive: argv.includes("--go-live"), users };
}

/** Runs the script; returns the exit code (0 fine, 1 a query failed, 2 bad usage). */
export async function main(argv: string[], env: Record<string, string | undefined>, out: (line: string) => void, fetchImpl?: typeof fetch): Promise<number> {
  let args: Args;
  let conn: Connection | null = null;
  try {
    args = parseArgs(argv);
    if (args.run) conn = { ...connectionFromEnv(env), fetch: fetchImpl };
  } catch (err) {
    out(`error: ${(err as Error).message}`);
    out(USAGE);
    return 2;
  }
  const queries = await workflowQueries(args);
  const extra = args.goLive ? goLiveQueries() : [];

  if (!conn) {
    for (const q of [...queries, ...extra]) out(`-- ${q.name} (${q.endpoint})\n${q.soql}\n`);
    out("Nothing was sent. Add --run with SF_INSTANCE_URL and SF_ACCESS_TOKEN to run these read-only queries.");
    return 0;
  }

  let failed = false;
  const report = (r: QueryReport) => {
    if (r.httpStatus !== 200) failed = true;
    out(formatReport(r));
  };
  for (const q of [...queries, ...extra]) {
    if (q.name === "contact count: open Leads" || q.name === "contact count: Contacts") continue;
    if (q.name === "contact count: Lead email") {
      // The merchant's email stays in memory: it is used for the two counts and never printed.
      const a = await fetchQuery(conn, q);
      const records = a.body && Array.isArray(a.body.records) ? (a.body.records as Json[]) : [];
      report({ name: q.name, httpStatus: a.httpStatus, errorCode: a.errorCode, totalSize: a.body ? records.length : null, done: a.body ? true : null, fields: a.body ? fieldNames(records) : null, values: null });
      const email = typeof records[0]?.Email === "string" ? records[0].Email : "";
      const counts = a.body ? await contactCountQueries(args.leadId, email) : [];
      if (a.body && !counts.length) out("contact count: the Lead has no Email; the workflow answers 0 and 0 without counting");
      for (const c of counts) report(await runQuery(conn, c));
      continue;
    }
    report(await runQuery(conn, q));
  }
  const checks: CheckResult[] = [];
  if (args.goLive) checks.push(await checkPartnerVisibility(conn));
  if (args.users) checks.push(await checkUserMapping(conn, args.users));
  for (const result of checks) {
    for (const line of result.lines) out(line);
    if (result.failed) failed = true;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env, (line) => console.log(line)).then(
    (code) => process.exit(code),
    (err) => {
      console.error((err as Error).message);
      process.exit(1);
    },
  );
}
