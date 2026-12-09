import { describe, expect, it } from "vitest";
import {
  NEW_API_PATHS,
  NEW_MCP_TOOLS,
  evaluateBreakers,
  evaluateLaneJobs,
  evaluateMcpTools,
  evaluateSwitches,
  LAUNCH_MIGRATIONS,
  MIGRATION_TABLES,
  evaluateMigrations,
  pickMigrationTable,
  httpChecks,
  presence,
} from "../../scripts/verify-launch-apis";

const statuses = (r: { status: string }[]) => r.map((x) => x.status);

describe("verify-launch-apis: switches", () => {
  it("passes for unset keys and for explicit off", () => {
    expect(statuses(evaluateSwitches({}))).toEqual(["PASS", "PASS", "PASS", "PASS", "PASS"]);
    expect(statuses(evaluateSwitches({ REP_NO_SHOW_MODE: "off", SF_LEAD_OWNER_SYNC: " OFF ", SF_LEAD_ID_MATCH: "off" }))).not.toContain("FAIL");
  });

  it("fails when a switch is not at its deploy value", () => {
    const r = evaluateSwitches({ REP_NO_SHOW_MODE: "record", SF_LEAD_OWNER_SYNC: "on", SF_LEAD_ID_MATCH: "on" });
    expect(statuses(r).slice(0, 3)).toEqual(["FAIL", "FAIL", "FAIL"]);
  });

  it("rejects invalid values of the Task switch and the cut-off", () => {
    const r = evaluateSwitches({ REP_NO_SHOW_SF_TASK: "maybe", REP_NO_SHOW_SINCE: "yesterday" });
    expect(statuses(r).slice(3)).toEqual(["FAIL", "FAIL"]);
  });
});

describe("verify-launch-apis: migrations recorded", () => {
  const stems = LAUNCH_MIGRATIONS.map((f) => f.replace(/\.sql$/, ""));
  const versions = LAUNCH_MIGRATIONS.map((f) => f.split("_")[0]);

  it("prefers the Supabase table, then app_migrations, else nothing", () => {
    expect(pickMigrationTable({ "supabase_migrations.schema_migrations": "x", "public.app_migrations": "y" })).toBe("supabase_migrations.schema_migrations");
    expect(pickMigrationTable({ "supabase_migrations.schema_migrations": null, "public.app_migrations": "y" })).toBe("public.app_migrations");
    expect(pickMigrationTable({ "supabase_migrations.schema_migrations": null, "public.app_migrations": null })).toBeNull();
    expect(MIGRATION_TABLES).toEqual(["supabase_migrations.schema_migrations", "public.app_migrations"]);
  });

  it("matches Supabase versions (the timestamp of the file stem)", () => {
    expect(evaluateMigrations("supabase_migrations.schema_migrations", versions).status).toBe("PASS");
    const r = evaluateMigrations("supabase_migrations.schema_migrations", versions.slice(0, -1));
    expect(r.status).toBe("FAIL");
    expect(r.detail).toContain("20261209120700");
  });

  it("does not accept file names as Supabase versions", () => {
    expect(evaluateMigrations("supabase_migrations.schema_migrations", [...LAUNCH_MIGRATIONS]).status).toBe("FAIL");
  });

  it("matches app_migrations file names", () => {
    expect(evaluateMigrations("public.app_migrations", [...LAUNCH_MIGRATIONS]).status).toBe("PASS");
    expect(evaluateMigrations("public.app_migrations", LAUNCH_MIGRATIONS.slice(1)).status).toBe("FAIL");
    expect(stems.length).toBe(LAUNCH_MIGRATIONS.length);
  });

  it("skips when neither table exists", () => {
    const r = evaluateMigrations(null, []);
    expect(r.status).toBe("SKIP");
    expect(r.detail).toContain("schema_migrations");
    expect(r.detail).toContain("app_migrations");
  });
});

