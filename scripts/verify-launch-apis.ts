/**
 * Read-only verification of the launch APIs release (spec 16.1, go-live checklist item 3.15).
 *
 * Nothing is written. Database checks run in one transaction set to "read only" and use SELECT
 * statements only. HTTP checks use GET requests, plus one POST to a random booking id that the
 * API answers with 404 before it changes anything. The script prints one PASS, FAIL or SKIP line
 * per check and exits with 1 when any check fails. It prints counts and names of schema objects,
 * never row contents, tokens, keys or connection strings.
 *
 * Database checks (always run):
 *   DATABASE_URL           connection string of the database to check
 *
 * HTTP checks (run only when BASE_URL is set; otherwise they print SKIP):
 *   BASE_URL               origin of the deployment, for example https://scheduler.example.com
 *   ADMIN_API_KEY          API key of an admin (sent as a Bearer token, never printed)
 *
 * Usage (from the repository root):
 *   DATABASE_URL=... pnpm exec tsx scripts/verify-launch-apis.ts
 *   DATABASE_URL=... BASE_URL=... ADMIN_API_KEY=... pnpm exec tsx scripts/verify-launch-apis.ts
 *
 * Switch values set in Vercel instead of Admin > Settings are not visible to a database check:
 * confirm those in the Vercel project settings.
 */
import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
config({ quiet: true });
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

export type Status = "PASS" | "FAIL" | "SKIP";
export type CheckResult = { name: string; status: Status; detail: string };

export const LAUNCH_MIGRATIONS = [
  "20261209120000_sf_lead_link.sql",
  "20261209120100_host_swap.sql",
  "20261209120200_cancel_after_start.sql",
  "20261209120300_no_shows.sql",
  "20261209120400_webhook_no_show_events.sql",
  "20261209120500_sf_jobs.sql",
  "20261209120600_api_idempotency_keys.sql",
  "20261209120700_launch_settings_keys.sql",
] as const;

export const NEW_TABLES = [
  "booking_no_shows",
  "rep_no_show_checks",
  "salesforce_user_links",
  "api_idempotency_keys",
  "circuit_breakers",
] as const;

export const NEW_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ["bookings", "sf_lead_id_requested"],
  ["bookings", "sf_lead_matched_by"],
  ["booking_hosts", "assigned_at"],
  ["booking_hosts", "assignment"],
  ["event_type_sf_settings", "sync_owner_on_host_change"],
];

export const NEW_INDEXES = [
  "bookings_sf_lead_id_idx",
  "bookings_sf_lead_id_requested_idx",
  "bookings_end_check_idx",
  "rep_no_show_checks_checked_idx",
  "booking_no_shows_active_idx",
  "booking_no_shows_one_rep_idx",
  "api_idempotency_keys_created_idx",
] as const;

export const NEW_FUNCTIONS = [
  "swap_host_role",
  "can_swap_booking_host",
  "outlook_delete_superseded",
  "booking_outlook_delete_failures",
  "retry_dead_job",
  "guard_cancel_after_start",
  "can_mark_merchant_no_show",
  "lock_merchant_no_show_booking",
  "mark_merchant_no_show",
  "undo_merchant_no_show",
  "lock_rep_no_show_booking",
  "clear_rep_no_show",
  "keep_rep_no_show",
  "booking_no_shows_webhook_events",
  "enqueue_booking_webhook",
  "retry_sf_job",
  "retry_sf_jobs",
] as const;

export const NEW_TRIGGERS: ReadonlyArray<readonly [table: string, trigger: string]> = [
  ["bookings", "bookings_guard_cancel_after_start"],
  ["booking_no_shows", "booking_no_shows_webhook_events"],
  ["rep_no_show_checks", "rep_no_show_checks_touch"],
];

export const LAUNCH_SWITCH_KEYS = [
  "REP_NO_SHOW_MODE",
  "REP_NO_SHOW_SINCE",
  "REP_NO_SHOW_SF_TASK",
  "SF_LEAD_OWNER_SYNC",
  "SF_LEAD_ID_MATCH",
] as const;

