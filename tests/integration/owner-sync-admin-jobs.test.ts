import type React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DateTime } from "luxon";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { leadJob, ownerSyncBooking, ownerSyncJob } from "../helpers/owner-sync-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { ForbiddenError, listSfJobs, ownerChangesNotApplied, sfJobCounts } from "@/server/salesforce/admin";

/**
 * Admin > Salesforce jobs for every lane kind (spec section 7, 3.3): listing, counts, single
 * and bulk retry, and the page.
 */

const req = vi.hoisted(() => ({ token: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (req.token && name === "btc_session" ? { name, value: req.token } : undefined),
    set: () => undefined,
    delete: () => undefined,
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  },
  usePathname: () => "/admin/salesforce/jobs",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));

const { renderToReadableStream } = await import("react-dom/server");
const { default: JobsPage } = await import("@/app/(app)/admin/(admin-only)/salesforce/jobs/page");
const { retrySfJobAction, retrySfJobsBulkAction } = await import("@/app/(app)/admin/_actions/salesforce");

const IDLE = { status: "idle" } as never;

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  req.token = undefined;
});

async function signIn(userId: string): Promise<void> {
  const token = `test-session-${userId}-${Math.random()}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  req.token = token;
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

async function render(el: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(el);
  await stream.allReady;
  return new Response(stream).text();
}

async function setJob(id: string, status: string, result: Record<string, unknown> | null = null, updatedAt?: Date) {
  await sql`update app.jobs set status = ${status}, result = ${result ? sql.json(result as never) : null} where id = ${id}`;
  if (updatedAt) {
    // Without the triggers, which would set updated_at to now().
    await sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update app.jobs set updated_at = ${updatedAt} where id = ${id}`;
    });
  }
}

const skipped = (reason: string) => ({ trigger: "swap", requestId: "r", status: "skipped", reason, taskMoved: 0 });

describe("listSfJobs", () => {
  it("lists the jobs of every lane kind, filtered by kind, status and booking, with their attempts", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const other = await ownerSyncBooking(sql);
    const lead = await leadJob(sql, f.bookingId, "dead", { createdAt: new Date(Date.now() - 60_000) });
    const owner = await ownerSyncJob(sql, f.bookingId);
    await setJob(owner, "succeeded", skipped("hot_lead"));
    const otherOwner = await ownerSyncJob(sql, other.bookingId);
    await sql`insert into app.job_attempts (job_id, attempt_no, response_code, error) values (${owner}, 1, 200, null)`;
    await sql`
      insert into app.jobs (kind, payload, booking_id, status, idempotency_key)
      values ('rep_no_show_check', ${sql.json({ bookingId: f.bookingId, attempt: 1 })}, ${f.bookingId}, 'failed', 'check-1')
    `;
    await sql`insert into app.jobs (kind, payload, booking_id) values ('email_send', ${sql.json({ bookingId: f.bookingId })}, ${f.bookingId})`;

    const all = await listSfJobs(admin, {});
    expect(all.map((j) => j.kind).sort()).toEqual(["rep_no_show_check", "sf_lead_create", "sf_lead_owner_sync", "sf_lead_owner_sync"]);
    const ownerJobs = await listSfJobs(admin, { kind: ["sf_lead_owner_sync"], bookingId: f.bookingId });
    expect(ownerJobs).toHaveLength(1);
    expect(ownerJobs[0]).toMatchObject({
      id: owner,
      kind: "sf_lead_owner_sync",
      bookingId: f.bookingId,
      eventTypeId: f.eventTypeId,
      status: "succeeded",
      trigger: "swap",
      result: skipped("hot_lead"),
      attemptLog: [expect.objectContaining({ attemptNo: 1, responseCode: 200 })],
    });
    expect((await listSfJobs(admin, { status: ["dead"] })).map((j) => j.id)).toEqual([lead]);
    expect((await listSfJobs(admin, { kind: ["sf_lead_owner_sync"] })).map((j) => j.id).sort()).toEqual([owner, otherOwner].sort());
  });

  it("is for admins only", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    const f = await ownerSyncBooking(sql);
    await ownerSyncJob(sql, f.bookingId);
    await expect(listSfJobs(manager, {})).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listSfJobs(f.host, {})).rejects.toBeInstanceOf(ForbiddenError);
    // The view follows the jobs' row-level security.
    expect(await withUser(manager.id, (tx) => tx`select * from app.sf_jobs`)).toHaveLength(0);
  });
});

