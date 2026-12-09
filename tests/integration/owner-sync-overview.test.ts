import type React from "react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { leadJob, ownerSyncBooking, ownerSyncJob } from "../helpers/owner-sync-fixtures";
import { withUser, type Sql } from "@/server/db/client";
import { sha256Hex } from "@/server/crypto/random";
import { loadSalesforceLaneCounts } from "@/server/ui/overview";

/** The Admin overview for the Salesforce lane kinds (spec 3.3 and section 7). */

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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams(),
}));

const { renderToReadableStream } = await import("react-dom/server");
const { default: AdminPage } = await import("@/app/(app)/admin/(admin-only)/page");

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

async function render(el: React.ReactNode): Promise<string> {
  const stream = await renderToReadableStream(el);
  await stream.allReady;
  // Without the markers React puts between adjacent text nodes.
  return (await new Response(stream).text()).replace(/<!-- -->/g, "");
}

/** A dead and a failed owner sync job, a dead lead job, and two owner changes n8n did not apply. */
async function seed() {
  const f = await ownerSyncBooking(sql);
  await leadJob(sql, f.bookingId, "dead");
  const [dead, failed, skipA, skipB, applied] = await Promise.all(Array.from({ length: 5 }, () => ownerSyncJob(sql, f.bookingId)));
  await sql`update app.jobs set status = 'dead', last_error = 'n8n change_owner failed: invalid leadId' where id = ${dead}`;
  await sql`update app.jobs set status = 'failed' where id = ${failed}`;
  for (const [id, reason] of [
    [skipA, "owner_changed_elsewhere"],
    [skipB, "owner_not_found"],
  ]) {
    await sql`update app.jobs set status = 'succeeded', result = ${sql.json({ trigger: "swap", status: "skipped", reason })} where id = ${id}`;
  }
  await sql`update app.jobs set status = 'succeeded', result = ${sql.json({ trigger: "swap", status: "updated", reason: null })} where id = ${applied}`;
  await sql`
    insert into app.jobs (kind, payload, booking_id, status, idempotency_key)
    values ('sf_rep_no_show_task', ${sql.json({ bookingId: f.bookingId, noShowId: f.bookingId, action: "create" })}, ${f.bookingId}, 'dead', 'task-1')
  `;
  return f;
}

describe("loadSalesforceLaneCounts", () => {
  it("counts the dead and failed jobs of the new lane kinds and the owner changes not applied", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await seed();
    expect(await withUser(admin.id, (tx) => loadSalesforceLaneCounts(tx))).toEqual({
      deadLaneJobs: 2,
      failedLaneJobs: 1,
      ownerNotApplied: 2,
    });
  });
});

describe("Admin overview", () => {
  it("shows the lane counts, the owner changes not applied and a paused breaker", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await seed();
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() + interval '4 minutes')`;
    await signIn(admin.id);
    const html = await render(await AdminPage());
    expect(html).toContain("Dead owner sync and no-show jobs");
    expect(html).toContain("Salesforce owner changes not applied, last 7 days");
    expect(html).toContain('href="/admin/salesforce/jobs?kind=sf_lead_owner_sync"');
    expect(html).toContain("Salesforce jobs paused until");
    expect(html).toContain("Lead Actions jobs (owner sync and rep no-shows)");
    // Dead jobs by kind use readable names.
    expect(html).toContain("Owner sync: 1");
    expect(html).toContain("Rep no-show Task: 1");
    // The existing lead card stays.
    expect(html).toContain("Dead Salesforce lead jobs");
  });

  it("says nothing about pauses while the breakers are closed", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 2, null)`;
    await signIn(admin.id);
    expect(await render(await AdminPage())).not.toContain("paused until");
  });

  it("is for admins only", async () => {
    const manager = await makeUser(sql, { role: "manager" });
    await signIn(manager.id);
    await expect(AdminPage()).rejects.toThrow("redirect:/dashboard?error=forbidden");
  });
});