describe("verify-launch-apis: jobs and breakers", () => {
  it("fails on dead lane jobs and ignores other kinds", () => {
    expect(evaluateLaneJobs([{ kind: "sf_lead_create", status: "dead", n: 2 }]).status).toBe("FAIL");
    expect(evaluateLaneJobs([{ kind: "email", status: "dead", n: 9 }]).status).toBe("PASS");
    expect(evaluateLaneJobs([{ kind: "rep_no_show_check", status: "succeeded", n: 4 }]).status).toBe("PASS");
  });

  it("fails only when a breaker is open", () => {
    expect(evaluateBreakers([{ name: "n8n_lead_create", consecutive_failures: 2, open: false }]).status).toBe("PASS");
    expect(evaluateBreakers([{ name: "n8n_lead_actions", consecutive_failures: 5, open: true }]).status).toBe("FAIL");
  });

  it("names what is missing", () => {
    expect(presence("x", "tables", ["a", "b"], ["a"]).detail).toContain("b");
  });
});

describe("verify-launch-apis: MCP tools", () => {
  const tools = NEW_MCP_TOOLS.map((name) => ({ name, annotations: { destructiveHint: name === "reassign_booking_host" }, inputSchema: { properties: {} } }));

  it("passes for the eight tools with a destructive reassign and no force", () => {
    expect(statuses(evaluateMcpTools(tools))).toEqual(["PASS", "PASS"]);
  });

  it("fails when reassign allows force or is not destructive", () => {
    const bad = tools.map((t) => (t.name === "reassign_booking_host" ? { ...t, annotations: {}, inputSchema: { properties: { force: {} } } } : t));
    const r = evaluateMcpTools(bad);
    expect(r[1].status).toBe("FAIL");
    expect(r[1].detail).toContain("force");
  });
});

describe("verify-launch-apis: HTTP checks", () => {
  function fakeFetch(overrides: Record<string, number> = {}): { fn: typeof fetch; calls: Array<{ method: string; url: string; auth: boolean }> } {
    const calls: Array<{ method: string; url: string; auth: boolean }> = [];
    const fn = (async (input: URL | string, init?: RequestInit) => {
      const url = new URL(String(input));
      const key = url.pathname + url.search;
      calls.push({ method: init?.method ?? "GET", url: key, auth: Boolean((init?.headers as Record<string, string>)?.Authorization) });
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status: overrides[key] ?? status });
      if (url.pathname === "/api/v1/openapi.json") return json({ paths: Object.fromEntries(NEW_API_PATHS.map((p) => [p, {}])) });
      if (url.pathname === "/api/mcp") {
        const tools = NEW_MCP_TOOLS.map((name) => ({ name, annotations: { destructiveHint: true }, inputSchema: { properties: {} } }));
        return json({ result: { tools } });
      }
      if (key.endsWith("salesforceLeadId=00Qbad")) return json({}, 400);
      if (url.pathname === "/api/cron/salesforce-jobs") return json({}, 401);
      if (url.pathname.endsWith("/reassign")) return json({}, 404);
      return json({ data: [] });
    }) as typeof fetch;
    return { fn, calls };
  }

  it("passes against a conforming API, sends no secret to the cron route and writes nothing", async () => {
    const { fn, calls } = fakeFetch();
    const results = await httpChecks("https://example.test", "k", fn);
    expect(statuses(results)).not.toContain("FAIL");
    expect(calls.find((c) => c.url === "/api/cron/salesforce-jobs")?.auth).toBe(false);
    expect(calls.filter((c) => c.method !== "GET").map((c) => c.url.replace(/[0-9a-f-]{36}/, "<id>"))).toEqual(["/api/mcp", "/api/v1/bookings/<id>/reassign"]);
  });

  it("fails on a wrong status", async () => {
    const { fn } = fakeFetch({ "/api/cron/salesforce-jobs": 200 });
    const results = await httpChecks("https://example.test", "k", fn);
    expect(results.filter((r) => r.status === "FAIL").map((r) => r.name)).toEqual(["salesforce-jobs cron without the secret gives 401"]);
  });
});
