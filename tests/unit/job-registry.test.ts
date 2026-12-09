import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { DELTA_JOB_KINDS, REMINDER_JOB_KINDS, SALESFORCE_JOB_KINDS, type JobKind } from "@/server/jobs/kinds";
import { SF_LEAD_JOB_KIND } from "@/server/salesforce/jobs";

/**
 * The worker claims only jobs whose kind has a handler (runJobs selects
 * `kind = any(Object.keys(handlers))`), so a job of an unregistered kind would stay pending
 * forever without an error. These checks keep the job kinds in kinds.ts, the registry and
 * every place that enqueues a job in step.
 */

// `satisfies` makes the type checker reject a missing or an extra kind.
const KINDS = {
  graph_event_upsert: true,
  graph_event_delete: true,
  graph_subscription_ensure: true,
  graph_delta_sync: true,
  email_send: true,
  sf_lead_create: true,
  slack_membership_sync: true,
  slack_usergroup_sync: true,
  booking_reassign: true,
  sms_send: true,
  slack_dm_send: true,
  slack_channel_post: true,
  webhook_dispatch: true,
  webhook_deliver: true,
  slack_admin_alert: true,
  outlook_reconnect_email: true,
  partner_email: true,
  sf_lead_owner_sync: true,
  rep_no_show_check: true,
  rep_no_show_followup: true,
  sf_rep_no_show_task: true,
  org_calendar_check: true,
} as const satisfies Record<JobKind, true>;

const ALL_KINDS = Object.keys(KINDS).sort();
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

function filesUnder(dir: string, ext: RegExp): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return filesUnder(full, ext);
    return ext.test(name) ? [full] : [];
  });
}

/** The `kind:` value of every enqueue(...) call in the app source, as written. */
function enqueuedKindsInSource(): { file: string; kind: string }[] {
  const out: { file: string; kind: string }[] = [];
  for (const file of filesUnder(path.join(ROOT, "src"), /\.tsx?$/)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/\benqueue\(/g)) {
      if (text.slice(Math.max(0, m.index - 20), m.index).includes("function ")) continue;
      const call = text.slice(m.index, m.index + 400);
      const kind = /\bkind:\s*(?:"([a-z_]+)"|'([a-z_]+)'|([A-Za-z_][A-Za-z0-9_]*))/.exec(call);
      expect(kind, `enqueue call without a kind in ${path.relative(ROOT, file)}`).not.toBeNull();
      out.push({ file: path.relative(ROOT, file), kind: kind![1] ?? kind![2] ?? kind![3] });
    }
  }
  return out;
}

/** Kinds inserted into app.jobs directly by SQL functions and triggers in the migrations. */
function enqueuedKindsInMigrations(): { file: string; kind: string }[] {
  const out: { file: string; kind: string }[] = [];
  for (const file of filesUnder(path.join(ROOT, "supabase/migrations"), /\.sql$/)) {
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(/insert\s+into\s+app\.jobs\s*\(\s*kind\b[^)]*\)\s*values\s*\(\s*'([a-z_]+)'/gi)) {
      out.push({ file: path.relative(ROOT, file), kind: m[1] });
    }
  }
  return out;
}

describe("job registry", () => {
  it("has exactly one handler function for every job kind", () => {
    expect(Object.keys(jobHandlers).sort()).toEqual(ALL_KINDS);
    for (const kind of ALL_KINDS) expect(typeof jobHandlers[kind], kind).toBe("function");
  });

  it("runs the Salesforce kinds only on the Salesforce lane", () => {
    expect([...SALESFORCE_JOB_KINDS].sort()).toEqual(
      ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"].sort(),
    );
    for (const kind of SALESFORCE_JOB_KINDS) {
      expect(jobHandlers[kind], kind).toBeTypeOf("function");
      expect(mainWorkerKinds, kind).not.toContain(kind);
    }
    for (const kind of DELTA_JOB_KINDS) expect(mainWorkerKinds).not.toContain(kind);
    expect([...mainWorkerKinds, ...SALESFORCE_JOB_KINDS, ...DELTA_JOB_KINDS].sort()).toEqual(ALL_KINDS);
  });

  it("handles the kinds the reminders cron limits itself to", () => {
    for (const kind of REMINDER_JOB_KINDS) expect(jobHandlers[kind], kind).toBeTypeOf("function");
  });

  it("has a handler for every kind the app enqueues", () => {
    const constants: Record<string, string> = { SF_LEAD_JOB_KIND };
    const found = enqueuedKindsInSource();
    // Guard against the scan silently matching nothing.
    expect(found.length).toBeGreaterThan(20);
    const unknown = found
      .map((f) => ({ ...f, resolved: constants[f.kind] ?? f.kind }))
      .filter((f) => !(f.resolved in jobHandlers));
    expect(unknown).toEqual([]);
    // Every kind is enqueued somewhere, either by the app or by SQL below.
    const sqlKinds = enqueuedKindsInMigrations().map((f) => f.kind);
    const used = new Set([...found.map((f) => constants[f.kind] ?? f.kind), ...sqlKinds]);
    expect(ALL_KINDS.filter((k) => !used.has(k))).toEqual([]);
  });

  it("has a handler for every kind the database functions and triggers enqueue", () => {
    const found = enqueuedKindsInMigrations();
    expect(found.map((f) => f.kind)).toEqual(expect.arrayContaining(["slack_membership_sync", "slack_usergroup_sync", "booking_reassign", "webhook_dispatch"]));
    expect(found.filter((f) => !(f.kind in jobHandlers))).toEqual([]);
  });
});