describe("Salesforce job counts", () => {
  it("counts dead, failed and waiting jobs per kind", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    await leadJob(sql, f.bookingId, "dead");
    await leadJob(sql, f.bookingId, "failed");
    const a = await ownerSyncJob(sql, f.bookingId);
    const b = await ownerSyncJob(sql, f.bookingId);
    await ownerSyncJob(sql, f.bookingId);
    await setJob(a, "dead");
    await setJob(b, "failed");
    const counts = await sfJobCounts(admin);
    expect(counts.byKind).toEqual([
      { kind: "sf_lead_create", dead: 1, failed: 1, waiting: 0 },
      { kind: "sf_lead_owner_sync", dead: 1, failed: 1, waiting: 1 },
      { kind: "rep_no_show_check", dead: 0, failed: 0, waiting: 0 },
      { kind: "rep_no_show_followup", dead: 0, failed: 0, waiting: 0 },
      { kind: "sf_rep_no_show_task", dead: 0, failed: 0, waiting: 0 },
    ]);
    await expect(sfJobCounts(f.host)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("counts owner changes Salesforce did not apply in the last 7 days, by reason", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const jobs = await Promise.all(Array.from({ length: 6 }, () => ownerSyncJob(sql, f.bookingId)));
    await setJob(jobs[0], "succeeded", skipped("owner_changed_elsewhere"));
    await setJob(jobs[1], "succeeded", skipped("owner_changed_elsewhere"));
    await setJob(jobs[2], "succeeded", skipped("hot_lead"));
    // Older than 7 days, a run-time skip and an applied change are not counted.
    await setJob(jobs[3], "succeeded", skipped("parking_owner"), new Date(Date.now() - 8 * 86_400_000));
    await setJob(jobs[4], "succeeded", skipped("superseded"));
    await setJob(jobs[5], "succeeded", { trigger: "swap", status: "updated", reason: null });

    const n = await withUser(admin.id, (tx) => ownerChangesNotApplied(tx));
    expect(n).toEqual({
      total: 3,
      byReason: [
        { reason: "owner_changed_elsewhere", count: 2 },
        { reason: "hot_lead", count: 1 },
      ],
    });
    expect((await sfJobCounts(admin)).ownerNotApplied).toEqual(n);
  });
});

async function job(id: string) {
  const [j] = await sql<{ status: string; max_attempts: number }[]>`select status::text as status, max_attempts from app.jobs where id = ${id}`;
  return j;
}

describe("retrySfJobAction", () => {
  it("retries a dead job of a new kind and audits it", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const id = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set status = 'dead', attempts = 8 where id = ${id}`;
    await signIn(admin.id);
    expect(await retrySfJobAction(IDLE, form({ jobId: id }))).toMatchObject({
      status: "success",
      message: "Job queued for retry. It now has up to 8 more attempts.",
    });
    expect(await job(id)).toEqual({ status: "pending", max_attempts: 16 });
    const [audit] = await sql<{ action: string; entity_type: string; ip_hash: string | null }[]>`
      select action, entity_type, ip_hash from app.audit_log where entity_id = ${id}
    `;
    expect(audit).toMatchObject({ action: "sf_job.retry", entity_type: "sf_job" });
    expect(audit.ip_hash).toBeTruthy();
  });

  it("explains a refusal", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const id = await ownerSyncJob(sql, f.bookingId);
    await sql`update app.jobs set status = 'dead' where id = ${id}`;
    await sql`update app.bookings set status = 'cancelled' where id = ${f.bookingId}`;
    await signIn(admin.id);
    expect(await retrySfJobAction(IDLE, form({ jobId: id }))).toMatchObject({
      status: "error",
      message: "The booking is no longer live; use Re-sync Salesforce owner on a live booking.",
    });
    expect((await job(id)).status).toBe("dead");
  });

  it("keeps the lead job retry for sf_lead_create", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const id = await leadJob(sql, f.bookingId, "dead");
    await signIn(admin.id);
    expect(await retrySfJobAction(IDLE, form({ jobId: id }))).toMatchObject({ status: "success" });
    const [audit] = await sql<{ action: string }[]>`select action from app.audit_log where entity_id = ${id}`;
    expect(audit.action).toBe("sf_lead_job.retry");
  });
});

describe("retrySfJobsBulkAction", () => {
  it("retries the dead jobs of one kind in a date range, applying each job's refusals", async () => {
    const admin = await makeUser(sql, { role: "admin", timezone: "America/New_York" });
    const live = await ownerSyncBooking(sql);
    const gone = await ownerSyncBooking(sql);
    const a = await ownerSyncJob(sql, live.bookingId);
    const b = await ownerSyncJob(sql, gone.bookingId);
    await sql`update app.jobs set status = 'dead' where id in (${a}, ${b})`;
    await sql`update app.bookings set status = 'cancelled' where id = ${gone.bookingId}`;
    await signIn(admin.id);
    const today = DateTime.now().setZone("America/New_York").toISODate()!;
    expect(await retrySfJobsBulkAction(IDLE, form({ kind: "sf_lead_owner_sync", from: today, to: today }))).toMatchObject({
      status: "success",
      message: "1 job queued for retry. 1 job could not be retried (for example, its booking is no longer live).",
    });
    expect((await job(a)).status).toBe("pending");
    expect((await job(b)).status).toBe("dead");
    const [audit] = await sql<{ after: Record<string, unknown> }[]>`select after from app.audit_log where action = 'sf_job.retry_bulk'`;
    expect(audit.after).toMatchObject({ kind: "sf_lead_owner_sync", retried: 1, refused: 1 });
  });

  it("checks the kind and the range", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    expect(await retrySfJobsBulkAction(IDLE, form({ kind: "email_send", from: "2026-12-01", to: "2026-12-02" }))).toMatchObject({
      status: "error",
      fieldErrors: { kind: "Choose a Salesforce job kind." },
    });
    expect(await retrySfJobsBulkAction(IDLE, form({ kind: "sf_lead_owner_sync", from: "2026-12-05", to: "2026-12-01" }))).toMatchObject({
      status: "error",
      fieldErrors: { to: "The end date must be on or after the start date." },
    });
    expect(await retrySfJobsBulkAction(IDLE, form({ kind: "sf_lead_owner_sync", from: "", to: "2026-12-01" }))).toMatchObject({
      status: "error",
      fieldErrors: { from: "Choose a start date." },
    });
  });

  it("is refused for anyone but an admin", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    await signIn(manager.id);
    await expect(retrySfJobsBulkAction(IDLE, form({ kind: "sf_lead_owner_sync", from: "2026-12-01", to: "2026-12-02" }))).rejects.toThrow(
      "redirect:/dashboard?error=forbidden",
    );
    await expect(retrySfJobAction(IDLE, form({ jobId: "6f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10" }))).rejects.toThrow("redirect:/dashboard?error=forbidden");
  });
});

describe("Admin > Salesforce jobs page", () => {
  it("shows every kind with its result lines, the counts and a paused breaker", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const f = await ownerSyncBooking(sql);
    const id = await ownerSyncJob(sql, f.bookingId);
    await setJob(id, "succeeded", skipped("hot_lead"));
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() + interval '4 minutes')`;
    await signIn(admin.id);

    const html = await render(await JobsPage({ searchParams: Promise.resolve({}) }));
    expect(html).toContain("Owner sync");
    expect(html).toContain("Skipped: The Lead is a Hot Lead (hot_lead)");
    expect(html).toContain("Salesforce owner changes not applied, last 7 days: 1");
    expect(html).toContain("Lead Actions jobs (owner sync and rep no-shows) are paused until");
    expect(html).toContain("Retry dead jobs in bulk");

    const filtered = await render(await JobsPage({ searchParams: Promise.resolve({ kind: "sf_lead_create" }) }));
    expect(filtered).not.toContain("Skipped: The Lead is a Hot Lead");
  });
});