/** Job kinds of the Salesforce lane (src/server/jobs/kinds.ts). */
export const LANE_JOB_KINDS = [
  "sf_lead_create",
  "sf_lead_owner_sync",
  "rep_no_show_check",
  "rep_no_show_followup",
  "sf_rep_no_show_task",
] as const;

/** Statuses a lane job may be in at any time. "dead" is not one of them. */
export const EXPECTED_JOB_STATUSES = ["pending", "running", "succeeded", "failed"] as const;

export const NEW_API_PATHS = [
  "/bookings/{id}/reassign",
  "/bookings/{id}/host-availability",
  "/bookings/{id}/merchant-no-show",
  "/bookings/{id}/rep-no-show/clear",
  "/time-off",
  "/time-off/{id}",
] as const;

export const NEW_MCP_TOOLS = [
  "reassign_booking_host",
  "check_host_availability",
  "mark_merchant_no_show",
  "undo_merchant_no_show",
  "clear_rep_no_show",
  "list_time_off",
  "add_time_off",
  "remove_time_off",
] as const;

const pass = (name: string, detail = ""): CheckResult => ({ name, status: "PASS", detail });
const fail = (name: string, detail: string): CheckResult => ({ name, status: "FAIL", detail });
const skip = (name: string, detail: string): CheckResult => ({ name, status: "SKIP", detail });

function missingFrom(expected: readonly string[], found: Iterable<string>): string[] {
  const have = new Set(found);
  return expected.filter((e) => !have.has(e));
}

/** PASS when nothing is missing; otherwise FAIL naming what is. */
export function presence(name: string, what: string, expected: readonly string[], found: Iterable<string>): CheckResult {
  const missing = missingFrom(expected, found);
  return missing.length === 0 ? pass(name, `${expected.length} ${what}`) : fail(name, `missing ${what}: ${missing.join(", ")}`);
}

export const MIGRATION_TABLES = ["supabase_migrations.schema_migrations", "public.app_migrations"] as const;
export type MigrationTable = (typeof MIGRATION_TABLES)[number];
const MIGRATIONS_CHECK = "launch migrations recorded (20261209120000 to 20261209120700)";

/** The first migration table that exists: production records Supabase's, local databases the app's. */
export function pickMigrationTable(regclasses: Record<MigrationTable, string | null>): MigrationTable | null {
  return MIGRATION_TABLES.find((t) => regclasses[t]) ?? null;
}

/**
 * Migrations recorded. Supabase stores the file stem's timestamp in schema_migrations.version;
 * scripts/migrate.ts stores the file name in app_migrations.name. No table: SKIP.
 */
export function evaluateMigrations(table: MigrationTable | null, recorded: Iterable<string>): CheckResult {
  if (!table) return skip(MIGRATIONS_CHECK, "neither supabase_migrations.schema_migrations nor public.app_migrations exists; the object checks below still apply");
  const expected = table === "public.app_migrations" ? LAUNCH_MIGRATIONS : LAUNCH_MIGRATIONS.map((f) => f.split("_")[0]);
  return presence(MIGRATIONS_CHECK, "migrations", expected, recorded);
}

export type SwitchRows = Partial<Record<string, string | null>>;

/**
 * The launch switches against their deploy values: rep no-show mode off, owner sync off, Lead Id
 * match off; the rep no-show Task is on unless set to off (its value matters in notify mode
 * only), and the cut-off instant is not checked. An unset key reads as its deploy value.
 * Returns one result per switch.
 */
export function evaluateSwitches(rows: SwitchRows): CheckResult[] {
  const raw = (key: string) => rows[key]?.trim().toLowerCase() ?? "";
  const shown = (key: string) => (raw(key) === "" ? "unset" : `set to ${raw(key)}`);
  const mustBeOff = (key: string, offValues: readonly string[]) =>
    offValues.includes(raw(key)) ? pass(`switch ${key} is off`, shown(key)) : fail(`switch ${key} is off`, `${shown(key)}; the deploy value is off`);
  const task = raw("REP_NO_SHOW_SF_TASK");
  return [
    mustBeOff("REP_NO_SHOW_MODE", ["", "off"]),
    mustBeOff("SF_LEAD_OWNER_SYNC", ["", "off"]),
    mustBeOff("SF_LEAD_ID_MATCH", ["", "off"]),
    task === "" || task === "on" || task === "off"
      ? pass("switch REP_NO_SHOW_SF_TASK is valid", `${shown("REP_NO_SHOW_SF_TASK")}; unset reads as on`)
      : fail("switch REP_NO_SHOW_SF_TASK is valid", "value is neither on nor off"),
    raw("REP_NO_SHOW_SINCE") === "" || !Number.isNaN(Date.parse(rows.REP_NO_SHOW_SINCE ?? ""))
      ? pass("switch REP_NO_SHOW_SINCE is valid", raw("REP_NO_SHOW_SINCE") === "" ? "unset" : "set to an instant")
      : fail("switch REP_NO_SHOW_SINCE is valid", "value is not an ISO instant"),
  ];
}

export type JobCount = { kind: string; status: string; n: number };

/** Lane job kinds in a status outside EXPECTED_JOB_STATUSES (dead jobs in particular). */
export function evaluateLaneJobs(counts: JobCount[]): CheckResult {
  const name = "lane job kinds are in no unexpected state";
  const lane = counts.filter((c) => (LANE_JOB_KINDS as readonly string[]).includes(c.kind));
  const bad = lane.filter((c) => !(EXPECTED_JOB_STATUSES as readonly string[]).includes(c.status));
  const total = lane.reduce((sum, c) => sum + c.n, 0);
  if (bad.length === 0) return pass(name, `${total} lane jobs, none dead`);
  return fail(name, bad.map((c) => `${c.kind} ${c.status}=${c.n}`).join("; "));
}

export type BreakerRow = { name: string; consecutive_failures: number; open: boolean };

/** Circuit breakers: none open. A breaker with no row is closed. */
export function evaluateBreakers(rows: BreakerRow[]): CheckResult {
  const name = "circuit breakers are closed";
  const open = rows.filter((r) => r.open);
  if (open.length > 0) return fail(name, `open: ${open.map((r) => r.name).join(", ")}`);
  return pass(name, `${rows.length} breaker rows, none open`);
}

/** MCP tools/list: the eight new tools, with reassign_booking_host destructive and without force. */
export function evaluateMcpTools(tools: unknown): CheckResult[] {
  const list = Array.isArray(tools) ? (tools as Array<Record<string, unknown>>) : [];
  const names = list.map((t) => String(t.name));
  const out = [presence("MCP lists the eight new tools", "tools", NEW_MCP_TOOLS, names)];
  const swap = list.find((t) => t.name === "reassign_booking_host");
  if (!swap) return [...out, fail("reassign_booking_host is destructive and has no force", "tool not listed")];
  const annotations = (swap.annotations ?? {}) as Record<string, unknown>;
  const props = ((swap.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {}) as Record<string, unknown>;
  const problems: string[] = [];
  if (annotations.destructiveHint !== true) problems.push("destructiveHint is not true");
  if ("force" in props) problems.push("the schema has force");
  return [
    ...out,
    problems.length === 0
      ? pass("reassign_booking_host is destructive and has no force")
      : fail("reassign_booking_host is destructive and has no force", problems.join("; ")),
  ];
}

type Sql = postgres.TransactionSql;

async function databaseChecks(sql: postgres.Sql): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  await sql.begin(async (tx: Sql) => {
    await tx`set transaction read only`;
    await tx`set local statement_timeout = '15s'`;

    // 1. Migrations recorded.
    const regs = {} as Record<MigrationTable, string | null>;
    for (const t of MIGRATION_TABLES) {
      const [reg] = await tx<{ t: string | null }[]>`select to_regclass(${t})::text as t`;
      regs[t] = reg.t;
    }
    const migrationTable = pickMigrationTable(regs);
    let recorded: string[] = [];
    if (migrationTable === "supabase_migrations.schema_migrations") {
      recorded = (await tx<{ v: string }[]>`select version as v from supabase_migrations.schema_migrations where version >= '20261209'`).map((r) => r.v);
    } else if (migrationTable === "public.app_migrations") {
      recorded = (await tx<{ v: string }[]>`select name as v from public.app_migrations where name >= '20261209'`).map((r) => r.v);
    }
    out.push(evaluateMigrations(migrationTable, recorded));

    // 2. Tables, columns, views, indexes, functions and triggers exist.
    const tables = await tx<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'app'::regnamespace and relkind = 'r' and relname = any(${[...NEW_TABLES]})`;
    out.push(presence("new tables exist", "tables", NEW_TABLES, tables.map((t) => t.relname)));
    const noRls = NEW_TABLES.filter((t) => tables.some((r) => r.relname === t && !r.relrowsecurity));
    out.push(
      tables.length === NEW_TABLES.length && noRls.length === 0
        ? pass("row-level security enabled on every new table", `${NEW_TABLES.length} tables`)
        : fail("row-level security enabled on every new table", noRls.length ? `off on: ${noRls.join(", ")}` : "a table is missing"),
    );

    const cols = await tx<{ table_name: string; column_name: string }[]>`
      select table_name, column_name from information_schema.columns
      where table_schema = 'app' and table_name = any(${[...new Set(NEW_COLUMNS.map((c) => c[0]))]})`;
    out.push(
      presence(
        "new columns exist",
        "columns",
        NEW_COLUMNS.map(([t, c]) => `${t}.${c}`),
        cols.map((c) => `${c.table_name}.${c.column_name}`),
      ),
    );

    const [view] = await tx<{ t: string | null }[]>`select to_regclass('app.sf_jobs')::text as t`;
    out.push(view.t ? pass("view app.sf_jobs exists") : fail("view app.sf_jobs exists", "missing"));

    const idx = await tx<{ name: string; valid: boolean }[]>`
      select c.relname as name, i.indisvalid as valid
      from pg_index i join pg_class c on c.oid = i.indexrelid
      where c.relnamespace = 'app'::regnamespace and c.relname = any(${[...NEW_INDEXES]})`;
    const invalid = idx.filter((i) => !i.valid).map((i) => i.name);
    const idxMissing = missingFrom(NEW_INDEXES, idx.map((i) => i.name));
    out.push(
      idxMissing.length === 0 && invalid.length === 0
        ? pass("new indexes exist and are valid", `${NEW_INDEXES.length} indexes`)
        : fail("new indexes exist and are valid", [idxMissing.length ? `missing: ${idxMissing.join(", ")}` : "", invalid.length ? `invalid: ${invalid.join(", ")}` : ""].filter(Boolean).join("; ")),
    );

    const fns = await tx<{ proname: string }[]>`
      select distinct proname from pg_proc where pronamespace = 'app'::regnamespace and proname = any(${[...NEW_FUNCTIONS]})`;
    out.push(presence("new functions exist", "functions", NEW_FUNCTIONS, fns.map((f) => f.proname)));

    const trg = await tx<{ rel: string; tgname: string; tgenabled: string }[]>`
      select c.relname as rel, t.tgname, t.tgenabled::text as tgenabled
      from pg_trigger t join pg_class c on c.oid = t.tgrelid
      where c.relnamespace = 'app'::regnamespace and not t.tgisinternal and t.tgname = any(${NEW_TRIGGERS.map((t) => t[1])})`;
    const trgKey = (t: { rel: string; tgname: string }) => `${t.rel}.${t.tgname}`;
    const wantTrg = NEW_TRIGGERS.map(([t, n]) => `${t}.${n}`);
    const trgMissing = missingFrom(wantTrg, trg.map(trgKey));
    const trgDisabled = trg.filter((t) => t.tgenabled === "D").map(trgKey);
    out.push(
      trgMissing.length === 0 && trgDisabled.length === 0
        ? pass("new triggers exist and are enabled", `${wantTrg.length} triggers`)
        : fail("new triggers exist and are enabled", [trgMissing.length ? `missing: ${trgMissing.join(", ")}` : "", trgDisabled.length ? `disabled: ${trgDisabled.join(", ")}` : ""].filter(Boolean).join("; ")),
    );

    // 3. Check constraints that carry the new values.
    const cons = await tx<{ conname: string; def: string; validated: boolean }[]>`
      select conname, pg_get_constraintdef(oid) as def, convalidated as validated from pg_constraint
      where contype = 'c' and conrelid in ('app.integration_settings'::regclass, 'app.webhook_endpoints'::regclass, 'app.webhook_deliveries'::regclass)`;
    const def = (n: string) => cons.find((c) => c.conname === n);
    const keyDef = def("integration_settings_key_check")?.def ?? "";
    const missingKeys = LAUNCH_SWITCH_KEYS.filter((k) => !keyDef.includes(`'${k}'`));
    out.push(missingKeys.length === 0 ? pass("settings key check accepts the five switch keys") : fail("settings key check accepts the five switch keys", `missing: ${missingKeys.join(", ")}`));
    const ep = def("webhook_endpoints_events_check");
    const unscoped = def("webhook_endpoints_rep_events_unscoped");
    out.push(
      ep?.def.includes("booking.rep_no_show") && unscoped
        ? pass("webhook endpoints accept rep no-show events and keep them unscoped")
        : fail("webhook endpoints accept rep no-show events and keep them unscoped", !ep?.def.includes("booking.rep_no_show") ? "events check lacks the rep events" : "unscoped check missing"),
    );
    const dl = def("webhook_deliveries_event_check");
    out.push(
      dl?.def.includes("booking.rep_no_show_cleared") && dl.validated
        ? pass("webhook deliveries accept the new events (validated)")
        : fail("webhook deliveries accept the new events (validated)", !dl ? "constraint missing" : dl.validated ? "events missing" : "not validated"),
    );

    // 4. Launch switches at their deploy values.
    const set = await tx<{ key: string; value_plain: string | null }[]>`
      select key, value_plain from app.integration_settings where key = any(${[...LAUNCH_SWITCH_KEYS]})`;
    out.push(...evaluateSwitches(Object.fromEntries(set.map((r) => [r.key, r.value_plain]))));

    // 5. No page syncs the Lead owner on host change yet.
    const [pages] = await tx<{ n: number }[]>`select count(*)::int as n from app.event_type_sf_settings where sync_owner_on_host_change`;
    out.push(pages.n === 0 ? pass("no page has sync_owner_on_host_change on", "0 pages") : fail("no page has sync_owner_on_host_change on", `${pages.n} pages`));

    // 6. Lane job kinds by status (counts only).
    const jobs = await tx<JobCount[]>`
      select kind, status::text as status, count(*)::int as n from app.jobs
      where kind = any(${[...LANE_JOB_KINDS]}) group by 1, 2`;
    out.push(evaluateLaneJobs(jobs));

    // 7. Circuit breakers.
    const breakers = await tx<BreakerRow[]>`
      select name, consecutive_failures, (open_until is not null and open_until > now()) as open from app.circuit_breakers`;
    out.push(evaluateBreakers(breakers));
  });
  return out;
}

type Http = (path: string, init?: { method?: string; body?: unknown; auth?: boolean }) => Promise<{ status: number; json: () => Promise<unknown> }>;

function httpClient(base: string, key: string, fetchImpl: typeof fetch): Http {
  return async (path, init = {}) => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (init.auth !== false) headers.Authorization = `Bearer ${key}`;
    if (init.body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetchImpl(new URL(path, base), {
      method: init.method ?? "GET",
      headers,
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    return { status: res.status, json: () => res.json().catch(() => null) };
  };
}

async function guarded(name: string, fn: () => Promise<CheckResult[]>): Promise<CheckResult[]> {
  try {
    return await fn();
  } catch (err) {
    return [fail(name, `request failed: ${(err as Error).name}`)];
  }
}

/** Checks 1 to 6 of spec 16.1. Only the answers' status codes and names of paths and tools are used. */
export async function httpChecks(base: string, key: string, fetchImpl: typeof fetch = fetch): Promise<CheckResult[]> {
  const http = httpClient(base, key, fetchImpl);
  const out: CheckResult[] = [];

  out.push(
    ...(await guarded("OpenAPI lists every new path", async () => {
      const res = await http("/api/v1/openapi.json");
      if (res.status !== 200) return [fail("OpenAPI lists every new path", `status ${res.status}`)];
      const doc = (await res.json()) as { paths?: Record<string, unknown> } | null;
      return [presence("OpenAPI lists every new path", "paths", NEW_API_PATHS, Object.keys(doc?.paths ?? {}))];
    })),
  );

  out.push(
    ...(await guarded("MCP lists the eight new tools", async () => {
      const res = await http("/api/mcp", { method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
      if (res.status !== 200) return [fail("MCP lists the eight new tools", `status ${res.status}`)];
      const doc = (await res.json()) as { result?: { tools?: unknown } } | null;
      return evaluateMcpTools(doc?.result?.tools);
    })),
  );

  const expectStatus = async (name: string, path: string, want: number, init?: Parameters<Http>[1], wantEmptyList = false) =>
    guarded(name, async () => {
      const res = await http(path, init);
      if (res.status !== want) return [fail(name, `status ${res.status}, expected ${want}`)];
      if (wantEmptyList) {
        const body = (await res.json()) as { data?: unknown[]; items?: unknown[]; bookings?: unknown[] } | unknown[] | null;
        const rows = Array.isArray(body) ? body : (body?.data ?? body?.items ?? body?.bookings);
        if (!Array.isArray(rows) || rows.length !== 0) return [fail(name, "the list is not empty")];
      }
      return [pass(name, `status ${res.status}`)];
    });

  out.push(...(await expectStatus("malformed salesforceLeadId gives 400", "/api/v1/bookings?salesforceLeadId=00Qbad", 400)));
  out.push(...(await expectStatus("unknown valid salesforceLeadId gives an empty list", "/api/v1/bookings?salesforceLeadId=00Q000000000000AAA", 200, undefined, true)));
  out.push(...(await expectStatus("bookings noShow=rep filter answers 200", "/api/v1/bookings?noShow=rep", 200)));
  out.push(...(await expectStatus("time off list answers 200", "/api/v1/time-off", 200)));
  out.push(
    ...(await expectStatus("reassign of an unknown booking gives 404 (no write)", `/api/v1/bookings/${randomUUID()}/reassign`, 404, {
      method: "POST",
      body: { toUserId: randomUUID() },
    })),
  );
  out.push(...(await expectStatus("salesforce-jobs cron without the secret gives 401", "/api/cron/salesforce-jobs", 401, { auth: false })));
  return out;
}

export function formatResult(r: CheckResult): string {
  return `${r.status} ${r.name}${r.detail ? ` (${r.detail})` : ""}`;
}

export async function main(env: NodeJS.ProcessEnv, log: (line: string) => void = console.log): Promise<number> {
  const results: CheckResult[] = [];
  const url = env.DATABASE_URL;
  if (!url) {
    log("FAIL database checks (DATABASE_URL is required)");
    return 1;
  }
  const sql = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  try {
    results.push(...(await databaseChecks(sql)));
  } catch (err) {
    results.push(fail("database checks", `could not run: ${(err as Error).name}`));
  } finally {
    await sql.end({ timeout: 5 });
  }

  if (env.BASE_URL) {
    if (!env.ADMIN_API_KEY) results.push(fail("HTTP checks", "ADMIN_API_KEY is required with BASE_URL"));
    else results.push(...(await httpChecks(env.BASE_URL, env.ADMIN_API_KEY)));
  } else {
    results.push(skip("HTTP checks (OpenAPI, MCP, API answers, cron)", "BASE_URL is not set"));
  }

  for (const r of results) log(formatResult(r));
  const failed = results.filter((r) => r.status === "FAIL").length;
  const skipped = results.filter((r) => r.status === "SKIP").length;
  log(`${results.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped`);
  return failed > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).then(
    (code) => process.exit(code),
    (err) => {
      console.error((err as Error).name);
      process.exit(1);
    },
  );
}
