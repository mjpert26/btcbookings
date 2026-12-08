# Launch APIs, Package A: Foundations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lay every foundation the launch APIs packages B to K build on in parallel: all database migrations (with RLS tests), the launch switches, the job kinds with their enqueue helpers and handler stubs, the Salesforce job lane with its circuit breakers and cron route, the n8n Lead Actions contract and client, the Salesforce job retry service, audit actions and labels, webhook event constants, the booking API fields and filters, and the registration points (MCP tools, OpenAPI paths, booking page slots, Slack templates, the swap service stub) that let each later package edit only its own files.

**Architecture:** Eight additive migrations (one more than the spec lists: the settings key check) create the tables, columns, SECURITY DEFINER functions, triggers and views of spec section 13. Shared pure modules in `src/lib` (Salesforce Ids, host swap types, no-show rules, reason codes) and server modules (switches, enqueue helpers, Lead Actions client, lane, retry service) implement the contracts fixed in `00-overview.md`. Where several packages would otherwise edit one file (the MCP tool list, the OpenAPI document, the booking page, the Slack DM dispatcher, the job registry), this package adds one module per package that the shared file imports, with an empty or stub body the owning package replaces.

**Tech Stack:** Next.js 16 App Router, React 19, Postgres 16 via `postgres` (porsager) with RLS in schema `app`, Zod 4, Luxon, Vitest (unit and integration projects), Playwright (internal e2e suite).

## Global Constraints

Everything in `00-overview.md` (Global Constraints, build resources, Shared contracts, File ownership) applies to every task here. In particular:

- Spec: `docs/superpowers/specs/2026-12-08-launch-apis-design.md` (approved 2026-12-08, revision 3). Contracts: `docs/superpowers/plans/2026-12-08-launch-apis/00-overview.md`.
- Package A builds directly on branch `launch-apis` in `/home/user/btcbookings/.claude/worktrees/launch-apis`. Integration database: `btc_test_wp_a`. Internal e2e: port `3101`, database `btc_e2e_wp_a`. Postgres 16 on `127.0.0.1:54329`, user `postgres`, no password (`/home/user/btcbookings/scripts/local-db.sh start` if it is down). Never use `btc_scheduler_test`, `btc_scheduler` or `DATABASE_URL` from the environment: every test command below starts with `env -u DATABASE_URL`.
- Migrations are additive and applied in file-name order; never edit one that is applied to Supabase. Every new table: `enable row level security`, then exactly the grants and policies of the spec. Write `app.table_name` everywhere.
- The REST API and MCP stay admin-only (`apiRoute()`, `canUseIntegrations`). Nothing in this package exposes Salesforce Ids, emails of non-assigned members, weights, tiers or internal flags on public pages, manage pages, invitee emails or webhooks.
- Admin changes call `writeAudit()` (or `writeBookingAudit()` / `writeAdminOnlyAudit()`) in the same transaction. Side effects go through `app.jobs` (`enqueue()` in the transaction).
- Code comments and docs: plain, professional, concise. Internal UI is English only.
- Never push, deploy, or touch production (Supabase, Vercel, n8n, Salesforce, Slack, email). No MCP tools. Local commands only.
- `pnpm typecheck` and `pnpm lint` pass at the end of every task that touches code.
- Commit messages: plain professional English, never name an AI model, and end with exactly these two lines:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
  ```

**Plan dry run (2026-12-08):** every file and change in Tasks A2 to A13 was applied to a scratch checkout of 17a9cef. With all of it applied, all migrations applied from zero, `pnpm typecheck` and `pnpm lint` passed, the full unit suite passed (78 files, 945 tests; 70 files and 899 tests before) and the full integration suite passed (73 files, 933 tests, including every existing test file). The internal e2e suite was not run in the dry run; Task A14 runs it.

**How to apply the code below.** New files are given in full. Changes to existing files are given as unified diffs against 17a9cef, generated from the dry run: apply each exactly (by hand, or save it to a file and run `git apply <file>`). Nothing else in those files changes.

---

## Task A1: Baseline

**Files:** none.

**Interfaces:**
- Consumes: the worktree at `launch-apis` (17a9cef plus the plan commits).
- Produces: a known-good baseline and the database `btc_test_wp_a`.

- [ ] **Step 1: Check the worktree and Postgres**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git status --short && git log --oneline -1
pg_isready -h 127.0.0.1 -p 54329 || /home/user/btcbookings/scripts/local-db.sh start
pnpm install --frozen-lockfile --prefer-offline
```

Expected: a clean tree on `launch-apis`, `127.0.0.1:54329 - accepting connections`.

- [ ] **Step 2: Baseline checks**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
pnpm typecheck && pnpm lint
env -u DATABASE_URL npx vitest run --project unit
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/rls.test.ts
```

Expected: typecheck and lint pass; the unit suite passes; `rls.test.ts` passes (the integration global setup creates `btc_test_wp_a` from the migrations). Record the unit test count for Task A14.

---
## Task A2: Salesforce Id helpers (`src/lib/salesforce-id.ts`)

**Files:**
- Create: `src/lib/salesforce-id.ts`
- Modify: `src/server/sync/diff.ts` (move `toSalesforceId18` out, re-export it)
- Test: `tests/unit/salesforce-id.test.ts`

**Interfaces:**
- Consumes: nothing new.
- Produces (see the overview, contract C1): `SALESFORCE_ID_PREFIX`, `type SalesforceIdPrefix`, `toSalesforceId18(id: string): string`, `normalizeSalesforceId(raw: unknown, prefix): string | null`, `isSalesforceId18(value, prefix): value is string`, `salesforceIdPattern(prefix): RegExp`, `salesforceIdSchema(prefix, message?)` (Zod string, output 18 characters). `src/server/sync/diff.ts` keeps exporting `toSalesforceId18`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/salesforce-id.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  isSalesforceId18,
  normalizeSalesforceId,
  salesforceIdPattern,
  salesforceIdSchema,
  SALESFORCE_ID_PREFIX,
  toSalesforceId18,
} from "@/lib/salesforce-id";
import { toSalesforceId18 as fromSyncDiff } from "@/server/sync/diff";

describe("toSalesforceId18", () => {
  it("adds the case checksum to a 15-character Id", () => {
    expect(toSalesforceId18("00Q5e00000AbCdE")).toBe("00Q5e00000AbCdEEAV");
    expect(toSalesforceId18("00QVy00000TestA")).toBe("00QVy00000TestAMAR");
    expect(toSalesforceId18("005Vy00000TpHNt")).toBe("005Vy00000TpHNtIAN");
  });

  it("recomputes the checksum of an 18-character Id", () => {
    expect(toSalesforceId18("00Q5e00000AbCdEXXX")).toBe("00Q5e00000AbCdEEAV");
  });

  it("refuses other lengths", () => {
    expect(() => toSalesforceId18("00Q5e")).toThrow(/length/);
  });

  it("is still exported from the queue sync module", () => {
    expect(fromSyncDiff).toBe(toSalesforceId18);
  });
});

describe("normalizeSalesforceId", () => {
  it("normalizes 15 and 18 characters with the right prefix", () => {
    expect(normalizeSalesforceId("00Q5e00000AbCdE", SALESFORCE_ID_PREFIX.lead)).toBe("00Q5e00000AbCdEEAV");
    expect(normalizeSalesforceId(" 00Q5e00000AbCdEEAV ", "00Q")).toBe("00Q5e00000AbCdEEAV");
    // The checksum is compared without regard to case.
    expect(normalizeSalesforceId("00Q5e00000AbCdEeav", "00Q")).toBe("00Q5e00000AbCdEEAV");
    expect(normalizeSalesforceId("005Vy00000TpHNt", SALESFORCE_ID_PREFIX.user)).toBe("005Vy00000TpHNtIAN");
  });

  it("refuses a wrong checksum, a wrong prefix, bad characters and non-strings", () => {
    expect(normalizeSalesforceId("00Q5e00000AbCdEAAA", "00Q")).toBeNull();
    expect(normalizeSalesforceId("0015e00000AbCdEEAV", "00Q")).toBeNull();
    expect(normalizeSalesforceId("00Q5e00000AbCd!", "00Q")).toBeNull();
    expect(normalizeSalesforceId("00Q5e00000AbCd", "00Q")).toBeNull();
    expect(normalizeSalesforceId(42, "00Q")).toBeNull();
    expect(normalizeSalesforceId(null, "00Q")).toBeNull();
  });

  it("isSalesforceId18 accepts only stored (18-character) Ids", () => {
    expect(isSalesforceId18("00Q5e00000AbCdEEAV", "00Q")).toBe(true);
    expect(isSalesforceId18("00Q5e00000AbCdE", "00Q")).toBe(false);
    expect(isSalesforceId18("00Q5e00000AbCdEeav", "00Q")).toBe(false);
  });

  it("builds the input pattern per prefix", () => {
    expect(salesforceIdPattern("00T").test("00THp00000xYzAb")).toBe(true);
    expect(salesforceIdPattern("00T").test("00Q5e00000AbCdE")).toBe(false);
  });
});

describe("salesforceIdSchema", () => {
  const schema = salesforceIdSchema("00Q");

  it("outputs the 18-character form", () => {
    expect(schema.parse("00Q5e00000AbCdE")).toBe("00Q5e00000AbCdEEAV");
    expect(schema.parse("00Q5e00000AbCdEEAV")).toBe("00Q5e00000AbCdEEAV");
  });

  it("refuses a bad checksum and a wrong prefix with the message", () => {
    const bad = schema.safeParse("00Q5e00000AbCdEAAA");
    expect(bad.success).toBe(false);
    expect(bad.error?.issues[0]?.message).toMatch(/starts with 00Q/);
    expect(schema.safeParse("00Tbad").success).toBe(false);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/salesforce-id.test.ts`
Expected: FAIL, `Failed to resolve import "@/lib/salesforce-id"`.

- [ ] **Step 3: Implement**

Create `src/lib/salesforce-id.ts`:

```ts
import { z } from "zod";

/**
 * Salesforce record Ids. A 15-character Id is case-sensitive; the 18-character form adds a
 * 3-character checksum of the letter case, so it is safe to compare case-insensitively. The
 * app stores 18-character Ids. Pure functions, safe in client and server code.
 */

/** Key prefixes of the objects the app stores Ids of. */
export const SALESFORCE_ID_PREFIX = { lead: "00Q", user: "005", task: "00T", queue: "00G" } as const;
export type SalesforceIdPrefix = (typeof SALESFORCE_ID_PREFIX)[keyof typeof SALESFORCE_ID_PREFIX];

const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
const ID_SHAPE = /^[A-Za-z0-9]{15}([A-Za-z0-9]{3})?$/;

/**
 * Converts a 15-character Salesforce id to its 18-character case-insensitive form.
 * 18-character ids are returned with the checksum suffix recomputed from the first 15.
 */
export function toSalesforceId18(id: string): string {
  if (id.length !== 15 && id.length !== 18) throw new Error("invalid Salesforce id length");
  const base = id.slice(0, 15);
  let suffix = "";
  for (let block = 0; block < 3; block++) {
    let flags = 0;
    for (let i = 0; i < 5; i++) {
      const ch = base.charAt(block * 5 + i);
      if (ch >= "A" && ch <= "Z") flags |= 1 << i;
    }
    suffix += ID_CHARS.charAt(flags);
  }
  return base + suffix;
}

/**
 * The 18-character form of `raw` when it is a 15- or 18-character Id with the given prefix and,
 * for 18 characters, a correct checksum (compared without regard to case). Surrounding spaces
 * are ignored. Returns null otherwise.
 */
export function normalizeSalesforceId(raw: unknown, prefix: SalesforceIdPrefix): string | null {
  if (typeof raw !== "string") return null;
  const id = raw.trim();
  if (!ID_SHAPE.test(id) || !id.startsWith(prefix)) return null;
  const id18 = toSalesforceId18(id);
  if (id.length === 18 && id.slice(15).toUpperCase() !== id18.slice(15)) return null;
  return id18;
}

/** True when `value` is an 18-character Id with the given prefix and a correct checksum. */
export function isSalesforceId18(value: unknown, prefix: SalesforceIdPrefix): value is string {
  return typeof value === "string" && value.length === 18 && normalizeSalesforceId(value, prefix) === value;
}

/** Input pattern of a 15- or 18-character Id with the given prefix (for forms and OpenAPI). */
export function salesforceIdPattern(prefix: SalesforceIdPrefix): RegExp {
  return new RegExp(`^${prefix}[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$`);
}

/**
 * A Zod string that accepts a 15- or 18-character Id with the given prefix and outputs the
 * 18-character form. An 18-character value with a wrong checksum is refused.
 */
export function salesforceIdSchema(prefix: SalesforceIdPrefix, message = `Use a Salesforce Id that starts with ${prefix} (15 or 18 characters).`) {
  return z
    .string()
    .trim()
    .regex(salesforceIdPattern(prefix), message)
    .transform((value, ctx) => {
      const id = normalizeSalesforceId(value, prefix);
      if (!id) {
        ctx.addIssue({ code: "custom", message });
        return z.NEVER;
      }
      return id;
    });
}
```

Modify `src/server/sync/diff.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/sync/diff.ts
+++ b/src/server/sync/diff.ts
@@ -5,6 +5,8 @@
  * match the snapshot emails, then calls `diffTeamSnapshot`. `apply.ts` writes the result.
  */
 
+import { toSalesforceId18 } from "@/lib/salesforce-id";
+
 export type MemberStatus = "active" | "paused" | "pending_onboarding";
 export type MemberOrigin = "queue" | "manual";
 export type MembershipSource = "manual" | "salesforce_queue" | "queue_plus_manual";
@@ -302,27 +304,10 @@ export function diffPushChange(input: PushChangeInput): MemberChange | null {
   };
 }
 
-const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
 export const QUEUE_ID_PATTERN = /^00G[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
 
-/**
- * Converts a 15-character Salesforce id to its 18-character case-insensitive form.
- * 18-character ids are returned with the checksum suffix recomputed from the first 15.
- */
-export function toSalesforceId18(id: string): string {
-  if (id.length !== 15 && id.length !== 18) throw new Error("invalid Salesforce id length");
-  const base = id.slice(0, 15);
-  let suffix = "";
-  for (let block = 0; block < 3; block++) {
-    let flags = 0;
-    for (let i = 0; i < 5; i++) {
-      const ch = base.charAt(block * 5 + i);
-      if (ch >= "A" && ch <= "Z") flags |= 1 << i;
-    }
-    suffix += ID_CHARS.charAt(flags);
-  }
-  return base + suffix;
-}
+// Moved to src/lib/salesforce-id.ts; re-exported for the queue sync callers.
+export { toSalesforceId18 };
 
 /** Validates and normalizes a queue (Group) id to 18 characters. Returns null when invalid. */
 export function normalizeQueueId(raw: string): string | null {
```

- [ ] **Step 4: Run the tests**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/salesforce-id.test.ts tests/unit/sync-diff.test.ts tests/unit/n8n-queue-poller-workflow.test.ts`
Expected: PASS (salesforce-id 10 tests, sync-diff 26 tests, and the queue poller tests).

- [ ] **Step 5: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/lib/salesforce-id.ts \
  src/server/sync/diff.ts \
  tests/unit/salesforce-id.test.ts
git commit -F - <<'EOF'
Add Salesforce Id helpers in src/lib/salesforce-id.ts

Move toSalesforceId18 out of the queue sync diff and add normalization, checksum
validation and a Zod schema that outputs 18-character Ids, shared by the launch APIs.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A3: Migrations for the Lead link, host swap and the cancel guard

**Files:**
- Create: `supabase/migrations/20261209120000_sf_lead_link.sql`, `supabase/migrations/20261209120100_host_swap.sql`, `supabase/migrations/20261209120200_cancel_after_start.sql`
- Test: `tests/integration/launch-schema.test.ts`

**Interfaces:**
- Consumes: existing `app.is_admin()`, `app.is_manager()`, `app.can_read_booking()`, `app.try_uuid()`, `app.retry_sf_lead_job()`.
- Produces (overview, contract C2): columns `app.bookings.sf_lead_id_requested`, `app.bookings.sf_lead_matched_by`, `app.event_type_sf_settings.sync_owner_on_host_change`, `app.booking_hosts.assigned_at`, `app.booking_hosts.assignment`; table `app.salesforce_user_links`; indexes `bookings_sf_lead_id_idx`, `bookings_sf_lead_id_requested_idx`; functions `app.swap_host_role(uuid, uuid, uuid)` (service only), `app.can_swap_booking_host(uuid, uuid)`, `app.can_swap_booking_host(uuid)`, `app.outlook_delete_superseded(uuid, uuid, text)`; role-aware `app.retry_dead_job` and `app.booking_outlook_delete_failures`; trigger `bookings_guard_cancel_after_start` (`app.guard_cancel_after_start()`); `audit_log_select` limits `booking_swap` entries to admins.

Notes:
- `create index if not exists` is used because the integration setup applies each file as one multi-statement query (an implicit transaction, where `create index concurrently` is not allowed). The runbook (package K) builds the two indexes by hand with `create index concurrently if not exists` after the column adds and before applying the file in production; the statements here are then no-ops.
- The cancel guard is the one intended non-additive change (spec 18.3). The full integration suite passed with it in the dry run: no existing test cancels a started booking as a host.

- [ ] **Step 1: Write the failing test**

Create `tests/integration/launch-schema.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";

/**
 * Launch APIs schema, migrations 20261209120000 (Lead link), 20261209120100 (host swap) and
 * 20261209120200 (cancel after the start): columns, grants, row-level security, the swap
 * permission functions, the role-aware Outlook delete check, the cancel guard and the
 * admin-only booking_swap audit entries.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const HOUR = 3_600_000;
const future = (h = 48) => new Date(Date.now() + h * HOUR);
const past = (h: number) => new Date(Date.now() - h * HOUR);

async function teamWorld() {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const teamAdmin = await makeUser(sql);
  const host = await makeUser(sql);
  const member = await makeUser(sql);
  const outsider = await makeUser(sql);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  for (const u of [host, member]) {
    await sql`insert into app.team_members (team_id, user_id, email, status) values (${teamId}, ${u.id}, ${u.email}, 'active')`;
  }
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start: future(), end: future(48.5) });
  return { admin, manager, teamAdmin, host, member, outsider, teamId, eventTypeId, bookingId };
}

describe("Salesforce Lead link columns and user links", () => {
  it("lets app_user read the new booking columns and checks their values", async () => {
    const { host, bookingId } = await teamWorld();
    await sql`update app.bookings set sf_lead_id_requested = '00Q5e00000AbCdEEAV', sf_lead_matched_by = 'lead_id' where id = ${bookingId}`;
    const rows = await withUser(host.id, (tx) => tx`select sf_lead_id_requested, sf_lead_matched_by from app.bookings where id = ${bookingId}`);
    expect(rows).toEqual([{ sf_lead_id_requested: "00Q5e00000AbCdEEAV", sf_lead_matched_by: "lead_id" }]);
    await expect(sql`update app.bookings set sf_lead_id_requested = '00Q5e00000AbCdE' where id = ${bookingId}`).rejects.toThrow(/sf_lead_id_requested_check/);
    await expect(sql`update app.bookings set sf_lead_id_requested = '0015e00000AbCdEEAV' where id = ${bookingId}`).rejects.toThrow(/sf_lead_id_requested_check/);
    await expect(sql`update app.bookings set sf_lead_matched_by = 'phone' where id = ${bookingId}`).rejects.toThrow(/sf_lead_matched_by_check/);
  });

  it("keeps sync_owner_on_host_change off by default and admin-only", async () => {
    const { admin, host, eventTypeId } = await teamWorld();
    await sql`insert into app.event_type_sf_settings (event_type_id) values (${eventTypeId})`;
    const [row] = await sql`select sync_owner_on_host_change from app.event_type_sf_settings where event_type_id = ${eventTypeId}`;
    expect(row.sync_owner_on_host_change).toBe(false);
    expect(await withUser(host.id, (tx) => tx`select sync_owner_on_host_change from app.event_type_sf_settings`)).toHaveLength(0);
    const updated = await withUser(admin.id, (tx) => tx`update app.event_type_sf_settings set sync_owner_on_host_change = true returning event_type_id`);
    expect(updated).toHaveLength(1);
  });

  it("restricts Salesforce user links to admins", async () => {
    const { admin, manager, host } = await teamWorld();
    await withUser(admin.id, (tx) => tx`insert into app.salesforce_user_links (user_id, sf_user_id, set_by) values (${host.id}, '005Vy00000TpHNtIAN', ${admin.id})`);
    expect(await withUser(admin.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(1);
    expect(await withUser(manager.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(0);
    expect(await withUser(host.id, (tx) => tx`select user_id from app.salesforce_user_links`)).toHaveLength(0);
    await expect(
      withUser(host.id, (tx) => tx`insert into app.salesforce_user_links (user_id, sf_user_id) values (${host.id}, '005Vy00000a8wLRIAY')`),
    ).rejects.toThrow(/row-level security/);
    await expect(sql`insert into app.salesforce_user_links (user_id, sf_user_id) values (${manager.id}, '005Vy00000a8wLR')`).rejects.toThrow(/sf_user_id_check/);
  });
});

describe("host swap permission", () => {
  async function role(actor: string, bookingId: string, to: string): Promise<string | null> {
    const [r] = await sql<{ role: string | null }[]>`select app.swap_host_role(${actor}, ${bookingId}, ${to}) as role`;
    return r.role;
  }

  it("answers admin, team_admin or null", async () => {
    const w = await teamWorld();
    expect(await role(w.admin.id, w.bookingId, w.outsider.id)).toBe("admin");
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBe("team_admin");
    // A team admin may only pick active members of the page's team.
    expect(await role(w.teamAdmin.id, w.bookingId, w.outsider.id)).toBeNull();
    await sql`update app.team_members set status = 'paused' where user_id = ${w.member.id}`;
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBeNull();
    // Managers, hosts and page members are not swap actors.
    expect(await role(w.manager.id, w.bookingId, w.member.id)).toBeNull();
    expect(await role(w.host.id, w.bookingId, w.member.id)).toBeNull();
  });

  it("refuses imported bookings, inactive targets and inactive actors", async () => {
    const w = await teamWorld();
    await sql`update app.users set is_active = false where id = ${w.outsider.id}`;
    expect(await role(w.admin.id, w.bookingId, w.outsider.id)).toBeNull();
    await sql`update app.users set is_active = false where id = ${w.teamAdmin.id}`;
    expect(await role(w.teamAdmin.id, w.bookingId, w.member.id)).toBeNull();
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    expect(await role(w.admin.id, w.bookingId, w.member.id)).toBeNull();
    expect(await role(w.admin.id, randomUUID(), w.member.id)).toBeNull();
  });

  it("is not executable by app_user; the session wrappers are", async () => {
    const w = await teamWorld();
    await expect(
      withUser(w.admin.id, (tx) => tx`select app.swap_host_role(${w.admin.id}, ${w.bookingId}, ${w.member.id})`),
    ).rejects.toThrow(/permission denied/);
    const asAdmin = await withUser(w.admin.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.member.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asAdmin).toEqual([{ ok: true, any: true }]);
    const asTeamAdmin = await withUser(w.teamAdmin.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.outsider.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asTeamAdmin).toEqual([{ ok: false, any: true }]);
    const asHost = await withUser(w.host.id, (tx) => tx`select app.can_swap_booking_host(${w.bookingId}, ${w.member.id}) as ok, app.can_swap_booking_host(${w.bookingId}) as any`);
    expect(asHost).toEqual([{ ok: false, any: false }]);
  });

  it("applies to the Spanish variant of a team page", async () => {
    const w = await teamWorld();
    const [variant] = await sql<{ id: string }[]>`
      insert into app.event_types (team_id, slug, name, language, parent_event_type_id, scheduling_mode)
      select team_id, slug, name || ' ES', 'es', id, scheduling_mode from app.event_types where id = ${w.eventTypeId}
      returning id
    `;
    const bookingId = await makeBooking(sql, { eventTypeId: variant.id, hosts: [{ userId: w.host.id }], start: future(72), end: future(72.5) });
    expect(await role(w.teamAdmin.id, bookingId, w.member.id)).toBe("team_admin");
  });
});

describe("booking_hosts assignment columns", () => {
  it("defaults assigned_at for new rows and checks assignment", async () => {
    const w = await teamWorld();
    const [row] = await sql<{ assigned_at: Date | null; assignment: string | null }[]>`
      select assigned_at, assignment from app.booking_hosts where booking_id = ${w.bookingId}
    `;
    expect(row.assignment).toBeNull();
    expect(Math.abs(row.assigned_at!.getTime() - Date.now())).toBeLessThan(60_000);
    await sql`update app.booking_hosts set assignment = 'swap_forced' where booking_id = ${w.bookingId}`;
    await expect(sql`update app.booking_hosts set assignment = 'manual' where booking_id = ${w.bookingId}`).rejects.toThrow(/booking_hosts_assignment_check/);
    const visible = await withUser(w.host.id, (tx) => tx`select assigned_at, assignment from app.booking_hosts where booking_id = ${w.bookingId}`);
    expect(visible).toHaveLength(1);
  });
});

describe("role-aware Outlook delete check", () => {
  it("skips a primary's delete only when they are again an active primary", async () => {
    const owner = await makeUser(sql);
    const other = await makeUser(sql);
    const et = await makeIndividualEventType(sql, owner.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: other.id }, { userId: owner.id, role: "collective" }], start: future(), end: future(48.5) });
    const check = async (role: string | null) => {
      const [r] = await sql<{ two: boolean; three: boolean }[]>`
        select app.outlook_delete_superseded(${bookingId}, ${owner.id}) as two,
               app.outlook_delete_superseded(${bookingId}, ${owner.id}, ${role}) as three
      `;
      return r;
    };
    // The former primary is back as a collective co-host: the old organizer event must go.
    expect(await check("primary")).toEqual({ two: true, three: false });
    expect(await check(null)).toEqual({ two: true, three: true });
    await sql`update app.booking_hosts set role = 'primary' where booking_id = ${bookingId} and user_id = ${owner.id}`;
    expect(await check("primary")).toEqual({ two: true, three: true });
  });

  it("lets an admin retry a dead primary delete for a host who is now a co-host", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const owner = await makeUser(sql);
    const et = await makeIndividualEventType(sql, owner.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: owner.id, role: "collective" }], start: future(), end: future(48.5) });
    const [job] = await sql<{ id: string }[]>`
      insert into app.jobs (kind, payload, booking_id, status, attempts, max_attempts)
      values ('graph_event_delete', ${sql.json({ bookingId, userId: owner.id, graphEventId: "evt-1", role: "primary" })}, ${bookingId}, 'dead', 14, 14)
      returning id
    `;
    const [r] = await withUser(admin.id, (tx) => tx<{ status: string }[]>`select status::text as status from app.retry_dead_job(${job.id}, 5)`);
    expect(r.status).toBe("pending");
    expect(await withUser(admin.id, (tx) => tx`select id from app.booking_outlook_delete_failures(${bookingId})`)).toHaveLength(0);
  });
});

describe("cancel after the start", () => {
  async function startedBooking() {
    const admin = await makeUser(sql, { role: "admin" });
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: past(1), end: past(0.5) });
    return { admin, host, bookingId };
  }
  const cancel = (bookingId: string, reason: string | null) => (tx: Parameters<Parameters<typeof withUser>[1]>[0]) =>
    tx`update app.bookings set status = 'cancelled', cancelled_by = 'host', cancelled_at = now(), cancel_reason = ${reason} where id = ${bookingId} returning id`;

  it("refuses hosts after the start, even with a reason", async () => {
    const { host, bookingId } = await startedBooking();
    await expect(withUser(host.id, cancel(bookingId, "Merchant asked"))).rejects.toMatchObject({ code: "42501" });
  });

  it("needs a reason of at least 3 characters from admins", async () => {
    const { admin, bookingId } = await startedBooking();
    await expect(withUser(admin.id, cancel(bookingId, " ok "))).rejects.toMatchObject({ code: "23514" });
    await expect(withUser(admin.id, cancel(bookingId, null))).rejects.toMatchObject({ code: "23514" });
    expect(await withUser(admin.id, cancel(bookingId, "Merchant called to cancel"))).toHaveLength(1);
  });

  it("leaves cancellations before the start and the service connection alone", async () => {
    const { host, bookingId } = await startedBooking();
    const et = (await sql<{ event_type_id: string }[]>`select event_type_id from app.bookings where id = ${bookingId}`)[0].event_type_id;
    const upcoming = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: future(), end: future(48.5) });
    expect(await withUser(host.id, cancel(upcoming, null))).toHaveLength(1);
    await sql`update app.bookings set status = 'cancelled', cancelled_by = 'system', cancelled_at = now() where id = ${bookingId}`;
    const [b] = await sql`select status::text as status from app.bookings where id = ${bookingId}`;
    expect(b.status).toBe("cancelled");
  });
});

describe("audit entries of booking swaps", () => {
  it("are readable by admins only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    await sql`insert into app.audit_log (actor_user_id, action, entity_type, entity_id, after, via)
              values (${admin.id}, 'booking_swap.detail', 'booking_swap', ${randomUUID()}, '{"reason":"Merchant asked"}', 'web'),
                     (${admin.id}, 'rep_no_show.recorded', 'rep_no_show', ${randomUUID()}, '{}', 'system')`;
    const actions = async (userId: string) =>
      (await withUser(userId, (tx) => tx<{ action: string }[]>`select action from app.audit_log order by action`)).map((r) => r.action);
    expect(await actions(admin.id)).toEqual(["booking_swap.detail", "rep_no_show.recorded"]);
    expect(await actions(manager.id)).toEqual(["rep_no_show.recorded"]);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-schema.test.ts`
Expected: FAIL, for example `column "sf_lead_id_requested" does not exist` and `function app.swap_host_role(uuid, uuid, uuid) does not exist`.

- [ ] **Step 3: Write the migrations**

Create `supabase/migrations/20261209120000_sf_lead_link.sql`:

```sql
-- Launch APIs: Salesforce Lead link, per-page owner sync setting, Salesforce user overrides.
--
-- 1. app.bookings.sf_lead_id_requested: the Lead Id an admin's API booking supplied
--    (salesforceLeadId), stored as 18 characters with the 00Q prefix. It is never copied into
--    sf_lead_id at insert: sf_lead_id is only set from a Lead Create answer, so older code and
--    the owner sync see a booking whose Lead is not confirmed yet.
-- 2. app.bookings.sf_lead_matched_by: how Lead Create found the Lead (lead_id, email, created).
-- 3. Partial indexes for the lookup by Lead Id. In production they are built by hand first with
--    "create index concurrently if not exists" after the columns exist; "if not exists" makes
--    the statements below a no-op then.
-- 4. app.event_type_sf_settings.sync_owner_on_host_change: the per-page setting "Change the
--    Salesforce Lead owner when the host changes" (off by default). The existing admin-only
--    policy and table grants of event_type_sf_settings cover it.
-- 5. app.salesforce_user_links: an admin-set Salesforce User Id per BTC user, for people whose
--    email differs between the two systems. Admin-only for every command.
--
-- Additive: code deployed before this migration (1958095, 9dbd167) keeps working.

set local lock_timeout = '3s';

alter table app.bookings
  add column if not exists sf_lead_id_requested text,
  add column if not exists sf_lead_matched_by text;

alter table app.bookings drop constraint if exists bookings_sf_lead_id_requested_check;
alter table app.bookings
  add constraint bookings_sf_lead_id_requested_check
  check (sf_lead_id_requested is null or sf_lead_id_requested ~ '^00Q[A-Za-z0-9]{15}$') not valid;
alter table app.bookings validate constraint bookings_sf_lead_id_requested_check;

alter table app.bookings drop constraint if exists bookings_sf_lead_matched_by_check;
alter table app.bookings
  add constraint bookings_sf_lead_matched_by_check
  check (sf_lead_matched_by is null or sf_lead_matched_by in ('lead_id', 'email', 'created')) not valid;
alter table app.bookings validate constraint bookings_sf_lead_matched_by_check;

grant select (sf_lead_id_requested, sf_lead_matched_by) on app.bookings to app_user;

create index if not exists bookings_sf_lead_id_idx on app.bookings (sf_lead_id) where sf_lead_id is not null;
create index if not exists bookings_sf_lead_id_requested_idx on app.bookings (sf_lead_id_requested)
  where sf_lead_id_requested is not null;

alter table app.event_type_sf_settings
  add column if not exists sync_owner_on_host_change boolean not null default false;

create table if not exists app.salesforce_user_links (
  user_id uuid primary key references app.users (id) on delete cascade,
  sf_user_id text not null check (sf_user_id ~ '^005[A-Za-z0-9]{15}$'),
  set_by uuid references app.users (id) on delete set null,
  set_at timestamptz not null default now()
);

alter table app.salesforce_user_links enable row level security;
grant select, insert, update, delete on app.salesforce_user_links to app_user;
drop policy if exists salesforce_user_links_admin on app.salesforce_user_links;
create policy salesforce_user_links_admin on app.salesforce_user_links for all to app_user
  using (app.is_admin()) with check (app.is_admin());
```

Create `supabase/migrations/20261209120100_host_swap.sql`:

```sql
-- Launch APIs: host swap.
--
-- 1. app.booking_hosts.assigned_at: when the host got the booking. New rows default to now();
--    rows that existed before this migration stay null, read as "assigned when the booking was
--    created".
-- 2. app.booking_hosts.assignment: 'swap' or 'swap_forced' for a manual host change (null for
--    every other assignment). Reschedules keep swapped hosts (spec 2.8); the rep no-show check
--    never charges a host who got the booking by a forced swap (spec 6.3).
-- 3. app.swap_host_role(actor, booking, to): 'admin', 'team_admin' or null. Service connection
--    only: execute is not granted to app_user.
-- 4. app.can_swap_booking_host(booking, to) for the signed-in user, and
--    app.can_swap_booking_host(booking) for "some target is possible" (the booking page button).
-- 5. app.outlook_delete_superseded(booking, user, role): a role-aware overload. A delete whose
--    payload names role 'primary' is skipped only when the user is again an active primary. The
--    2-argument function is unchanged; a null role behaves like it.
-- 6. app.retry_dead_job() and app.booking_outlook_delete_failures() use the role from the job
--    payload when there is one.
-- 7. audit_log_select: entries with entity type booking_swap (forced swap reasons and owner
--    override reasons) are readable by admins only, not by managers.
--
-- Additive for 1958095 and 9dbd167: new nullable columns, new functions, unchanged signatures.

set local lock_timeout = '3s';

alter table app.booking_hosts add column if not exists assigned_at timestamptz;
alter table app.booking_hosts alter column assigned_at set default now();
alter table app.booking_hosts add column if not exists assignment text;
alter table app.booking_hosts drop constraint if exists booking_hosts_assignment_check;
alter table app.booking_hosts
  add constraint booking_hosts_assignment_check check (assignment is null or assignment in ('swap', 'swap_forced')) not valid;
alter table app.booking_hosts validate constraint booking_hosts_assignment_check;

-- ---------------------------------------------------------------------------
-- Permission
-- ---------------------------------------------------------------------------
create or replace function app.swap_host_role(p_actor uuid, p_booking uuid, p_to uuid) returns text
language sql stable security definer set search_path = app, pg_temp as $$
  select case
    when p_actor is null or p_booking is null or p_to is null then null
    when not exists (select 1 from app.bookings b where b.id = p_booking and b.import_source is null) then null
    when not exists (select 1 from app.users t where t.id = p_to and t.is_active) then null
    when exists (select 1 from app.users a where a.id = p_actor and a.role = 'admin' and a.is_active) then 'admin'
    when exists (
      select 1
      from app.bookings b
      join app.event_types et on et.id = b.event_type_id
      left join app.event_types pet on pet.id = et.parent_event_type_id
      join app.users a on a.id = p_actor and a.is_active
      join app.team_admins ta on ta.team_id = coalesce(et.team_id, pet.team_id) and ta.user_id = p_actor
      join app.team_members tm on tm.team_id = ta.team_id and tm.user_id = p_to and tm.status = 'active'
      where b.id = p_booking
    ) then 'team_admin'
    else null
  end
$$;
revoke all on function app.swap_host_role(uuid, uuid, uuid) from public;
revoke all on function app.swap_host_role(uuid, uuid, uuid) from app_user;

create or replace function app.can_swap_booking_host(p_booking uuid, p_to uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select app.current_user_id() is not null
     and app.swap_host_role(app.current_user_id(), p_booking, p_to) is not null
$$;
revoke all on function app.can_swap_booking_host(uuid, uuid) from public;
grant execute on function app.can_swap_booking_host(uuid, uuid) to app_user;

-- True when the signed-in user could swap some host on this booking: an active admin, or a
-- team admin (team_admins row, not app.is_team_admin()) of the page's team. The booking is
-- not imported. State checks (live, not started) are the caller's.
create or replace function app.can_swap_booking_host(p_booking uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    left join app.event_types pet on pet.id = et.parent_event_type_id
    join app.users a on a.id = app.current_user_id() and a.is_active
    where b.id = p_booking and b.import_source is null
      and (
        a.role = 'admin'
        or exists (
          select 1 from app.team_admins ta
          where ta.team_id = coalesce(et.team_id, pet.team_id) and ta.user_id = a.id
        )
      )
  )
$$;
revoke all on function app.can_swap_booking_host(uuid) from public;
grant execute on function app.can_swap_booking_host(uuid) to app_user;

-- ---------------------------------------------------------------------------
-- Role-aware Outlook delete check
-- ---------------------------------------------------------------------------
create or replace function app.outlook_delete_superseded(p_booking_id uuid, p_user_id uuid, p_role text) returns boolean
language sql stable set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    join app.booking_hosts bh on bh.booking_id = b.id
    where b.id = p_booking_id and b.status in ('confirmed', 'flagged')
      and bh.user_id = p_user_id and bh.active
      and (p_role is null or bh.role::text = p_role)
  )
$$;
revoke all on function app.outlook_delete_superseded(uuid, uuid, text) from public;
grant execute on function app.outlook_delete_superseded(uuid, uuid, text) to app_user;

create or replace function app.booking_outlook_delete_failures(p_booking_id uuid)
returns table (id uuid, user_id uuid, last_error text, updated_at timestamptz)
language sql stable security definer set search_path = app, pg_temp as $$
  select x.id, x.user_id, x.last_error, x.updated_at
  from (
    select distinct on (j.payload ->> 'userId')
           j.id, app.try_uuid(j.payload ->> 'userId') as user_id, j.payload ->> 'role' as role,
           j.status, j.last_error, j.updated_at
    from app.jobs j
    where j.kind = 'graph_event_delete' and j.booking_id = p_booking_id
    order by j.payload ->> 'userId', j.created_at desc, j.id desc
  ) x
  where x.status = 'dead' and x.user_id is not null and app.can_read_booking(p_booking_id)
    and not app.outlook_delete_superseded(p_booking_id, x.user_id, x.role)
$$;
revoke all on function app.booking_outlook_delete_failures(uuid) from public;
grant execute on function app.booking_outlook_delete_failures(uuid) to app_user;

create or replace function app.retry_dead_job(p_job_id uuid, p_extra_attempts int)
returns table (
  id uuid,
  kind text,
  booking_id uuid,
  status app.job_status,
  attempts int,
  max_attempts int,
  prev_status app.job_status,
  prev_max_attempts int,
  prev_last_error text
)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  j app.jobs%rowtype;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry jobs' using errcode = '42501';
  end if;
  if p_extra_attempts is null or p_extra_attempts < 1 or p_extra_attempts > 50 then
    raise exception 'p_extra_attempts must be between 1 and 50' using errcode = '22023';
  end if;

  select * into j from app.jobs where app.jobs.id = p_job_id for update;
  if not found then
    raise exception 'job not found' using errcode = 'P0002';
  end if;
  if j.kind not in ('graph_event_upsert', 'graph_event_delete', 'email_send') then
    raise exception 'jobs of kind % cannot be retried here', j.kind using errcode = '22023';
  end if;
  if j.status <> 'dead' then
    raise exception 'job is %, only dead jobs can be retried', j.status using errcode = '55000';
  end if;
  -- Reminders that cancelPendingReminders() ended on purpose (booking cancelled, host removed).
  if j.kind = 'email_send' and j.last_error in ('booking cancelled', 'host removed') then
    raise exception 'this reminder was cancelled with its booking' using errcode = '55000';
  end if;
  -- The host is on the live booking again (in the same role, when the payload names one); the
  -- delete would remove the current event.
  if j.kind = 'graph_event_delete'
     and app.outlook_delete_superseded(j.booking_id, app.try_uuid(j.payload ->> 'userId'), j.payload ->> 'role') then
    raise exception 'this Outlook removal no longer applies: the host is on the booking again' using errcode = '55000';
  end if;

  -- Attempt history stays in app.job_attempts; the counter is kept and the ceiling raised.
  update app.jobs set
    status = 'pending',
    run_at = now(),
    locked_until = null,
    max_attempts = j.attempts + p_extra_attempts
  where app.jobs.id = p_job_id;

  return query
    select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts,
           j.status, j.max_attempts, j.last_error
    from app.jobs x where x.id = p_job_id;
end
$$;
revoke all on function app.retry_dead_job(uuid, int) from public;
grant execute on function app.retry_dead_job(uuid, int) to app_user;

-- ---------------------------------------------------------------------------
-- Audit: booking_swap entries are admin-only
-- ---------------------------------------------------------------------------
alter policy audit_log_select on app.audit_log
  using (app.is_manager() and (entity_type is distinct from 'booking_swap' or app.is_admin()));
```

Create `supabase/migrations/20261209120200_cancel_after_start.sql`:

```sql
-- Launch APIs: only admins can cancel a booking after it has started, with a reason.
--
-- app.guard_cancel_after_start() runs before an update that cancels a booking. For the
-- RLS-restricted app_user role (web, REST and MCP requests) and a booking whose start has
-- passed, it refuses non-admins (42501) and a reason shorter than 3 characters (23514).
-- The service connection (invitee links refuse started bookings already; jobs and Outlook
-- sync) is not affected. Security invoker, the same pattern as app.guard_team_admin_columns().
--
-- The one intended exception to "additive": code deployed before this migration gets an error
-- for a host cancel after the start, which fails closed (spec 18.3).

set local lock_timeout = '3s';

create or replace function app.guard_cancel_after_start() returns trigger
language plpgsql security invoker set search_path = app, pg_temp as $$
begin
  if current_user = 'app_user' and old.start_at <= now() then
    if not app.is_admin() then
      raise exception 'only admins can cancel a booking after it has started' using errcode = '42501';
    end if;
    if char_length(btrim(coalesce(new.cancel_reason, ''))) < 3 then
      raise exception 'cancelling a booking after it has started needs a reason of at least 3 characters'
        using errcode = '23514';
    end if;
  end if;
  return new;
end
$$;
revoke all on function app.guard_cancel_after_start() from public;

drop trigger if exists bookings_guard_cancel_after_start on app.bookings;
create trigger bookings_guard_cancel_after_start
  before update of status on app.bookings
  for each row
  when (new.status = 'cancelled' and old.status <> 'cancelled')
  execute function app.guard_cancel_after_start();
```

- [ ] **Step 4: Run the tests**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-schema.test.ts tests/integration/rls.test.ts tests/integration/host-actions.test.ts tests/integration/outlook-retry.test.ts`
Expected: PASS (launch-schema: 14 tests; the other files unchanged).

- [ ] **Step 5: Commit**

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add supabase/migrations/20261209120000_sf_lead_link.sql \
  supabase/migrations/20261209120100_host_swap.sql \
  supabase/migrations/20261209120200_cancel_after_start.sql \
  tests/integration/launch-schema.test.ts
git commit -F - <<'EOF'
Add migrations for the Salesforce Lead link, host swap and cancel guard

New booking columns for a requested Lead Id and how it was matched, the per-page owner
sync setting, admin-only Salesforce user links, host assignment columns, the swap
permission functions, a role-aware Outlook delete check, admin-only booking_swap audit
entries, and the trigger that limits cancelling a started booking to admins with a reason.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A4: Migrations for no-shows and no-show webhook events

**Files:**
- Create: `supabase/migrations/20261209120300_no_shows.sql`, `supabase/migrations/20261209120400_webhook_no_show_events.sql`
- Modify: `src/server/webhooks/payload.ts` (event constants, slim body type), `src/server/webhooks/jobs.ts` (fail-closed guard)
- Test: `tests/integration/no-shows-sql.test.ts`

**Interfaces:**
- Consumes: Task A3 migrations; existing `app.enqueue_booking_webhook(uuid, text, text)`, `app.touch_updated_at()`.
- Produces (overview, contracts C2, C11): tables `app.rep_no_show_checks`, `app.booking_no_shows` with RLS; functions `app.can_mark_merchant_no_show(uuid)`, `app.mark_merchant_no_show(uuid, text, text) returns table (id uuid, created boolean)`, `app.undo_merchant_no_show(uuid, text) returns uuid`, `app.clear_rep_no_show(uuid, text) returns table (no_show_id uuid, mode text, task_job_id uuid)`, `app.keep_rep_no_show(uuid, text) returns table (no_show_id uuid, mode text)`; SQLSTATEs BTC20 to BTC25; trigger `booking_no_shows_webhook_events`; index `bookings_end_check_idx`; `app.enqueue_booking_webhook(uuid, text, text, jsonb)`; constraints `webhook_endpoints_events_check` (8 events), `webhook_endpoints_rep_events_unscoped`, `webhook_deliveries_event_check`. TypeScript: `WEBHOOK_EVENTS` (8 events), `WEBHOOK_EVENT_LABELS`, `NO_SHOW_WEBHOOK_EVENTS`, `REP_NO_SHOW_WEBHOOK_EVENTS`, `isNoShowWebhookEvent()`, `isRepNoShowWebhookEvent()`, `type NoShowWebhookBody`.

Notes:
- `20261209120300_no_shows.sql` creates tables without `if not exists`, like the earlier table migrations, so it is not re-runnable as a whole; the other launch migrations are.
- Until package H builds the slim body, `handleWebhookDispatch` skips the four no-show events (`skipped: no_show_body_unavailable`), so the full booking body can never be sent for them.
- `app.lock_merchant_no_show_booking(uuid)` and `app.lock_rep_no_show_booking(uuid)` are internal helpers of the functions (no `app_user` grant).

- [ ] **Step 1: Write the failing test**

Create `tests/integration/no-shows-sql.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType, makeTeamEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql, type Tx } from "@/server/db/client";
import { handleWebhookDispatch } from "@/server/webhooks/jobs";

/**
 * Migrations 20261209120300_no_shows.sql and 20261209120400_webhook_no_show_events.sql:
 * row-level security of app.booking_no_shows and app.rep_no_show_checks per role and mode, the
 * SECURITY DEFINER functions with their refusals, disputes, the webhook trigger, the webhook
 * event checks and the 4-argument enqueue.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const HOUR = 3_600_000;
const at = (h: number) => new Date(Date.now() + h * HOUR);

/** A team page with a host, a page-team admin, a manager, an admin and another rep. */
async function world(opts: { startH?: number; endH?: number } = {}) {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const teamAdmin = await makeUser(sql);
  const host = await makeUser(sql);
  const other = await makeUser(sql);
  const { eventTypeId, teamId } = await makeTeamEventType(sql, { mode: "round_robin" });
  await sql`insert into app.team_admins (team_id, user_id) values (${teamId}, ${teamAdmin.id})`;
  const bookingId = await makeBooking(sql, {
    eventTypeId,
    hosts: [{ userId: host.id }],
    start: at(opts.startH ?? -1),
    end: at(opts.endH ?? -0.5),
  });
  return { admin, manager, teamAdmin, host, other, teamId, eventTypeId, bookingId };
}

async function repRow(bookingId: string, userId: string, mode: "record" | "notify"): Promise<string> {
  const [r] = await sql<{ id: string }[]>`
    insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, sf_task_id)
    values (${bookingId}, 'rep', ${userId}, 'system', 'system', ${mode}, ${mode === "notify" ? "00THp00000xYzAbMAK" : null})
    returning id
  `;
  return r.id;
}

const mark = (bookingId: string, note: string | null = null, source = "web") => (tx: Tx) =>
  tx<{ id: string; created: boolean }[]>`select id, created from app.mark_merchant_no_show(${bookingId}, ${note}, ${source})`;
const undo = (bookingId: string, reason: string | null = null) => (tx: Tx) =>
  tx<{ id: string }[]>`select app.undo_merchant_no_show(${bookingId}, ${reason}) as id`;
const clear = (bookingId: string, reason: string) => (tx: Tx) =>
  tx<{ no_show_id: string; mode: string; task_job_id: string | null }[]>`select * from app.clear_rep_no_show(${bookingId}, ${reason})`;
const keep = (bookingId: string, note: string | null = null) => (tx: Tx) =>
  tx<{ no_show_id: string; mode: string }[]>`select * from app.keep_rep_no_show(${bookingId}, ${note})`;

describe("booking_no_shows visibility", () => {
  it("shows record-mode rep rows to managers and admins only", async () => {
    const w = await world();
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source) values (${w.bookingId}, 'merchant', ${w.host.id}, 'host', 'web')`;
    await repRow(w.bookingId, w.host.id, "record");
    const kinds = async (userId: string) =>
      (await withUser(userId, (tx) => tx<{ kind: string }[]>`select kind from app.booking_no_shows order by kind`)).map((r) => r.kind);
    expect(await kinds(w.admin.id)).toEqual(["merchant", "rep"]);
    expect(await kinds(w.manager.id)).toEqual(["merchant", "rep"]);
    expect(await kinds(w.host.id)).toEqual(["merchant"]);
    expect(await kinds(w.teamAdmin.id)).toEqual(["merchant"]);
    expect(await kinds(w.other.id)).toEqual([]);
  });

  it("shows notify-mode rep rows to anyone who can read the booking", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    for (const u of [w.admin, w.manager, w.host, w.teamAdmin]) {
      expect(await withUser(u.id, (tx) => tx`select id from app.booking_no_shows`), u.id).toHaveLength(1);
    }
  });

  it("hides everything from a host who was reassigned away", async () => {
    const w = await world();
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`;
    await sql`update app.booking_hosts set active = false, reassigned_at = now() where booking_id = ${w.bookingId}`;
    expect(await withUser(w.host.id, (tx) => tx`select id from app.booking_no_shows`)).toHaveLength(0);
  });

  it("never lets app_user read sf_task_id or write rows directly", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    await expect(withUser(w.admin.id, (tx) => tx`select sf_task_id from app.booking_no_shows`)).rejects.toThrow(/permission denied/);
    await expect(
      withUser(w.admin.id, (tx) => tx`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`),
    ).rejects.toThrow(/permission denied/);
    await expect(withUser(w.admin.id, (tx) => tx`update app.booking_no_shows set undone_at = now()`)).rejects.toThrow(/permission denied/);
  });

  it("shows rep_no_show_checks to managers and admins only", async () => {
    const w = await world();
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at) values (${w.bookingId}, 1, now())`;
    expect(await withUser(w.manager.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(1);
    expect(await withUser(w.admin.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(1);
    expect(await withUser(w.host.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(0);
    expect(await withUser(w.teamAdmin.id, (tx) => tx`select id from app.rep_no_show_checks`)).toHaveLength(0);
  });

  it("enforces one active row per kind and one rep row per booking", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "record");
    await sql`update app.booking_no_shows set undone_at = now(), undone_by_role = 'admin'`;
    await expect(repRow(w.bookingId, w.host.id, "record")).rejects.toThrow(/booking_no_shows_one_rep_idx/);
    await expect(
      sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source, mode) values (${w.bookingId}, 'merchant', 'host', 'web', 'record')`,
    ).rejects.toThrow(/booking_no_shows_rep_mode/);
  });
});

describe("app.mark_merchant_no_show", () => {
  it("lets an active host mark once the meeting started, and replays without a second row", async () => {
    const w = await world();
    const [first] = await withUser(w.host.id, mark(w.bookingId, " Merchant did not join "));
    expect(first.created).toBe(true);
    const [again] = await withUser(w.host.id, mark(w.bookingId));
    expect(again).toEqual({ id: first.id, created: false });
    const rows = await sql`select marked_by, marked_by_role, source, note from app.booking_no_shows`;
    expect(rows).toEqual([{ marked_by: w.host.id, marked_by_role: "host", source: "web", note: "Merchant did not join" }]);
  });

  it("refuses before the start (BTC21), unreadable bookings (P0002) and other callers (BTC20)", async () => {
    const w = await world({ startH: 1, endH: 1.5 });
    await expect(withUser(w.host.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC21" });
    const started = await world();
    await expect(withUser(started.other.id, mark(started.bookingId))).rejects.toMatchObject({ code: "P0002" });
    await expect(withUser(started.teamAdmin.id, mark(started.bookingId))).rejects.toMatchObject({ code: "BTC20" });
    await expect(withUser(started.manager.id, mark(started.bookingId))).rejects.toMatchObject({ code: "BTC20" });
  });

  it("limits hosts to 7 days after the end; admins may mark any time", async () => {
    const w = await world({ startH: -24 * 8, endH: -24 * 8 + 0.5 });
    await expect(withUser(w.host.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC20" });
    const [r] = await withUser(w.admin.id, mark(w.bookingId, null, "api"));
    expect(r.created).toBe(true);
    const [row] = await sql`select marked_by_role, source from app.booking_no_shows`;
    expect(row).toEqual({ marked_by_role: "admin", source: "api" });
  });

  it("refuses imported (BTC25) and bookings that are not live (BTC22), and bad input (22023)", async () => {
    const w = await world();
    await expect(withUser(w.host.id, mark(w.bookingId, null, "system"))).rejects.toMatchObject({ code: "22023" });
    await expect(withUser(w.host.id, mark(w.bookingId, "x".repeat(501)))).rejects.toMatchObject({ code: "22023" });
    await sql`update app.bookings set status = 'cancelled', cancelled_at = now() where id = ${w.bookingId}`;
    await expect(withUser(w.admin.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC22" });
    await sql`update app.bookings set status = 'confirmed', import_source = 'calendly' where id = ${w.bookingId}`;
    await expect(withUser(w.admin.id, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC25" });
  });

  it("refuses while an admin is signed in as someone (BTC24)", async () => {
    const w = await world();
    await expect(withUser({ id: w.host.id, impersonator: { id: w.admin.id } }, mark(w.bookingId))).rejects.toMatchObject({ code: "BTC24" });
    await expect(withUser({ id: w.host.id, impersonator: { id: w.admin.id } }, undo(w.bookingId))).rejects.toMatchObject({ code: "BTC24" });
  });

  it("raises a dispute on an active rep row without naming it, audited admin-only", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "record");
    const [r] = await withUser(w.host.id, mark(w.bookingId));
    expect(r.created).toBe(true);
    const [rep] = await sql`select disputed_at is not null as disputed, disputed_by, dispute_closed_at from app.booking_no_shows where id = ${repId}`;
    expect(rep).toEqual({ disputed: true, disputed_by: w.host.id, dispute_closed_at: null });
    const audit = await sql`select action, entity_type, entity_id, actor_user_id, via from app.audit_log`;
    expect(audit).toEqual([{ action: "rep_no_show.dispute", entity_type: "rep_no_show", entity_id: repId, actor_user_id: w.host.id, via: "web" }]);
    expect(await withUser(w.host.id, (tx) => tx`select id from app.audit_log`)).toHaveLength(0);
  });
});

describe("app.undo_merchant_no_show", () => {
  it("undoes the active mark and withdraws the dispute it raised", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "notify");
    const [m] = await withUser(w.host.id, mark(w.bookingId));
    const [u] = await withUser(w.host.id, undo(w.bookingId, "Merchant joined late"));
    expect(u.id).toBe(m.id);
    const [row] = await sql`select undone_by, undone_by_role, undo_reason from app.booking_no_shows where id = ${m.id}`;
    expect(row).toEqual({ undone_by: w.host.id, undone_by_role: "host", undo_reason: "Merchant joined late" });
    const [rep] = await sql`select dispute_closed_at is not null as closed, dispute_closed_by from app.booking_no_shows where id = ${repId}`;
    expect(rep).toEqual({ closed: true, dispute_closed_by: w.host.id });
    await expect(withUser(w.host.id, undo(w.bookingId))).rejects.toMatchObject({ code: "BTC23" });
  });
});

describe("app.clear_rep_no_show and app.keep_rep_no_show", () => {
  it("are admin-only and need a reason of 3 to 500 characters to clear", async () => {
    const w = await world();
    await repRow(w.bookingId, w.host.id, "notify");
    await expect(withUser(w.manager.id, clear(w.bookingId, "Rep was on the call"))).rejects.toMatchObject({ code: "42501" });
    await expect(withUser(w.admin.id, clear(w.bookingId, "no"))).rejects.toMatchObject({ code: "22023" });
    await expect(withUser(w.manager.id, keep(w.bookingId))).rejects.toMatchObject({ code: "42501" });
  });

  it("clears a notify row and enqueues the Task clear job; a record row gets no job", async () => {
    const notify = await world();
    const notifyId = await repRow(notify.bookingId, notify.host.id, "notify");
    const [c] = await withUser(notify.admin.id, clear(notify.bookingId, "Rep was on the call"));
    expect(c.no_show_id).toBe(notifyId);
    expect(c.mode).toBe("notify");
    const [job] = await sql`select id, payload, idempotency_key, max_attempts from app.jobs where kind = 'sf_rep_no_show_task'`;
    expect(job.id).toBe(c.task_job_id);
    expect(job.payload).toEqual({ bookingId: notify.bookingId, noShowId: notifyId, action: "clear" });
    expect(job.idempotency_key).toBe(`${notify.bookingId}:sf_task:rep_no_show_clear:${notifyId}`);
    await expect(withUser(notify.admin.id, clear(notify.bookingId, "Again"))).rejects.toMatchObject({ code: "BTC23" });

    const record = await world();
    await repRow(record.bookingId, record.host.id, "record");
    const [r] = await withUser(record.admin.id, clear(record.bookingId, "Rep was on the call"));
    expect(r).toMatchObject({ mode: "record", task_job_id: null });
  });

  it("closes an open dispute on clear and on keep", async () => {
    const w = await world();
    const repId = await repRow(w.bookingId, w.host.id, "record");
    await expect(withUser(w.admin.id, keep(w.bookingId))).rejects.toMatchObject({ code: "BTC23" });
    await withUser(w.host.id, mark(w.bookingId));
    const [k] = await withUser(w.admin.id, keep(w.bookingId, "Rep confirmed the merchant joined"));
    expect(k).toEqual({ no_show_id: repId, mode: "record" });
    const [kept] = await sql`select undone_at, dispute_closed_by from app.booking_no_shows where id = ${repId}`;
    expect(kept).toEqual({ undone_at: null, dispute_closed_by: w.admin.id });
  });
});

describe("no-show webhook trigger", () => {
  it("enqueues events with the row id; rep events only in notify mode", async () => {
    const w = await world();
    await sql`
      insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix)
      values ('https://hooks.example.com/btc', ${["booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"]}, 'x', 'whsec_x')
    `;
    const [m] = await withUser(w.host.id, mark(w.bookingId));
    await withUser(w.host.id, undo(w.bookingId));
    await repRow(w.bookingId, w.host.id, "record");
    const other = await world();
    const notifyId = await repRow(other.bookingId, other.host.id, "notify");
    await withUser(other.admin.id, clear(other.bookingId, "Rep was on the call"));

    const jobs = await sql<{ idempotency_key: string; payload: Record<string, unknown> }[]>`
      select idempotency_key, payload from app.jobs where kind = 'webhook_dispatch' order by created_at, idempotency_key
    `;
    expect(jobs.map((j) => [j.payload.event, j.payload.noShowId, j.idempotency_key])).toEqual([
      ["booking.no_show", m.id, `${w.bookingId}:webhook:booking.no_show:${m.id}`],
      ["booking.no_show_removed", m.id, `${w.bookingId}:webhook:booking.no_show_removed:${m.id}`],
      ["booking.rep_no_show", notifyId, `${other.bookingId}:webhook:booking.rep_no_show:${notifyId}`],
      ["booking.rep_no_show_cleared", notifyId, `${other.bookingId}:webhook:booking.rep_no_show_cleared:${notifyId}`],
    ]);
  });

  it("enqueues nothing while no endpoint subscribes", async () => {
    const w = await world();
    await withUser(w.host.id, mark(w.bookingId));
    expect(await sql`select id from app.jobs where kind = 'webhook_dispatch'`).toEqual([]);
  });

  it("ignores imported bookings", async () => {
    const w = await world();
    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/btc', ${["booking.no_show"]}, 'x', 'whsec_x')`;
    await sql`update app.bookings set import_source = 'calendly' where id = ${w.bookingId}`;
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by_role, source) values (${w.bookingId}, 'merchant', 'admin', 'web')`;
    expect(await sql`select id from app.jobs where kind = 'webhook_dispatch'`).toEqual([]);
  });
});

describe("webhook event checks", () => {
  async function endpoint(events: string[], teamId: string | null = null) {
    return sql`
      insert into app.webhook_endpoints (url, events, team_id, secret_enc, secret_prefix)
      values ('https://hooks.example.com/btc', ${events}, ${teamId}, 'x', 'whsec_x')
      returning id
    `;
  }

  it("accepts the four no-show events and keeps rep events off team-limited endpoints", async () => {
    const { teamId } = await makeTeamEventType(sql);
    await endpoint(["booking.created", "booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"]);
    await endpoint(["booking.no_show", "booking.no_show_removed"], teamId);
    await expect(endpoint(["booking.rep_no_show"], teamId)).rejects.toThrow(/webhook_endpoints_rep_events_unscoped/);
    await expect(endpoint(["booking.rep_no_show_cleared", "booking.created"], teamId)).rejects.toThrow(/webhook_endpoints_rep_events_unscoped/);
    await expect(endpoint(["booking.unknown"])).rejects.toThrow(/webhook_endpoints_events_check/);
  });

  it("merges extra keys into the dispatch payload with the 4-argument enqueue, and keeps the 3-argument one", async () => {
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const bookingId = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: at(48), end: at(48.5) });
    await endpoint(["booking.no_show", "booking.cancelled"]);
    const noShowId = randomUUID();
    await sql`select app.enqueue_booking_webhook(${bookingId}, 'booking.no_show', ${"k4:" + bookingId}, ${sql.json({ noShowId, bookingId: "spoofed" })})`;
    await sql`select app.enqueue_booking_webhook(${bookingId}, 'booking.cancelled', ${"k3:" + bookingId})`;
    const jobs = await sql<{ payload: Record<string, unknown> }[]>`select payload from app.jobs where kind = 'webhook_dispatch' order by idempotency_key desc`;
    expect(jobs[0].payload).toMatchObject({ bookingId, event: "booking.no_show", noShowId });
    expect(jobs[1].payload).toMatchObject({ bookingId, event: "booking.cancelled" });
    expect(jobs[1].payload).not.toHaveProperty("noShowId");
  });
});

describe("webhook dispatch of no-show events", () => {
  it("never sends them with the full booking body before the slim body exists", async () => {
    const w = await world();
    await sql`insert into app.webhook_endpoints (url, events, secret_enc, secret_prefix) values ('https://hooks.example.com/btc', ${["booking.no_show"]}, 'x', 'whsec_x')`;
    const out = await handleWebhookDispatch(
      { payload: { bookingId: w.bookingId, event: "booking.no_show", eventId: randomUUID(), occurredAt: new Date().toISOString(), noShowId: randomUUID() } },
      { sql },
    );
    expect(out).toEqual({ result: { skipped: "no_show_body_unavailable" } });
    expect(await sql`select id from app.webhook_deliveries`).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/no-shows-sql.test.ts`
Expected: FAIL, for example `relation "app.booking_no_shows" does not exist`.

- [ ] **Step 3: Write the migrations and the webhook constants**

Create `supabase/migrations/20261209120300_no_shows.sql`:

```sql
-- Launch APIs: merchant and rep no-shows (spec section 6).
--
-- 1. app.rep_no_show_checks: one row per rep no-show evaluation of a booking. Readable by
--    managers and admins; written only by the service connection (the checker).
-- 2. app.booking_no_shows: one row per mark, history kept by undone_at. Rows in 'record' mode
--    are visible to managers and admins only (select policy), so the charged rep, page owners
--    and team admins never see them in any query. sf_task_id is not selectable by app_user.
--    No insert, update or delete grants: users change rows through the functions below.
-- 3. Functions for user actions (SECURITY DEFINER, search_path pinned, execute granted to
--    app_user). Every function that changes booking_no_shows first locks the booking row, so it
--    serializes with the checker's recording transaction, which takes the same lock.
--      app.can_mark_merchant_no_show(booking)
--      app.mark_merchant_no_show(booking, note, source) -> (id, created)
--      app.undo_merchant_no_show(booking, reason) -> id
--      app.clear_rep_no_show(booking, reason) -> (no_show_id, mode, task_job_id)
--      app.keep_rep_no_show(booking, note) -> (no_show_id, mode)
--    Refusals use these SQLSTATEs (src/server/no-shows/sql-errors.ts):
--      P0002 booking not found or not readable   BTC20 not allowed for this caller
--      BTC21 the meeting has not started          BTC22 the booking is not live
--      BTC23 nothing to undo, clear or keep       BTC24 refused while signed in as someone
--      BTC25 imported booking                     42501 admins only
--      22023 invalid argument (reason, note, source)
-- 4. A webhook trigger: booking.no_show / booking.no_show_removed for merchant rows, and
--    booking.rep_no_show / booking.rep_no_show_cleared for rep rows in 'notify' mode. It calls
--    the 4-argument app.enqueue_booking_webhook (migration 20261209120400) with the row id.
-- 5. bookings_end_check_idx for the rep no-show sweep. In production it is built by hand first
--    with "create index concurrently if not exists".

set local lock_timeout = '3s';

create index if not exists bookings_end_check_idx on app.bookings (end_at)
  where import_source is null and status in ('confirmed', 'flagged', 'cancelled');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table app.rep_no_show_checks (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references app.bookings (id) on delete cascade,
  attempt smallint not null check (attempt >= 1),
  due_at timestamptz not null,
  checked_at timestamptz,
  rep_user_id uuid references app.users (id) on delete set null,
  mode text check (mode in ('off', 'record', 'notify')),
  outcome text not null default 'pending'
    check (outcome in ('pending', 'held', 'rep_no_show', 'merchant_no_show', 'not_evaluated', 'error')),
  reason text check (char_length(reason) <= 100),
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (booking_id, attempt)
);
create index rep_no_show_checks_checked_idx on app.rep_no_show_checks (checked_at) where checked_at is not null;
create trigger rep_no_show_checks_touch before update on app.rep_no_show_checks
  for each row execute function app.touch_updated_at();

create table app.booking_no_shows (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references app.bookings (id) on delete cascade,
  kind text not null check (kind in ('merchant', 'rep')),
  -- Rep rows: the rep the record counts against. Users are deactivated, never deleted.
  user_id uuid references app.users (id) on delete restrict,
  marked_by uuid references app.users (id) on delete set null,
  marked_by_role text not null check (marked_by_role in ('host', 'admin', 'system')),
  source text not null check (source in ('web', 'api', 'mcp', 'system')),
  mode text check (mode in ('record', 'notify')),
  note text check (char_length(note) <= 500),
  check_id uuid references app.rep_no_show_checks (id) on delete set null,
  sf_task_id text check (sf_task_id ~ '^00T[A-Za-z0-9]{15}$'),
  disputed_at timestamptz,
  disputed_by uuid references app.users (id) on delete set null,
  dispute_closed_at timestamptz,
  dispute_closed_by uuid references app.users (id) on delete set null,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid references app.users (id) on delete set null,
  undone_by_role text check (undone_by_role in ('host', 'admin', 'system')),
  undo_reason text check (char_length(undo_reason) <= 500),
  constraint booking_no_shows_rep_user check ((kind = 'rep') = (user_id is not null)),
  constraint booking_no_shows_rep_mode check ((kind = 'rep') = (mode is not null)),
  constraint booking_no_shows_merchant_note check (kind = 'merchant' or note is null),
  constraint booking_no_shows_rep_dispute check (kind = 'rep' or (disputed_at is null and dispute_closed_at is null)),
  constraint booking_no_shows_undo check ((undone_at is null) = (undone_by_role is null))
);
-- At most one active row per kind, and at most one rep row per booking ever.
create unique index booking_no_shows_active_idx on app.booking_no_shows (booking_id, kind) where undone_at is null;
create unique index booking_no_shows_one_rep_idx on app.booking_no_shows (booking_id) where kind = 'rep';
create index booking_no_shows_rep_user_idx on app.booking_no_shows (user_id, created_at)
  where kind = 'rep' and undone_at is null;

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
alter table app.rep_no_show_checks enable row level security;
alter table app.booking_no_shows enable row level security;

grant select on app.rep_no_show_checks to app_user;
create policy rep_no_show_checks_select on app.rep_no_show_checks for select to app_user
  using (app.is_manager());

grant select (id, booking_id, kind, user_id, marked_by, marked_by_role, source, mode, note, check_id,
              disputed_at, disputed_by, dispute_closed_at, dispute_closed_by, created_at,
              undone_at, undone_by, undone_by_role, undo_reason)
  on app.booking_no_shows to app_user;
create policy booking_no_shows_select on app.booking_no_shows for select to app_user
  using (app.can_read_booking(booking_id) and (kind = 'merchant' or mode = 'notify' or app.is_manager()));

-- ---------------------------------------------------------------------------
-- Merchant no-show
-- ---------------------------------------------------------------------------
create or replace function app.can_mark_merchant_no_show(p_booking uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    where b.id = p_booking
      and b.status in ('confirmed', 'flagged')
      and b.import_source is null
      and b.start_at <= now()
      and (
        app.is_admin()
        or (
          now() <= b.end_at + interval '7 days'
          and exists (
            select 1 from app.booking_hosts bh
            join app.users u on u.id = bh.user_id and u.is_active
            where bh.booking_id = b.id and bh.user_id = app.current_user_id()
              and bh.active and bh.reassigned_at is null
          )
        )
      )
  )
$$;
revoke all on function app.can_mark_merchant_no_show(uuid) from public;
grant execute on function app.can_mark_merchant_no_show(uuid) to app_user;

-- Locks the booking and runs the checks shared by mark and undo. Returns the booking row.
create or replace function app.lock_merchant_no_show_booking(p_booking uuid) returns app.bookings
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  b app.bookings%rowtype;
begin
  if app.current_user_id() is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if coalesce(current_setting('app.impersonator_id', true), '') <> '' then
    raise exception 'merchant no-shows cannot be changed while signed in as someone' using errcode = 'BTC24';
  end if;
  select * into b from app.bookings where app.bookings.id = p_booking for update;
  if not found or not app.can_read_booking(p_booking) then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
  if b.import_source is not null then
    raise exception 'imported bookings cannot be marked' using errcode = 'BTC25';
  end if;
  if b.status not in ('confirmed', 'flagged') then
    raise exception 'the booking is not live' using errcode = 'BTC22';
  end if;
  if b.start_at > now() then
    raise exception 'the meeting has not started' using errcode = 'BTC21';
  end if;
  if not app.can_mark_merchant_no_show(p_booking) then
    raise exception 'not allowed to mark this booking' using errcode = 'BTC20';
  end if;
  return b;
end
$$;
revoke all on function app.lock_merchant_no_show_booking(uuid) from public;

create or replace function app.mark_merchant_no_show(p_booking uuid, p_note text, p_source text)
returns table (id uuid, created boolean)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_row app.booking_no_shows%rowtype;
  v_rep app.booking_no_shows%rowtype;
begin
  if p_source is null or p_source not in ('web', 'api', 'mcp') then
    raise exception 'p_source must be web, api or mcp' using errcode = '22023';
  end if;
  if char_length(v_note) > 500 then
    raise exception 'the note can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_merchant_no_show_booking(p_booking);

  select * into v_row from app.booking_no_shows n
  where n.booking_id = p_booking and n.kind = 'merchant' and n.undone_at is null;
  if found then
    return query select v_row.id, false;
    return;
  end if;

  insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note)
  values (p_booking, 'merchant', v_actor, case when app.is_admin() then 'admin' else 'host' end, p_source, v_note)
  returning * into v_row;

  -- An active rep record without an open dispute becomes disputed for admin review. The answer
  -- is the same either way and never names the rep row.
  update app.booking_no_shows r
  set disputed_at = now(), disputed_by = v_actor, dispute_closed_at = null, dispute_closed_by = null
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
    and (r.disputed_at is null or r.dispute_closed_at is not null)
  returning * into v_rep;
  if found then
    -- Admin-only entry (entity type rep_no_show), so the merchant mark's own history entry
    -- does not reveal a record-mode row and the host needs no audit rights on that entity.
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, after, via)
    values (v_actor, 'rep_no_show.dispute', 'rep_no_show', v_rep.id::text,
            jsonb_build_object('bookingId', p_booking, 'merchantNoShowId', v_row.id, 'mode', v_rep.mode), p_source);
  end if;

  return query select v_row.id, true;
end
$$;
revoke all on function app.mark_merchant_no_show(uuid, text, text) from public;
grant execute on function app.mark_merchant_no_show(uuid, text, text) to app_user;

create or replace function app.undo_merchant_no_show(p_booking uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_row app.booking_no_shows%rowtype;
begin
  if char_length(v_reason) > 500 then
    raise exception 'the reason can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_merchant_no_show_booking(p_booking);

  update app.booking_no_shows n
  set undone_at = now(), undone_by = v_actor, undone_by_role = case when app.is_admin() then 'admin' else 'host' end,
      undo_reason = v_reason
  where n.booking_id = p_booking and n.kind = 'merchant' and n.undone_at is null
  returning * into v_row;
  if not found then
    raise exception 'no merchant no-show is marked on this booking' using errcode = 'BTC23';
  end if;

  -- Withdraw the open dispute this mark raised.
  update app.booking_no_shows r
  set dispute_closed_at = now(), dispute_closed_by = v_actor
  where r.booking_id = p_booking and r.kind = 'rep' and r.disputed_at is not null
    and r.dispute_closed_at is null and r.disputed_at >= v_row.created_at;

  return v_row.id;
end
$$;
revoke all on function app.undo_merchant_no_show(uuid, text) from public;
grant execute on function app.undo_merchant_no_show(uuid, text) to app_user;

-- ---------------------------------------------------------------------------
-- Rep no-show: clear and keep (admins)
-- ---------------------------------------------------------------------------
create or replace function app.lock_rep_no_show_booking(p_booking uuid) returns void
language plpgsql security definer set search_path = app, pg_temp as $$
begin
  if not app.is_admin() then
    raise exception 'only admins can clear or keep a rep no-show' using errcode = '42501';
  end if;
  perform 1 from app.bookings where app.bookings.id = p_booking for update;
  if not found then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
end
$$;
revoke all on function app.lock_rep_no_show_booking(uuid) from public;

create or replace function app.clear_rep_no_show(p_booking uuid, p_reason text)
returns table (no_show_id uuid, mode text, task_job_id uuid)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_reason text := btrim(coalesce(p_reason, ''));
  v_row app.booking_no_shows%rowtype;
  v_job uuid;
begin
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'the reason must be 3 to 500 characters' using errcode = '22023';
  end if;
  perform app.lock_rep_no_show_booking(p_booking);

  update app.booking_no_shows r
  set undone_at = now(), undone_by = v_actor, undone_by_role = 'admin', undo_reason = v_reason,
      dispute_closed_at = case when r.disputed_at is not null and r.dispute_closed_at is null then now() else r.dispute_closed_at end,
      dispute_closed_by = case when r.disputed_at is not null and r.dispute_closed_at is null then v_actor else r.dispute_closed_by end
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
  returning * into v_row;
  if not found then
    raise exception 'no rep no-show is recorded on this booking' using errcode = 'BTC23';
  end if;

  -- Only notify-mode records have a Salesforce Task. The handler waits for an open create job.
  if v_row.mode = 'notify' then
    insert into app.jobs (kind, payload, idempotency_key, booking_id, max_attempts)
    values ('sf_rep_no_show_task',
            jsonb_build_object('bookingId', p_booking, 'noShowId', v_row.id, 'action', 'clear'),
            p_booking::text || ':sf_task:rep_no_show_clear:' || v_row.id::text,
            p_booking,
            8)
    on conflict (kind, idempotency_key) do nothing
    returning app.jobs.id into v_job;
  end if;

  return query select v_row.id, v_row.mode, v_job;
end
$$;
revoke all on function app.clear_rep_no_show(uuid, text) from public;
grant execute on function app.clear_rep_no_show(uuid, text) to app_user;

create or replace function app.keep_rep_no_show(p_booking uuid, p_note text)
returns table (no_show_id uuid, mode text)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_row app.booking_no_shows%rowtype;
begin
  if char_length(btrim(coalesce(p_note, ''))) > 500 then
    raise exception 'the note can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_rep_no_show_booking(p_booking);

  update app.booking_no_shows r
  set dispute_closed_at = now(), dispute_closed_by = v_actor
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
    and r.disputed_at is not null and r.dispute_closed_at is null
  returning * into v_row;
  if not found then
    raise exception 'no open dispute on this booking' using errcode = 'BTC23';
  end if;

  return query select v_row.id, v_row.mode;
end
$$;
revoke all on function app.keep_rep_no_show(uuid, text) from public;
grant execute on function app.keep_rep_no_show(uuid, text) to app_user;

-- ---------------------------------------------------------------------------
-- Webhook events
-- ---------------------------------------------------------------------------
create or replace function app.booking_no_shows_webhook_events() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  v_event text;
begin
  if exists (select 1 from app.bookings b where b.id = new.booking_id and b.import_source is not null) then
    return null;
  end if;
  if tg_op = 'INSERT' then
    v_event := case when new.kind = 'merchant' then 'booking.no_show'
                    when new.mode = 'notify' then 'booking.rep_no_show' end;
  elsif old.undone_at is null and new.undone_at is not null then
    v_event := case when new.kind = 'merchant' then 'booking.no_show_removed'
                    when new.mode = 'notify' then 'booking.rep_no_show_cleared' end;
  end if;
  if v_event is not null then
    perform app.enqueue_booking_webhook(
      new.booking_id,
      v_event,
      new.booking_id::text || ':webhook:' || v_event || ':' || new.id::text,
      jsonb_build_object('noShowId', new.id)
    );
  end if;
  return null;
end;
$$;
revoke all on function app.booking_no_shows_webhook_events() from public;

create trigger booking_no_shows_webhook_events
  after insert or update of undone_at on app.booking_no_shows
  for each row execute function app.booking_no_shows_webhook_events();
```

Create `supabase/migrations/20261209120400_webhook_no_show_events.sql`:

```sql
-- Launch APIs: no-show webhook events (spec section 10).
--
-- 1. app.webhook_endpoints.events accepts four more events: booking.no_show and
--    booking.no_show_removed (merchant no-shows, any endpoint), booking.rep_no_show and
--    booking.rep_no_show_cleared (rep no-shows in notify mode).
-- 2. webhook_endpoints_rep_events_unscoped: an endpoint limited to one team (partner) cannot
--    subscribe to the rep events, which are internal performance data.
-- 3. app.webhook_deliveries.event accepts the four events (added not valid, then validated).
-- 4. app.enqueue_booking_webhook(booking, event, key, extra): merges `extra` into the
--    webhook_dispatch payload (the no-show trigger passes { noShowId }). The 3-argument function
--    is unchanged, so 1958095 and 9dbd167 keep working.

set local lock_timeout = '3s';

alter table app.webhook_endpoints drop constraint if exists webhook_endpoints_events_check;
alter table app.webhook_endpoints
  add constraint webhook_endpoints_events_check check (
    cardinality(events) between 1 and 8
    and events <@ array[
      'booking.created', 'booking.rescheduled', 'booking.cancelled', 'booking.reassigned',
      'booking.no_show', 'booking.no_show_removed', 'booking.rep_no_show', 'booking.rep_no_show_cleared'
    ]::text[]
  );

alter table app.webhook_endpoints drop constraint if exists webhook_endpoints_rep_events_unscoped;
alter table app.webhook_endpoints
  add constraint webhook_endpoints_rep_events_unscoped
  check (team_id is null or not (events && array['booking.rep_no_show', 'booking.rep_no_show_cleared']::text[]));

alter table app.webhook_deliveries drop constraint if exists webhook_deliveries_event_check;
alter table app.webhook_deliveries
  add constraint webhook_deliveries_event_check check (event in (
    'booking.created', 'booking.rescheduled', 'booking.cancelled', 'booking.reassigned',
    'booking.no_show', 'booking.no_show_removed', 'booking.rep_no_show', 'booking.rep_no_show_cleared',
    'webhook.test'
  )) not valid;
alter table app.webhook_deliveries validate constraint webhook_deliveries_event_check;

create or replace function app.enqueue_booking_webhook(p_booking_id uuid, p_event text, p_key text, p_extra jsonb)
returns void
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
begin
  if not exists (select 1 from app.webhook_endpoints e where e.enabled and p_event = any (e.events)) then
    return;
  end if;
  -- The fixed fields come last, so `p_extra` can add keys but never replace them.
  insert into app.jobs (kind, payload, idempotency_key, booking_id, max_attempts)
  values (
    'webhook_dispatch',
    coalesce(p_extra, '{}'::jsonb)
      || jsonb_build_object('bookingId', p_booking_id, 'event', p_event, 'eventId', gen_random_uuid(), 'occurredAt', now()),
    p_key,
    p_booking_id,
    5
  )
  on conflict (kind, idempotency_key) do nothing;
end;
$$;
revoke all on function app.enqueue_booking_webhook(uuid, text, text, jsonb) from public;
```

Modify `src/server/webhooks/payload.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/webhooks/payload.ts
+++ b/src/server/webhooks/payload.ts
@@ -2,7 +2,16 @@ import "server-only";
 import type { Db } from "@/server/db/client";
 import { partnerDisplayName } from "@/server/email/partner";
 
-export const WEBHOOK_EVENTS = ["booking.created", "booking.rescheduled", "booking.cancelled", "booking.reassigned"] as const;
+export const WEBHOOK_EVENTS = [
+  "booking.created",
+  "booking.rescheduled",
+  "booking.cancelled",
+  "booking.reassigned",
+  "booking.no_show",
+  "booking.no_show_removed",
+  "booking.rep_no_show",
+  "booking.rep_no_show_cleared",
+] as const;
 export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
 
 export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
@@ -10,12 +19,63 @@ export const WEBHOOK_EVENT_LABELS: Record<WebhookEvent, string> = {
   "booking.rescheduled": "Booking rescheduled (the new booking)",
   "booking.cancelled": "Booking cancelled",
   "booking.reassigned": "Booking reassigned to another host",
+  "booking.no_show": "Merchant marked as a no-show",
+  "booking.no_show_removed": "Merchant no-show removed",
+  "booking.rep_no_show": "Rep no-show recorded (endpoints for all bookings only)",
+  "booking.rep_no_show_cleared": "Rep no-show cleared (endpoints for all bookings only)",
 };
 
 export function isWebhookEvent(v: string): v is WebhookEvent {
   return (WEBHOOK_EVENTS as readonly string[]).includes(v);
 }
 
+/**
+ * The no-show events (spec section 10). They are sent with a slim body built from the
+ * booking_no_shows row (payload noShowId), never with buildBookingEventBody(), so no invitee
+ * contact details, answers, notes or reasons leave the app.
+ */
+export const NO_SHOW_WEBHOOK_EVENTS = ["booking.no_show", "booking.no_show_removed", "booking.rep_no_show", "booking.rep_no_show_cleared"] as const;
+export type NoShowWebhookEvent = (typeof NO_SHOW_WEBHOOK_EVENTS)[number];
+
+/** Rep no-show events: internal performance data, for endpoints not limited to a team only. */
+export const REP_NO_SHOW_WEBHOOK_EVENTS = ["booking.rep_no_show", "booking.rep_no_show_cleared"] as const;
+
+export function isNoShowWebhookEvent(v: string): v is NoShowWebhookEvent {
+  return (NO_SHOW_WEBHOOK_EVENTS as readonly string[]).includes(v);
+}
+
+export function isRepNoShowWebhookEvent(v: string): boolean {
+  return (REP_NO_SHOW_WEBHOOK_EVENTS as readonly string[]).includes(v);
+}
+
+/** The slim body of the no-show events (built by src/server/webhooks/no-show-body.ts, work package H). */
+export type NoShowWebhookBody = {
+  id: string;
+  type: NoShowWebhookEvent;
+  createdAt: string;
+  data: {
+    booking: {
+      id: string;
+      status: string;
+      start: string;
+      end: string;
+      eventType: { id: string; name: string; slug: string };
+      team: { id: string; name: string; slug: string; partnerName: string } | null;
+      hosts: { name: string; role: string; active: boolean }[];
+    };
+    noShow: {
+      id: string;
+      kind: "merchant" | "rep";
+      markedAt: string;
+      markedBy: "host" | "admin" | "system";
+      removedAt: string | null;
+      removedBy: "host" | "admin" | "system" | null;
+      /** Rep events only. */
+      userId: string | null;
+    };
+  };
+};
+
 type BookingRow = {
   id: string;
   status: string;
```

Modify `src/server/webhooks/jobs.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/webhooks/jobs.ts
+++ b/src/server/webhooks/jobs.ts
@@ -7,7 +7,7 @@ import { service, type Sql, type Tx } from "@/server/db/client";
 import { decryptSecret } from "@/server/crypto/aes";
 import { enqueue } from "@/server/jobs/queue";
 import { PermanentJobError, RetryAfterError, type JobContext, type JobHandler, type JobResult, type JobRow } from "@/server/jobs/types";
-import { buildBookingEventBody, isWebhookEvent, type WebhookEvent } from "@/server/webhooks/payload";
+import { buildBookingEventBody, isNoShowWebhookEvent, isWebhookEvent, type WebhookEvent } from "@/server/webhooks/payload";
 import { signatureHeader, SIGNATURE_HEADER } from "@/server/webhooks/sign";
 import { resolvePublicUrl, type LookupFn } from "@/server/webhooks/url";
 
@@ -97,6 +97,9 @@ export async function handleWebhookDispatch(job: Pick<JobRow, "payload">, deps:
   const parsed = dispatchSchema.safeParse(job.payload);
   if (!parsed.success) throw new PermanentJobError("Invalid webhook_dispatch payload");
   const p = { ...parsed.data, event: parsed.data.event as WebhookEvent };
+  // No-show events are sent only with their slim body (work package H). Until it exists they
+  // are never delivered, so the full booking body never goes out for them.
+  if (isNoShowWebhookEvent(p.event)) return { result: { skipped: "no_show_body_unavailable" } };
   const sql = deps.sql ?? service();
   const endpoints = await sql<{ id: string }[]>`
     select e.id from app.webhook_endpoints e
```

- [ ] **Step 4: Run the tests**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/no-shows-sql.test.ts tests/integration/webhooks.test.ts`
Expected: PASS (no-shows-sql: 22 tests; webhooks: 13 tests). Then `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass).

- [ ] **Step 5: Commit**

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add supabase/migrations/20261209120300_no_shows.sql \
  supabase/migrations/20261209120400_webhook_no_show_events.sql \
  src/server/webhooks/payload.ts \
  src/server/webhooks/jobs.ts \
  tests/integration/no-shows-sql.test.ts
git commit -F - <<'EOF'
Add no-show tables, functions and webhook events

Merchant and rep no-show records with mode-aware row-level security, the mark, undo,
clear and keep functions that lock the booking row, disputes, the no-show webhook trigger,
the 4-argument webhook enqueue and the event checks that keep rep events off endpoints
limited to a team. The dispatcher skips no-show events until their slim body exists.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A5: Migrations for the Salesforce job lane and API idempotency keys

**Files:**
- Create: `supabase/migrations/20261209120500_sf_jobs.sql`, `supabase/migrations/20261209120600_api_idempotency_keys.sql`
- Test: `tests/integration/launch-ops-schema.test.ts`

**Interfaces:**
- Consumes: Tasks A3 and A4 migrations; existing `app.retry_sf_lead_job(uuid, int)`.
- Produces (overview, contract C2): view `app.sf_jobs` (security invoker); `app.retry_sf_job(p_job uuid, p_extra_attempts int default null)` returning `(id, kind, booking_id, status, attempts, max_attempts, prev_status)`; `app.retry_sf_jobs(p_kind text, p_from timestamptz, p_to timestamptz, p_extra_attempts int default null)` returning `(retried int, refused int)`; table `app.circuit_breakers` (no `app_user` grants); table `app.api_idempotency_keys` (admins select and insert).

The retry functions are exercised through their TypeScript wrappers in Task A11.

- [ ] **Step 1: Write the failing test**

Create `tests/integration/launch-ops-schema.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { withUser, type Sql } from "@/server/db/client";

/**
 * Migrations 20261209120500_sf_jobs.sql and 20261209120600_api_idempotency_keys.sql: the
 * app.sf_jobs view, the circuit breaker table and the idempotency key table, and row-level
 * security on every new table.
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

describe("app.sf_jobs", () => {
  it("lists the five lane kinds to admins only", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const host = await makeUser(sql);
    const et = await makeIndividualEventType(sql, host.id);
    const b = await makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + 86_400_000), end: new Date(Date.now() + 88_200_000) });
    for (const kind of ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task", "email_send"]) {
      await sql`insert into app.jobs (kind, payload, booking_id, idempotency_key) values (${kind}, ${sql.json({ bookingId: b })}, ${b}, ${randomUUID()})`;
    }
    const kinds = (await withUser(admin.id, (tx) => tx<{ kind: string }[]>`select kind from app.sf_jobs order by kind`)).map((r) => r.kind);
    expect(kinds).toEqual(["rep_no_show_check", "rep_no_show_followup", "sf_lead_create", "sf_lead_owner_sync", "sf_rep_no_show_task"]);
    expect(await withUser(manager.id, (tx) => tx`select id from app.sf_jobs`)).toHaveLength(0);
  });
});

describe("api_idempotency_keys and circuit_breakers", () => {
  const key = () => `api_${"a".repeat(63)}${Math.floor(Math.random() * 10)}`;

  it("lets admins insert and read idempotency keys, and nobody else", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const k = key();
    await withUser(admin.id, (tx) => tx`insert into app.api_idempotency_keys (key, kind, request_hash) values (${k}, 'time_off.create', ${"b".repeat(64)})`);
    expect(await withUser(admin.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(1);
    expect(await withUser(manager.id, (tx) => tx`select key from app.api_idempotency_keys`)).toHaveLength(0);
    await expect(
      withUser(manager.id, (tx) => tx`insert into app.api_idempotency_keys (key, kind, request_hash) values (${key()}, 'time_off.create', ${"b".repeat(64)})`),
    ).rejects.toThrow(/row-level security/);
    await expect(
      withUser(admin.id, (tx) => tx`update app.api_idempotency_keys set resource_id = ${randomUUID()}`),
    ).rejects.toThrow(/permission denied/);
    await expect(sql`insert into app.api_idempotency_keys (key, kind, request_hash) values ('my-key', 'x', ${"b".repeat(64)})`).rejects.toThrow(/key_check/);
  });

  it("never exposes circuit breakers to app_user", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await sql`insert into app.circuit_breakers (name, consecutive_failures) values ('n8n_lead_actions', 2)`;
    await expect(withUser(admin.id, (tx) => tx`select * from app.circuit_breakers`)).rejects.toThrow(/permission denied/);
    await expect(sql`insert into app.circuit_breakers (name) values ('n8n_other')`).rejects.toThrow(/circuit_breakers_name_check/);
  });

  it("enables row-level security on every new table", async () => {
    const rows = await sql<{ relname: string; relrowsecurity: boolean }[]>`
      select relname, relrowsecurity from pg_class
      where relnamespace = 'app'::regnamespace
        and relname in ('booking_no_shows', 'rep_no_show_checks', 'salesforce_user_links', 'api_idempotency_keys', 'circuit_breakers')
      order by relname
    `;
    expect(rows).toEqual(
      ["api_idempotency_keys", "booking_no_shows", "circuit_breakers", "rep_no_show_checks", "salesforce_user_links"].map((relname) => ({ relname, relrowsecurity: true })),
    );
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-ops-schema.test.ts`
Expected: FAIL, for example `relation "app.sf_jobs" does not exist`.

- [ ] **Step 3: Write the migrations**

Create `supabase/migrations/20261209120500_sf_jobs.sql`:

```sql
-- Launch APIs: the Salesforce job lane (spec section 7).
--
-- 1. app.sf_jobs: a security-invoker view over the five job kinds the Salesforce lane runs, for
--    Admin > Salesforce jobs and the Admin overview. The policies of app.jobs apply (admins).
-- 2. app.retry_sf_job(job, extra_attempts default null): admin retry of one dead or failed job.
--    sf_lead_create goes through app.retry_sf_lead_job (its rules and refusals). Refusals with
--    SQLSTATE 55000: an owner sync for a booking that is not live; a rep no-show Task create
--    for a record that was cleared; a rep no-show check whose check row is no longer pending or
--    error (an error row is set back to pending). A null extra_attempts gives 12 attempts to
--    rep_no_show_check and 8 to the other kinds.
-- 3. app.retry_sf_jobs(kind, from, to, extra_attempts default null): admin bulk retry of up to
--    500 dead jobs of one kind created in [from, to), through app.retry_sf_job and its refusals.
--    Returns the retried and refused counts.
-- 4. app.circuit_breakers: state of the n8n circuit breakers. Row-level security on and no
--    app_user grants: only the service connection reads and writes it.

create or replace view app.sf_jobs as
  select j.id, j.kind, j.booking_id, j.status, j.attempts, j.max_attempts, j.run_at, j.last_error,
         j.payload, j.result, j.created_at, j.updated_at, b.sf_lead_id, b.sf_lead_status, b.event_type_id
  from app.jobs j
  left join app.bookings b on b.id = j.booking_id
  where j.kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task');
alter view app.sf_jobs set (security_invoker = true);
grant select on app.sf_jobs to app_user;

create or replace function app.retry_sf_job(p_job uuid, p_extra_attempts int default null)
returns table (
  id uuid,
  kind text,
  booking_id uuid,
  status app.job_status,
  attempts int,
  max_attempts int,
  prev_status app.job_status
)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  j app.jobs%rowtype;
  c app.rep_no_show_checks%rowtype;
  v_extra int;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry Salesforce jobs' using errcode = '42501';
  end if;
  if p_extra_attempts is not null and (p_extra_attempts < 1 or p_extra_attempts > 50) then
    raise exception 'p_extra_attempts must be between 1 and 50' using errcode = '22023';
  end if;

  select * into j from app.jobs x
  where x.id = p_job
    and x.kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task')
  for update;
  if not found then
    raise exception 'job not found' using errcode = 'P0002';
  end if;

  if j.kind = 'sf_lead_create' then
    perform app.retry_sf_lead_job(p_job, coalesce(p_extra_attempts, 8));
    return query
      select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts, j.status
      from app.jobs x where x.id = p_job;
    return;
  end if;

  if j.status not in ('dead', 'failed') then
    raise exception 'job is %, only dead or failed jobs can be retried', j.status using errcode = '55000';
  end if;

  if j.kind = 'sf_lead_owner_sync' and not exists (
    select 1 from app.bookings b where b.id = j.booking_id and b.status in ('confirmed', 'flagged')
  ) then
    raise exception 'the booking is no longer live; use Re-sync Salesforce owner on a live booking' using errcode = '55000';
  end if;

  if j.kind = 'sf_rep_no_show_task' and j.payload ->> 'action' = 'create' and exists (
    select 1 from app.booking_no_shows n
    where n.id = app.try_uuid(j.payload ->> 'noShowId') and n.undone_at is not null
  ) then
    raise exception 'the rep no-show was cleared, so its Task is not created' using errcode = '55000';
  end if;

  if j.kind = 'rep_no_show_check' then
    select * into c from app.rep_no_show_checks rc
    where rc.booking_id = app.try_uuid(j.payload ->> 'bookingId')
      and rc.attempt::text = j.payload ->> 'attempt'
    for update;
    if not found or c.outcome not in ('pending', 'error') then
      raise exception 'this rep no-show check was already decided' using errcode = '55000';
    end if;
    if c.outcome = 'error' then
      update app.rep_no_show_checks rc set outcome = 'pending', reason = null, checked_at = null
      where rc.id = c.id;
    end if;
  end if;

  v_extra := coalesce(p_extra_attempts, case when j.kind = 'rep_no_show_check' then 12 else 8 end);
  -- Attempt history stays in app.job_attempts; the counter is kept and the ceiling raised.
  update app.jobs x set
    status = 'pending',
    run_at = now(),
    locked_until = null,
    max_attempts = j.attempts + v_extra
  where x.id = p_job;

  return query
    select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts, j.status
    from app.jobs x where x.id = p_job;
end
$$;
revoke all on function app.retry_sf_job(uuid, int) from public;
grant execute on function app.retry_sf_job(uuid, int) to app_user;

create or replace function app.retry_sf_jobs(p_kind text, p_from timestamptz, p_to timestamptz, p_extra_attempts int default null)
returns table (retried int, refused int)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  r record;
  v_retried int := 0;
  v_refused int := 0;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry Salesforce jobs' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task') then
    raise exception 'unknown Salesforce job kind' using errcode = '22023';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'the range must have a start before its end' using errcode = '22023';
  end if;

  for r in
    select x.id from app.jobs x
    where x.kind = p_kind and x.status = 'dead' and x.created_at >= p_from and x.created_at < p_to
    order by x.created_at, x.id
    limit 500
  loop
    begin
      perform app.retry_sf_job(r.id, p_extra_attempts);
      v_retried := v_retried + 1;
    exception
      when sqlstate '55000' or sqlstate 'BTC01' or sqlstate 'P0002' then
        v_refused := v_refused + 1;
    end;
  end loop;

  return query select v_retried, v_refused;
end
$$;
revoke all on function app.retry_sf_jobs(text, timestamptz, timestamptz, int) from public;
grant execute on function app.retry_sf_jobs(text, timestamptz, timestamptz, int) to app_user;

create table if not exists app.circuit_breakers (
  name text primary key check (name in ('n8n_lead_create', 'n8n_lead_actions')),
  consecutive_failures int not null default 0 check (consecutive_failures >= 0),
  open_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table app.circuit_breakers enable row level security;
-- No app_user grants: the Salesforce lane and the Admin overview read it on the service connection.
revoke all on app.circuit_breakers from app_user;
```

Create `supabase/migrations/20261209120600_api_idempotency_keys.sql`:

```sql
-- Launch APIs: idempotency keys for REST and MCP writes that create a resource (spec section 5).
--
-- The key is scoped to the caller exactly as apiIdempotencyKey() scopes booking keys:
-- "api_" + hex SHA-256 of "<caller user id>:<key>", so two admins or automations using the
-- same key do not collide. A row stays after its resource is deleted (a tombstone), so a
-- replay never recreates a deleted resource. The maintenance cron deletes rows older than 30
-- days. The API is admin-only, so select and insert are limited to admins.

create table if not exists app.api_idempotency_keys (
  key text primary key check (key ~ '^api_[0-9a-f]{64}$'),
  kind text not null check (char_length(kind) between 1 and 50),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  resource_id uuid,
  created_at timestamptz not null default now()
);
create index if not exists api_idempotency_keys_created_idx on app.api_idempotency_keys (created_at);

alter table app.api_idempotency_keys enable row level security;
grant select, insert on app.api_idempotency_keys to app_user;
drop policy if exists api_idempotency_keys_select on app.api_idempotency_keys;
create policy api_idempotency_keys_select on app.api_idempotency_keys for select to app_user
  using (app.is_admin());
drop policy if exists api_idempotency_keys_insert on app.api_idempotency_keys;
create policy api_idempotency_keys_insert on app.api_idempotency_keys for insert to app_user
  with check (app.is_admin());
```

- [ ] **Step 4: Run the tests**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-ops-schema.test.ts tests/integration/rls.test.ts tests/integration/salesforce-leads.test.ts`
Expected: PASS (launch-ops-schema: 4 tests; `rls.test.ts` "enables RLS on every app table" still passes with the new tables).

- [ ] **Step 5: Commit**

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add supabase/migrations/20261209120500_sf_jobs.sql \
  supabase/migrations/20261209120600_api_idempotency_keys.sql \
  tests/integration/launch-ops-schema.test.ts
git commit -F - <<'EOF'
Add the Salesforce jobs view, retry functions, circuit breakers and idempotency keys

app.sf_jobs lists the five Salesforce lane kinds for admins; app.retry_sf_job and
app.retry_sf_jobs retry them with per-kind refusals; app.circuit_breakers holds the n8n
breaker state for the service connection only; app.api_idempotency_keys stores
caller-scoped keys for API writes.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A6: Launch switches in Admin > Settings

**Files:**
- Create: `supabase/migrations/20261209120700_launch_settings_keys.sql`, `src/server/settings/switches.ts`
- Modify: `src/server/env.ts`, `src/server/settings/keys.ts`, `src/server/settings/integrations.ts`, `src/server/settings/admin.ts`, `.env.example`
- Test: `tests/unit/integration-settings.test.ts` (modify), `tests/unit/launch-switches.test.ts`, `tests/integration/launch-switches.test.ts`

**Interfaces:**
- Consumes: existing `integrationSettings()`, `setIntegrationSetting()`, `removeIntegrationSetting()`.
- Produces (overview, contract C3): keys `REP_NO_SHOW_MODE`, `REP_NO_SHOW_SINCE`, `REP_NO_SHOW_SF_TASK`, `SF_LEAD_OWNER_SYNC`, `SF_LEAD_ID_MATCH` (plain, group "Salesforce owner sync and no-shows"); env var `N8N_LEAD_ACTION_WEBHOOK_PATH` (default `/webhook/btc-scheduler/lead-action`, bootstrap list); `src/server/settings/switches.ts`: `LAUNCH_SWITCH_KEYS`, `type RepNoShowMode`, `type LaunchSwitches`, `parseLaunchSwitches(values)`, `launchSwitchProblem(values)`, `launchSwitches(opts?)`, `launchSwitchValuesIn(db)`, `launchSwitchesIn(db)`.

The spec's migration table (section 13) does not list this migration; it is needed because `app.integration_settings` checks its keys. Rules: `REP_NO_SHOW_SINCE` saved at most 24 hours in the past; `REP_NO_SHOW_MODE` cannot be record or notify while no `REP_NO_SHOW_SINCE` is set (Admin > Settings or Vercel), and `REP_NO_SHOW_SINCE` cannot be removed while the mode is on; while it is missing, the effective mode is `off` whatever the setting says.

- [ ] **Step 1: Write the failing tests**

Modify `tests/unit/integration-settings.test.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/tests/unit/integration-settings.test.ts
+++ b/tests/unit/integration-settings.test.ts
@@ -69,6 +69,11 @@ describe("integration settings catalog", () => {
         "SLACK_BOOKINGS_CHANNEL",
         "SLACK_HOST_DMS",
         "TURNSTILE_SITE_KEY",
+        "REP_NO_SHOW_MODE",
+        "REP_NO_SHOW_SINCE",
+        "REP_NO_SHOW_SF_TASK",
+        "SF_LEAD_OWNER_SYNC",
+        "SF_LEAD_ID_MATCH",
       ].sort(),
     );
     for (const k of SECRET_KEYS) expect(isSecretKey(k)).toBe(true);
@@ -76,7 +81,7 @@ describe("integration settings catalog", () => {
   });
 
   it("never manages bootstrap secrets or the URLs the app sends signed requests to", () => {
-    for (const name of ["DATABASE_URL", "TOKEN_ENCRYPTION_KEYS", "TOKEN_ENCRYPTION_ACTIVE_KID", "ENTRA_CLIENT_SECRET", "CRON_SECRET", "IP_HASH_SALT", "APP_BASE_URL", "MCP_BASE_URL", "ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "N8N_BASE_URL", "N8N_LEAD_WEBHOOK_PATH", "N8N_LOOKUP_WEBHOOK_PATH"]) {
+    for (const name of ["DATABASE_URL", "TOKEN_ENCRYPTION_KEYS", "TOKEN_ENCRYPTION_ACTIVE_KID", "ENTRA_CLIENT_SECRET", "CRON_SECRET", "IP_HASH_SALT", "APP_BASE_URL", "MCP_BASE_URL", "ADMIN_EMAILS", "ALLOWED_EMAIL_DOMAINS", "N8N_BASE_URL", "N8N_LEAD_WEBHOOK_PATH", "N8N_LEAD_ACTION_WEBHOOK_PATH", "N8N_LOOKUP_WEBHOOK_PATH"]) {
       expect(isManagedKey(name)).toBe(false);
     }
     const managed = new Set<string>(MANAGED_KEYS);
@@ -100,6 +105,7 @@ describe("integration settings catalog", () => {
       "Slack",
       "Bot protection (Turnstile)",
       "Salesforce and n8n",
+      "Salesforce owner sync and no-shows",
     ]);
   });
 });
@@ -210,3 +216,37 @@ describe("secret storage helpers", () => {
     expect(JSON.stringify(status)).not.toContain("postgres://");
   });
 });
+
+describe("launch switch values", () => {
+  const now = new Date("2026-12-10T12:00:00Z");
+
+  it("accepts the switch choices in any case and stores them in lower case", () => {
+    expect(parseSettingValue("REP_NO_SHOW_MODE", " Record ", { now })).toEqual({ ok: true, value: "record" });
+    expect(parseSettingValue("REP_NO_SHOW_MODE", "NOTIFY", { now })).toEqual({ ok: true, value: "notify" });
+    expect(parseSettingValue("SF_LEAD_OWNER_SYNC", "On", { now })).toEqual({ ok: true, value: "on" });
+    expect(parseSettingValue("SF_LEAD_ID_MATCH", "off", { now })).toEqual({ ok: true, value: "off" });
+    expect(parseSettingValue("REP_NO_SHOW_SF_TASK", "OFF", { now })).toEqual({ ok: true, value: "off" });
+  });
+
+  it("refuses other values with the key's message", () => {
+    expect(parseSettingValue("REP_NO_SHOW_MODE", "shadow", { now })).toEqual({ ok: false, error: "Choose Off, Record or Notify." });
+    expect(parseSettingValue("SF_LEAD_OWNER_SYNC", "yes", { now })).toEqual({ ok: false, error: "Choose On or Off." });
+  });
+
+  it("accepts REP_NO_SHOW_SINCE up to 24 hours in the past and in the future", () => {
+    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-10T03:00:00Z", { now })).toEqual({ ok: true, value: "2026-12-10T03:00:00Z" });
+    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-09T12:00:00Z", { now })).toMatchObject({ ok: true });
+    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-11T09:00:00-05:00", { now })).toMatchObject({ ok: true });
+  });
+
+  it("refuses REP_NO_SHOW_SINCE older than 24 hours or without a zone", () => {
+    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-09T11:59:59Z", { now })).toEqual({
+      ok: false,
+      error: "Use a time no more than 24 hours in the past, so turning the checks on never judges older meetings.",
+    });
+    expect(parseSettingValue("REP_NO_SHOW_SINCE", "2026-12-10 03:00", { now })).toEqual({
+      ok: false,
+      error: "Use an ISO date and time with a zone, for example 2026-12-10T03:00:00Z.",
+    });
+  });
+});
```

Create `tests/unit/launch-switches.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { launchSwitchProblem, parseLaunchSwitches } from "@/server/settings/switches";

describe("parseLaunchSwitches", () => {
  it("gives the deploy values when nothing is set", () => {
    expect(parseLaunchSwitches({})).toEqual({
      repNoShowMode: "off",
      repNoShowModeSetting: "off",
      repNoShowSince: null,
      repNoShowSfTask: true,
      sfLeadOwnerSync: false,
      sfLeadIdMatch: false,
    });
  });

  it("reads the values in any case", () => {
    const s = parseLaunchSwitches({
      REP_NO_SHOW_MODE: "Notify",
      REP_NO_SHOW_SINCE: "2026-12-10T03:00:00Z",
      REP_NO_SHOW_SF_TASK: "OFF",
      SF_LEAD_OWNER_SYNC: "on",
      SF_LEAD_ID_MATCH: " ON ",
    });
    expect(s).toEqual({
      repNoShowMode: "notify",
      repNoShowModeSetting: "notify",
      repNoShowSince: new Date("2026-12-10T03:00:00Z"),
      repNoShowSfTask: false,
      sfLeadOwnerSync: true,
      sfLeadIdMatch: true,
    });
  });

  it("keeps rep no-show checks off without a valid REP_NO_SHOW_SINCE", () => {
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "record" })).toMatchObject({ repNoShowMode: "off", repNoShowModeSetting: "record" });
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "record", REP_NO_SHOW_SINCE: "soon" })).toMatchObject({ repNoShowMode: "off", repNoShowSince: null });
  });

  it("treats unknown values as the deploy values", () => {
    expect(parseLaunchSwitches({ REP_NO_SHOW_MODE: "loud", SF_LEAD_OWNER_SYNC: "maybe", REP_NO_SHOW_SF_TASK: "" })).toMatchObject({
      repNoShowModeSetting: "off",
      sfLeadOwnerSync: false,
      repNoShowSfTask: true,
    });
  });
});

describe("launchSwitchProblem", () => {
  it("requires REP_NO_SHOW_SINCE while the mode is not off", () => {
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "record" })).toMatch(/Check meetings that end after/);
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "notify", REP_NO_SHOW_SINCE: null })).toMatch(/Check meetings that end after/);
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "record", REP_NO_SHOW_SINCE: "2026-12-10T03:00:00Z" })).toBeNull();
    expect(launchSwitchProblem({ REP_NO_SHOW_MODE: "off" })).toBeNull();
    expect(launchSwitchProblem({})).toBeNull();
  });
});
```

Create `tests/integration/launch-switches.test.ts`:

```ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { serviceTx, type Sql } from "@/server/db/client";
import type { SessionUser } from "@/server/auth/session";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { removeIntegrationSetting, setIntegrationSetting, SettingsError } from "@/server/settings/admin";
import { launchSwitches, launchSwitchesIn } from "@/server/settings/switches";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

async function adminSession(): Promise<SessionUser> {
  const u = await makeUser(sql, { role: "admin", name: "Ada Admin" });
  return { id: u.id, email: u.email, name: "Ada Admin", slug: u.id, role: "admin", timezone: "America/New_York", languages: ["en"], photoUrl: null, calendarStatus: null, impersonator: null };
}

const recent = () => new Date(Date.now() - 60 * 60 * 1000).toISOString();

describe("launch switches in Admin > Settings", () => {
  it("reads the deploy values when nothing is set", async () => {
    expect(await launchSwitches({ fresh: true })).toEqual({
      repNoShowMode: "off",
      repNoShowModeSetting: "off",
      repNoShowSince: null,
      repNoShowSfTask: true,
      sfLeadOwnerSync: false,
      sfLeadIdMatch: false,
    });
  });

  it("refuses turning rep no-show checks on before REP_NO_SHOW_SINCE is set", async () => {
    const admin = await adminSession();
    await expect(setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record")).rejects.toThrow(SettingsError);
    await expect(setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record")).rejects.toThrow(/Check meetings that end after/);
    expect(await sql`select key from app.integration_settings`).toEqual([]);

    const since = recent();
    await setIntegrationSetting(admin, "REP_NO_SHOW_SINCE", since);
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "Record");
    const s = await launchSwitches({ fresh: true });
    expect(s.repNoShowMode).toBe("record");
    expect(s.repNoShowSince?.toISOString()).toBe(new Date(since).toISOString());
  });

  it("refuses removing REP_NO_SHOW_SINCE while the checks are on", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "REP_NO_SHOW_SINCE", recent());
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "notify");
    await expect(removeIntegrationSetting(admin, "REP_NO_SHOW_SINCE")).rejects.toThrow(/Check meetings that end after/);
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "off");
    await removeIntegrationSetting(admin, "REP_NO_SHOW_SINCE");
    expect((await launchSwitches({ fresh: true })).repNoShowSince).toBeNull();
  });

  it("accepts REP_NO_SHOW_SINCE from Vercel when the panel has none", async () => {
    vi.stubEnv("REP_NO_SHOW_SINCE", recent());
    resetEnvCache();
    const admin = await adminSession();
    await setIntegrationSetting(admin, "REP_NO_SHOW_MODE", "record");
    expect((await launchSwitches({ fresh: true })).repNoShowMode).toBe("record");
  });

  it("writes value-free audit entries", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "SF_LEAD_OWNER_SYNC", "on");
    const [entry] = await sql<{ action: string; after: Record<string, unknown> }[]>`
      select action, after from app.audit_log where entity_id = 'SF_LEAD_OWNER_SYNC'
    `;
    expect(entry).toEqual({ action: "settings.update", after: { key: "SF_LEAD_OWNER_SYNC", source: "panel", last4: null } });
  });

  it("reads the same values inside a transaction", async () => {
    const admin = await adminSession();
    await setIntegrationSetting(admin, "SF_LEAD_OWNER_SYNC", "on");
    await setIntegrationSetting(admin, "SF_LEAD_ID_MATCH", "on");
    await setIntegrationSetting(admin, "REP_NO_SHOW_SF_TASK", "off");
    const inTx = await serviceTx((tx) => launchSwitchesIn(tx));
    expect(inTx).toMatchObject({ sfLeadOwnerSync: true, sfLeadIdMatch: true, repNoShowSfTask: false, repNoShowMode: "off" });
    expect(await launchSwitches({ fresh: true })).toEqual(inTx);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/integration-settings.test.ts tests/unit/launch-switches.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/settings/switches"`, and the catalog test lists the five missing keys.

- [ ] **Step 3: Implement**

Create `supabase/migrations/20261209120700_launch_settings_keys.sql`:

```sql
-- Launch APIs: Admin > Settings switches (spec section 12).
--
-- Adds five plain (not secret) keys to the keys app.integration_settings accepts:
--   REP_NO_SHOW_MODE     off, record or notify (deploy: unset, read as off)
--   REP_NO_SHOW_SINCE    ISO instant; required when the mode is not off
--   REP_NO_SHOW_SF_TASK  on or off (deploy: unset, read as on)
--   SF_LEAD_OWNER_SYNC   on or off (deploy: unset, read as off)
--   SF_LEAD_ID_MATCH     on or off (deploy: unset, read as off)
-- The secret-kind constraint, the column grants and the row-level security policies of the
-- table are unchanged: plain keys already require is_secret = false.

alter table app.integration_settings
  drop constraint integration_settings_key_check,
  add constraint integration_settings_key_check check (key in (
    'RESEND_API_KEY',
    'SENDBLUE_API_KEY',
    'SENDBLUE_API_SECRET',
    'SENDBLUE_WEBHOOK_SECRET',
    'TWILIO_AUTH_TOKEN',
    'SLACK_BOT_TOKEN',
    'TURNSTILE_SECRET_KEY',
    'N8N_SIGNING_SECRET',
    'N8N_LOOKUP_TOKEN',
    'SF_SYNC_SIGNING_SECRET',
    'SF_QUEUE_PUSH_BEARER',
    'EMAIL_FROM',
    'SENDBLUE_FROM_NUMBER',
    'TWILIO_ACCOUNT_SID',
    'TWILIO_FROM_NUMBER',
    'SLACK_ADMIN_NOTIFY_CHANNEL',
    'SLACK_BOOKINGS_CHANNEL',
    'SLACK_HOST_DMS',
    'TURNSTILE_SITE_KEY',
    'REP_NO_SHOW_MODE',
    'REP_NO_SHOW_SINCE',
    'REP_NO_SHOW_SF_TASK',
    'SF_LEAD_OWNER_SYNC',
    'SF_LEAD_ID_MATCH'
  ));
```

Modify `src/server/env.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/env.ts
+++ b/src/server/env.ts
@@ -10,6 +10,9 @@ export const SLACK_CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,20}$/;
 /** An on/off switch value. Case is ignored. */
 export const ON_OFF_RE = /^(on|off)$/i;
 
+/** The rep no-show mode switch. Case is ignored. */
+export const REP_NO_SHOW_MODE_RE = /^(off|record|notify)$/i;
+
 export const DEFAULT_EMAIL_FROM = "BTC Scheduling <scheduling@bigthinkcapital.com>";
 
 /**
@@ -37,6 +40,11 @@ export const integrationValueRules = {
   N8N_LOOKUP_TOKEN: z.string().min(32),
   SF_SYNC_SIGNING_SECRET: z.string(),
   SF_QUEUE_PUSH_BEARER: z.string(),
+  REP_NO_SHOW_MODE: z.string().regex(REP_NO_SHOW_MODE_RE),
+  REP_NO_SHOW_SINCE: z.iso.datetime({ offset: true }),
+  REP_NO_SHOW_SF_TASK: z.string().regex(ON_OFF_RE),
+  SF_LEAD_OWNER_SYNC: z.string().regex(ON_OFF_RE),
+  SF_LEAD_ID_MATCH: z.string().regex(ON_OFF_RE),
 } as const;
 
 const rules = integrationValueRules;
@@ -118,6 +126,9 @@ const schema = z.object({
 
   N8N_BASE_URL: z.string().url().default("https://api.bigthinkcapital.com"),
   N8N_LEAD_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/lead"),
+  // "BTC Scheduler - SF Lead Actions" (owner sync, rep no-show reads and Tasks). Same base URL
+  // and signing secret as the lead workflow.
+  N8N_LEAD_ACTION_WEBHOOK_PATH: z.string().default("/webhook/btc-scheduler/lead-action"),
   N8N_SIGNING_SECRET: rules.N8N_SIGNING_SECRET.optional(),
   // Account-manager lookup for the public home page (n8n workflow "BTC Scheduler - Account
   // Manager Lookup"). The app sends N8N_LOOKUP_TOKEN as a bearer token; without it the home
@@ -127,6 +138,13 @@ const schema = z.object({
   SF_SYNC_SIGNING_SECRET: rules.SF_SYNC_SIGNING_SECRET.optional(),
   SF_QUEUE_PUSH_BEARER: rules.SF_QUEUE_PUSH_BEARER.optional(),
   SF_LEAD_MAX_ATTEMPTS: z.coerce.number().int().positive().default(8),
+  // Launch switches (src/server/settings/switches.ts). Admin > Settings overrides these; unset
+  // means the deploy value: rep no-show mode off, Task on, owner sync off, Lead Id match off.
+  REP_NO_SHOW_MODE: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_MODE.optional()),
+  REP_NO_SHOW_SINCE: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_SINCE.optional()),
+  REP_NO_SHOW_SF_TASK: z.preprocess(trimmedOrUndefined, rules.REP_NO_SHOW_SF_TASK.optional()),
+  SF_LEAD_OWNER_SYNC: z.preprocess(trimmedOrUndefined, rules.SF_LEAD_OWNER_SYNC.optional()),
+  SF_LEAD_ID_MATCH: z.preprocess(trimmedOrUndefined, rules.SF_LEAD_ID_MATCH.optional()),
   QUEUE_POLL_STALE_MINUTES: z.coerce.number().int().positive().default(10),
 });
 
```

Modify `src/server/settings/keys.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/settings/keys.ts
+++ b/src/server/settings/keys.ts
@@ -6,11 +6,11 @@ import { integrationValueRules } from "@/server/env";
  * The integration keys that Admin > Settings manages, how they are grouped on the page, and
  * how a submitted value is validated. The list must match the check constraints of
  * app.integration_settings (migrations 20261112120000_integration_settings.sql,
- * 20261113120000_twilio_settings.sql, 20261116120000_home_routing.sql and
- * 20261202150000_slack_booking_notices.sql).
+ * 20261113120000_twilio_settings.sql, 20261116120000_home_routing.sql,
+ * 20261202150000_slack_booking_notices.sql and 20261209120700_launch_settings_keys.sql).
  *
  * URLs the app sends signed requests to (N8N_BASE_URL, N8N_LEAD_WEBHOOK_PATH,
- * N8N_LOOKUP_WEBHOOK_PATH) and bootstrap
+ * N8N_LEAD_ACTION_WEBHOOK_PATH, N8N_LOOKUP_WEBHOOK_PATH) and bootstrap
  * secrets are deliberately not managed here: they stay in the Vercel environment.
  */
 
@@ -39,6 +39,11 @@ export const PLAIN_KEYS = [
   "SLACK_BOOKINGS_CHANNEL",
   "SLACK_HOST_DMS",
   "TURNSTILE_SITE_KEY",
+  "REP_NO_SHOW_MODE",
+  "REP_NO_SHOW_SINCE",
+  "REP_NO_SHOW_SF_TASK",
+  "SF_LEAD_OWNER_SYNC",
+  "SF_LEAD_ID_MATCH",
 ] as const;
 
 export const MANAGED_KEYS = [...SECRET_KEYS, ...PLAIN_KEYS] as const;
@@ -163,9 +168,52 @@ export const KEY_INFO: Record<ManagedKey, KeyInfo> = {
     label: "Queue push bearer token",
     hint: "Verifies queue pushes from the Salesforce Flow (Authorization: Bearer). Must equal the Token parameter of the External Credential.",
   },
+  REP_NO_SHOW_MODE: {
+    label: "Rep no-show checks",
+    hint: "Off: no checks. Record: bookings are checked 30 minutes after the end and results are visible to admins and managers only; nothing is sent. Notify: rep no-shows are also messaged to the rep and the admin channel, written to Salesforce (when the Task switch is on) and sent to webhooks. Needs the start time below. Unset: off.",
+    invalid: "Choose Off, Record or Notify.",
+    options: [
+      { value: "off", label: "Off" },
+      { value: "record", label: "Record (admins and managers only)" },
+      { value: "notify", label: "Notify" },
+    ],
+  },
+  REP_NO_SHOW_SINCE: {
+    label: "Check meetings that end after",
+    hint: "ISO date and time, for example 2026-12-10T03:00:00Z. Meetings that ended before it are never checked. Required before the checks are turned on, and at most 24 hours in the past when saved.",
+    invalid: "Use an ISO date and time with a zone, for example 2026-12-10T03:00:00Z.",
+    placeholder: "2026-12-10T03:00:00Z",
+  },
+  REP_NO_SHOW_SF_TASK: {
+    label: "Salesforce Task for rep no-shows",
+    hint: "In Notify mode, whether a completed \"BTC Scheduler: Rep No-Show\" Task is added to the Lead. Unset: on.",
+    invalid: "Choose On or Off.",
+    options: [
+      { value: "on", label: "On" },
+      { value: "off", label: "Off" },
+    ],
+  },
+  SF_LEAD_OWNER_SYNC: {
+    label: "Salesforce owner sync on host changes",
+    hint: "On: when an admin or team admin changes the host of a meeting on a page with \"Change the Salesforce Lead owner when the host changes\" turned on, the new host becomes the Lead owner. Off stops these changes; Lead Create still sets the owner on later lead jobs. Unset: off.",
+    invalid: "Choose On or Off.",
+    options: [
+      { value: "on", label: "On" },
+      { value: "off", label: "Off" },
+    ],
+  },
+  SF_LEAD_ID_MATCH: {
+    label: "Match API bookings by Salesforce Lead Id",
+    hint: "On: an API booking with a Salesforce Lead Id is sent to Lead Create with that Id, which updates that Lead only. Turn on only after the updated Lead Create workflow passed its tests, and off before Lead Create is restored from a backup. Unset: off.",
+    invalid: "Choose On or Off.",
+    options: [
+      { value: "on", label: "On" },
+      { value: "off", label: "Off" },
+    ],
+  },
 };
 
-export type SettingGroupId = "email" | "twilio" | "sms" | "slack" | "turnstile" | "salesforce";
+export type SettingGroupId = "email" | "twilio" | "sms" | "slack" | "turnstile" | "salesforce" | "launch";
 
 export type SettingGroup = { id: SettingGroupId; title: string; description: string; keys: readonly ManagedKey[] };
 
@@ -201,6 +249,12 @@ export const SETTING_GROUPS: readonly SettingGroup[] = [
     description: "Shared secrets for requests between the app, n8n and Salesforce. The n8n URLs stay in Vercel.",
     keys: ["N8N_SIGNING_SECRET", "N8N_LOOKUP_TOKEN", "SF_SYNC_SIGNING_SECRET", "SF_QUEUE_PUSH_BEARER"],
   },
+  {
+    id: "launch",
+    title: "Salesforce owner sync and no-shows",
+    description: "Switches for features that write to Salesforce or judge reps. Each can be turned off at any time without a deploy.",
+    keys: ["SF_LEAD_OWNER_SYNC", "SF_LEAD_ID_MATCH", "REP_NO_SHOW_MODE", "REP_NO_SHOW_SINCE", "REP_NO_SHOW_SF_TASK"],
+  },
 ];
 
 /** Longest value the panel accepts. */
@@ -224,15 +278,23 @@ export type ParsedValue = { ok: true; value: string } | { ok: false; error: stri
  */
 const TURNSTILE_TEST_KEY = /^[1-3]x0+[A-F]{2}$/;
 
+/** How far in the past REP_NO_SHOW_SINCE may be when it is saved. */
+export const REP_NO_SHOW_SINCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
+
+export const REP_NO_SHOW_SINCE_TOO_OLD_MESSAGE =
+  "Use a time no more than 24 hours in the past, so turning the checks on never judges older meetings.";
+
 export const TURNSTILE_TEST_KEY_MESSAGE =
   "This is a Cloudflare Turnstile test key. Test keys either let every request pass or block every booking, so they are not accepted in production. Use the keys of your Turnstile widget.";
 
 /**
  * Validates a submitted value: trimmed, not empty, at most MAX_VALUE_LENGTH characters, no
  * control characters, and accepted by the same rule env.ts applies to the variable. In
- * production, Cloudflare's Turnstile test keys are refused as well.
+ * production, Cloudflare's Turnstile test keys are refused as well. REP_NO_SHOW_SINCE may be at
+ * most 24 hours in the past (`now`, default the current time). Switch values are stored in
+ * lower case.
  */
-export function parseSettingValue(key: ManagedKey, raw: unknown, opts: { production?: boolean } = {}): ParsedValue {
+export function parseSettingValue(key: ManagedKey, raw: unknown, opts: { production?: boolean; now?: Date } = {}): ParsedValue {
   const base = baseValue.safeParse(raw);
   if (!base.success) return { ok: false, error: base.error.issues[0]?.message ?? "Enter a value." };
   const rule = integrationValueRules[key].safeParse(base.data);
@@ -241,6 +303,13 @@ export function parseSettingValue(key: ManagedKey, raw: unknown, opts: { product
   if (production && (key === "TURNSTILE_SECRET_KEY" || key === "TURNSTILE_SITE_KEY") && TURNSTILE_TEST_KEY.test(base.data)) {
     return { ok: false, error: TURNSTILE_TEST_KEY_MESSAGE };
   }
+  if (key === "REP_NO_SHOW_SINCE") {
+    const now = (opts.now ?? new Date()).getTime();
+    if (Date.parse(base.data) < now - REP_NO_SHOW_SINCE_MAX_AGE_MS) return { ok: false, error: REP_NO_SHOW_SINCE_TOO_OLD_MESSAGE };
+  }
+  if (key === "REP_NO_SHOW_MODE" || key === "REP_NO_SHOW_SF_TASK" || key === "SF_LEAD_OWNER_SYNC" || key === "SF_LEAD_ID_MATCH") {
+    return { ok: true, value: base.data.toLowerCase() };
+  }
   return { ok: true, value: base.data };
 }
 
@@ -263,6 +332,7 @@ export const BOOTSTRAP_KEYS: readonly { name: string; required: boolean }[] = [
   { name: "ALLOWED_EMAIL_DOMAINS", required: false },
   { name: "N8N_BASE_URL", required: false },
   { name: "N8N_LEAD_WEBHOOK_PATH", required: false },
+  { name: "N8N_LEAD_ACTION_WEBHOOK_PATH", required: false },
   { name: "N8N_LOOKUP_WEBHOOK_PATH", required: false },
 ];
 
```

Modify `src/server/settings/integrations.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/settings/integrations.ts
+++ b/src/server/settings/integrations.ts
@@ -38,6 +38,11 @@ export type IntegrationConfig = {
   N8N_LOOKUP_TOKEN: string | undefined;
   SF_SYNC_SIGNING_SECRET: string | undefined;
   SF_QUEUE_PUSH_BEARER: string | undefined;
+  REP_NO_SHOW_MODE: string | undefined;
+  REP_NO_SHOW_SINCE: string | undefined;
+  REP_NO_SHOW_SF_TASK: string | undefined;
+  SF_LEAD_OWNER_SYNC: string | undefined;
+  SF_LEAD_ID_MATCH: string | undefined;
   /**
    * Keys whose Admin > Settings value could not be determined on this instance: the table
    * could not be read and no earlier read had succeeded, or the stored secret does not
@@ -254,6 +259,11 @@ export async function integrationSettings(opts: { fresh?: boolean } = {}): Promi
     N8N_LOOKUP_TOKEN: p.N8N_LOOKUP_TOKEN ?? e.N8N_LOOKUP_TOKEN,
     SF_SYNC_SIGNING_SECRET: p.SF_SYNC_SIGNING_SECRET ?? e.SF_SYNC_SIGNING_SECRET,
     SF_QUEUE_PUSH_BEARER: p.SF_QUEUE_PUSH_BEARER ?? e.SF_QUEUE_PUSH_BEARER,
+    REP_NO_SHOW_MODE: p.REP_NO_SHOW_MODE ?? e.REP_NO_SHOW_MODE,
+    REP_NO_SHOW_SINCE: p.REP_NO_SHOW_SINCE ?? e.REP_NO_SHOW_SINCE,
+    REP_NO_SHOW_SF_TASK: p.REP_NO_SHOW_SF_TASK ?? e.REP_NO_SHOW_SF_TASK,
+    SF_LEAD_OWNER_SYNC: p.SF_LEAD_OWNER_SYNC ?? e.SF_LEAD_OWNER_SYNC,
+    SF_LEAD_ID_MATCH: p.SF_LEAD_ID_MATCH ?? e.SF_LEAD_ID_MATCH,
     unavailable: panel.known ? panel.unreadable : MANAGED_KEYS,
   };
 }
```

Create `src/server/settings/switches.ts`:

```ts
import "server-only";
import type { Db } from "@/server/db/client";
import { env } from "@/server/env";
import { integrationSettings } from "@/server/settings/integrations";

/**
 * Launch switches (spec section 12), set in Admin > Settings (group "Salesforce owner sync and
 * no-shows") or in Vercel. Unset values give the deploy values: rep no-show mode off, the rep
 * no-show Task on, owner sync off, Lead Id match off.
 *
 * - launchSwitches(): through integrationSettings() (30-second cache). Use it in job handlers,
 *   cron routes and pages.
 * - launchSwitchesIn(db): reads the plain values on `db` directly. Use it inside an open
 *   transaction (for example the swap transaction), so queuing never waits for a second pooled
 *   connection, the same reason bookingNotifyConfig() reads on its caller's connection.
 *
 * Rep no-show checks need REP_NO_SHOW_SINCE: while it is missing or not a valid instant, the
 * effective mode is "off" whatever REP_NO_SHOW_MODE says.
 */

export const LAUNCH_SWITCH_KEYS = [
  "REP_NO_SHOW_MODE",
  "REP_NO_SHOW_SINCE",
  "REP_NO_SHOW_SF_TASK",
  "SF_LEAD_OWNER_SYNC",
  "SF_LEAD_ID_MATCH",
] as const;
export type LaunchSwitchKey = (typeof LAUNCH_SWITCH_KEYS)[number];

export type RepNoShowMode = "off" | "record" | "notify";

export type LaunchSwitches = {
  /** Effective mode: "off" while repNoShowSince is null. */
  repNoShowMode: RepNoShowMode;
  /** The configured mode, before the REP_NO_SHOW_SINCE rule. */
  repNoShowModeSetting: RepNoShowMode;
  /** Meetings that ended before this instant are never checked. */
  repNoShowSince: Date | null;
  /** In notify mode, whether the Salesforce Task is written. */
  repNoShowSfTask: boolean;
  /** Global kill switch of the Lead owner sync on host changes. */
  sfLeadOwnerSync: boolean;
  /** Whether API bookings with a requested Lead Id send leadId to Lead Create. */
  sfLeadIdMatch: boolean;
};

export type LaunchSwitchValues = Partial<Record<LaunchSwitchKey, string | null | undefined>>;

function onOff(value: string | null | undefined, fallback: boolean): boolean {
  const v = value?.trim().toLowerCase();
  if (v === "on") return true;
  if (v === "off") return false;
  return fallback;
}

function mode(value: string | null | undefined): RepNoShowMode {
  const v = value?.trim().toLowerCase();
  return v === "record" || v === "notify" ? v : "off";
}

function instant(value: string | null | undefined): Date | null {
  if (!value?.trim()) return null;
  const ms = Date.parse(value.trim());
  return Number.isFinite(ms) ? new Date(ms) : null;
}

/** The switches for raw values. Unknown or empty values give the deploy values. */
export function parseLaunchSwitches(values: LaunchSwitchValues): LaunchSwitches {
  const since = instant(values.REP_NO_SHOW_SINCE);
  const setting = mode(values.REP_NO_SHOW_MODE);
  return {
    repNoShowMode: since ? setting : "off",
    repNoShowModeSetting: setting,
    repNoShowSince: since,
    repNoShowSfTask: onOff(values.REP_NO_SHOW_SF_TASK, true),
    sfLeadOwnerSync: onOff(values.SF_LEAD_OWNER_SYNC, false),
    sfLeadIdMatch: onOff(values.SF_LEAD_ID_MATCH, false),
  };
}

/**
 * Why a set of switch values cannot be saved, or null. Used by Admin > Settings when a value
 * of REP_NO_SHOW_MODE or REP_NO_SHOW_SINCE is saved or removed.
 */
export function launchSwitchProblem(values: LaunchSwitchValues): string | null {
  const s = parseLaunchSwitches(values);
  if (s.repNoShowModeSetting !== "off" && !s.repNoShowSince) {
    return 'Set "Check meetings that end after" before turning rep no-show checks on, and keep it while they are on.';
  }
  return null;
}

/** The switches as integrationSettings() resolves them (Admin > Settings, else Vercel). */
export async function launchSwitches(opts: { fresh?: boolean } = {}): Promise<LaunchSwitches> {
  const cfg = await integrationSettings(opts);
  return parseLaunchSwitches({
    REP_NO_SHOW_MODE: cfg.REP_NO_SHOW_MODE,
    REP_NO_SHOW_SINCE: cfg.REP_NO_SHOW_SINCE,
    REP_NO_SHOW_SF_TASK: cfg.REP_NO_SHOW_SF_TASK,
    SF_LEAD_OWNER_SYNC: cfg.SF_LEAD_OWNER_SYNC,
    SF_LEAD_ID_MATCH: cfg.SF_LEAD_ID_MATCH,
  });
}

/** The raw switch values read on `db`: the Admin > Settings value, else the Vercel value. */
export async function launchSwitchValuesIn(db: Db): Promise<LaunchSwitchValues> {
  const rows = await db<{ key: string; value_plain: string | null }[]>`
    select key, value_plain from app.integration_settings
    where key = any(${[...LAUNCH_SWITCH_KEYS]}::text[]) and not is_secret
  `;
  const panel = new Map(rows.map((r) => [r.key, r.value_plain ?? undefined]));
  const e = env();
  const values: LaunchSwitchValues = {};
  for (const key of LAUNCH_SWITCH_KEYS) values[key] = panel.get(key) ?? e[key];
  return values;
}

/** The switches read on `db` (normally an open transaction), with the Vercel values as fallback. */
export async function launchSwitchesIn(db: Db): Promise<LaunchSwitches> {
  return parseLaunchSwitches(await launchSwitchValuesIn(db));
}
```

Modify `src/server/settings/admin.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/settings/admin.ts
+++ b/src/server/settings/admin.ts
@@ -5,6 +5,7 @@ import { encryptSecret } from "@/server/crypto/aes";
 import type { SessionUser } from "@/server/auth/session";
 import { environmentState, invalidateIntegrationSettings, panelReadStatus, type SettingSource } from "@/server/settings/integrations";
 import { isManagedKey, isSecretKey, KEY_INFO, last4, parseSettingValue, settingAad, type ManagedKey, MANAGED_KEYS } from "@/server/settings/keys";
+import { launchSwitchProblem, launchSwitchValuesIn } from "@/server/settings/switches";
 
 /**
  * Admin > Settings: set, replace and remove integration keys. Every function runs as the
@@ -69,6 +70,16 @@ async function requireAdmin(tx: Tx): Promise<void> {
   if (!row?.ok) throw new SettingsError("forbidden", "Admin access required.");
 }
 
+/**
+ * Refuses a change of REP_NO_SHOW_MODE or REP_NO_SHOW_SINCE that would leave rep no-show checks
+ * on without a start time. `next` is the value the key would have after the change.
+ */
+async function checkLaunchSwitches(tx: Tx, key: ManagedKey, next: string | null | undefined): Promise<void> {
+  if (key !== "REP_NO_SHOW_MODE" && key !== "REP_NO_SHOW_SINCE") return;
+  const problem = launchSwitchProblem({ ...(await launchSwitchValuesIn(tx)), [key]: next });
+  if (problem) throw new SettingsError("invalid", problem);
+}
+
 function parseKey(key: unknown): ManagedKey {
   if (!isManagedKey(key)) throw new SettingsError("unknown_key", "Unknown setting.");
   return key;
@@ -149,6 +160,7 @@ export async function setIntegrationSetting(user: SessionUser, keyInput: unknown
   try {
     await withUser(user.id, async (tx) => {
       await requireAdmin(tx);
+      await checkLaunchSwitches(tx, key, value);
       const [existing] = await tx<{ last4: string | null }[]>`
         select last4 from app.integration_settings where key = ${key} for update
       `;
@@ -193,6 +205,7 @@ export async function removeIntegrationSetting(user: SessionUser, keyInput: unkn
   try {
     await withUser(user.id, async (tx) => {
       await requireAdmin(tx);
+      await checkLaunchSwitches(tx, key, environmentState(key).value);
       const [existing] = await tx<{ last4: string | null }[]>`
         delete from app.integration_settings where key = ${key} returning last4
       `;
```

Modify `.env.example`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/.env.example
+++ b/.env.example
@@ -127,6 +127,8 @@ TWILIO_FROM_NUMBER=
 # ---------------------------------------------------------------------------
 N8N_BASE_URL=https://api.bigthinkcapital.com
 N8N_LEAD_WEBHOOK_PATH=/webhook/btc-scheduler/lead
+# "BTC Scheduler - SF Lead Actions" (owner sync, rep no-show reads and Tasks), same base URL and secret.
+N8N_LEAD_ACTION_WEBHOOK_PATH=/webhook/btc-scheduler/lead-action
 # Account-manager lookup used by the public home page (n8n/account-manager-lookup.json).
 N8N_LOOKUP_WEBHOOK_PATH=/webhook/btc-scheduler/lookup
 # Bearer token sent to that workflow, at least 32 characters. Must equal the value of the
@@ -145,5 +147,13 @@ SF_QUEUE_PUSH_BEARER=
 # raised to 8). Retries wait 1, 5 and 30 minutes, then 2, 4, 8 and 12 hours, so 8 attempts
 # span about 26.6 hours; each further attempt adds 12 hours.
 SF_LEAD_MAX_ATTEMPTS=8
+# Launch switches; Admin > Settings overrides them. Unset gives the deploy values: rep no-show
+# checks off, rep no-show Task on, owner sync off, Lead Id match off. REP_NO_SHOW_SINCE (an ISO
+# instant) is required before REP_NO_SHOW_MODE can be record or notify.
+REP_NO_SHOW_MODE=
+REP_NO_SHOW_SINCE=
+REP_NO_SHOW_SF_TASK=
+SF_LEAD_OWNER_SYNC=
+SF_LEAD_ID_MATCH=
 # Teams whose last queue snapshot is older than this are flagged as stale.
 QUEUE_POLL_STALE_MINUTES=10
```

- [ ] **Step 4: Run the tests**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/integration-settings.test.ts tests/unit/launch-switches.test.ts
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-switches.test.ts tests/integration/integration-settings.test.ts tests/integration/audit-settings.test.ts
```

Expected: PASS (unit: integration-settings 18 tests, launch-switches 5; integration: launch-switches 6, integration-settings 32, audit-settings unchanged). The Admin > Settings page shows the new group without page changes (it renders `SETTING_GROUPS`).

- [ ] **Step 5: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add supabase/migrations/20261209120700_launch_settings_keys.sql \
  src/server/env.ts \
  src/server/settings/keys.ts \
  src/server/settings/integrations.ts \
  src/server/settings/switches.ts \
  src/server/settings/admin.ts \
  .env.example \
  tests/unit/integration-settings.test.ts \
  tests/unit/launch-switches.test.ts \
  tests/integration/launch-switches.test.ts
git commit -F - <<'EOF'
Add the launch switches to Admin > Settings

REP_NO_SHOW_MODE, REP_NO_SHOW_SINCE, REP_NO_SHOW_SF_TASK, SF_LEAD_OWNER_SYNC and
SF_LEAD_ID_MATCH, with deploy values when unset, a typed reader for jobs and one for open
transactions, and save rules that keep rep no-show checks off without a start time. Adds
the N8N_LEAD_ACTION_WEBHOOK_PATH environment variable.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A7: Audit actions and labels

**Files:**
- Modify: `src/server/booking/audit.ts`, `src/lib/audit-diff.ts`
- Test: `tests/unit/audit-diff.test.ts` (modify)

**Interfaces:**
- Consumes: existing `writeAudit()`, `writeBookingAudit()`.
- Produces (overview, contract C10): `BookingAuditAction` gains `booking.salesforce_owner`, `booking.salesforce_owner_resync`, `booking.merchant_no_show`, `booking.merchant_no_show_undo`, `booking.rep_no_show`, `booking.rep_no_show_clear`, `booking.rep_no_show_keep`; `ADMIN_ONLY_AUDIT_ENTITY`, `type AdminOnlyAuditAction`, `writeAdminOnlyAudit(db, { action, entityId, actorUserId, via?, before?, after? })`; labels for every new action in `actionLabel()`.

- [ ] **Step 1: Write the failing test**

Modify `tests/unit/audit-diff.test.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/tests/unit/audit-diff.test.ts
+++ b/tests/unit/audit-diff.test.ts
@@ -52,6 +52,11 @@ describe("labels and values", () => {
 
   it("names actions, actors and channels", () => {
     expect(actionLabel("booking.reassign")).toBe("Host reassigned");
+    expect(actionLabel("booking.merchant_no_show")).toBe("Merchant no-show marked");
+    expect(actionLabel("booking.rep_no_show_clear")).toBe("Rep no-show cleared");
+    expect(actionLabel("booking_swap.detail")).toBe("Host change with Assign anyway (reason)");
+    expect(actionLabel("sf_job.retry_bulk")).toBe("Salesforce jobs retried in bulk");
+    expect(actionLabel("user.salesforce_link")).toBe("Salesforce user override changed");
     expect(actionLabel("team.create")).toBe("team.create");
     expect(actorLabel(null, "public")).toBe("Invitee");
     expect(actorLabel(null, "system")).toBe("System");
@@ -101,3 +106,22 @@ describe("actorLabel for changes made while an admin was signed in as someone",
     expect(actorLabel(null, "public", "Ada Admin")).toBe("Invitee");
   });
 });
+
+describe("launch audit actions", () => {
+  it("labels every launch action", async () => {
+    const { ADMIN_ONLY_AUDIT_ENTITY } = await import("@/server/booking/audit");
+    const booking = [
+      "booking.salesforce_owner",
+      "booking.salesforce_owner_resync",
+      "booking.merchant_no_show",
+      "booking.merchant_no_show_undo",
+      "booking.rep_no_show",
+      "booking.rep_no_show_clear",
+      "booking.rep_no_show_keep",
+    ];
+    for (const action of [...booking, ...Object.keys(ADMIN_ONLY_AUDIT_ENTITY), "user.salesforce_link"]) {
+      expect(actionLabel(action), action).not.toBe(action);
+    }
+    expect(new Set(Object.values(ADMIN_ONLY_AUDIT_ENTITY))).toEqual(new Set(["booking_swap", "rep_no_show", "sf_job"]));
+  });
+});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/audit-diff.test.ts`
Expected: FAIL: `expected 'booking.merchant_no_show' to be 'Merchant no-show marked'`.

- [ ] **Step 3: Implement**

Modify `src/server/booking/audit.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/booking/audit.ts
+++ b/src/server/booking/audit.ts
@@ -14,7 +14,63 @@ import { writeAudit, type AuditVia } from "@/server/audit";
  * tokens, invitee contact details or answers. Bookings copied by the Calendly import get no
  * per-booking entries; the import run writes import.calendly.* entries instead.
  */
-export type BookingAuditAction = "booking.create" | "booking.reschedule" | "booking.cancel" | "booking.reassign" | "booking.flag";
+export type BookingAuditAction =
+  | "booking.create"
+  | "booking.reschedule"
+  | "booking.cancel"
+  | "booking.reassign"
+  | "booking.flag"
+  // Launch APIs (spec section 11). Readable by anyone who can read the booking.
+  | "booking.salesforce_owner"
+  | "booking.salesforce_owner_resync"
+  | "booking.merchant_no_show"
+  | "booking.merchant_no_show_undo"
+  | "booking.rep_no_show"
+  | "booking.rep_no_show_clear"
+  | "booking.rep_no_show_keep";
+
+/**
+ * Admin-only audit actions and their entity types (spec section 11). Entries whose entity type
+ * is not "booking" are not part of a booking's history; audit_log_select limits them to
+ * managers and admins, and booking_swap entries to admins.
+ */
+export const ADMIN_ONLY_AUDIT_ENTITY = {
+  "booking_swap.detail": "booking_swap",
+  "booking_swap.owner_override": "booking_swap",
+  "rep_no_show.dispute": "rep_no_show",
+  "rep_no_show.recorded": "rep_no_show",
+  "rep_no_show.clear": "rep_no_show",
+  "rep_no_show.keep": "rep_no_show",
+  "sf_job.retry": "sf_job",
+  "sf_job.retry_bulk": "sf_job",
+} as const;
+export type AdminOnlyAuditAction = keyof typeof ADMIN_ONLY_AUDIT_ENTITY;
+
+/**
+ * Writes an admin-only entry in the caller's transaction. entityId: the swap id (booking_swap),
+ * the booking_no_shows row id (rep_no_show), the job id or the kind (sf_job).
+ */
+export async function writeAdminOnlyAudit(
+  db: Db,
+  e: {
+    action: AdminOnlyAuditAction;
+    entityId: string;
+    actorUserId: string | null;
+    via?: AuditVia;
+    before?: Record<string, unknown> | null;
+    after?: Record<string, unknown> | null;
+  },
+): Promise<void> {
+  await writeAudit(db, {
+    actorUserId: e.actorUserId,
+    action: e.action,
+    entityType: ADMIN_ONLY_AUDIT_ENTITY[e.action],
+    entityId: e.entityId,
+    before: e.before ?? undefined,
+    after: e.after ?? undefined,
+    via: e.via ?? (e.actorUserId ? undefined : "system"),
+  });
+}
 
 export async function writeBookingAudit(
   db: Db,
```

Modify `src/lib/audit-diff.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/lib/audit-diff.ts
+++ b/src/lib/audit-diff.ts
@@ -105,6 +105,23 @@ const BOOKING_ACTIONS: Record<string, string> = {
   "booking.cancel": "Cancelled",
   "booking.reassign": "Host reassigned",
   "booking.flag": "Flagged for review",
+  "booking.salesforce_owner": "Salesforce owner sync",
+  "booking.salesforce_owner_resync": "Salesforce owner re-sync requested",
+  "booking.merchant_no_show": "Merchant no-show marked",
+  "booking.merchant_no_show_undo": "Merchant no-show undone",
+  "booking.rep_no_show": "Rep no-show recorded",
+  "booking.rep_no_show_clear": "Rep no-show cleared",
+  "booking.rep_no_show_keep": "Rep no-show kept after review",
+  // Admin-only entries (admin audit log only).
+  "booking_swap.detail": "Host change with Assign anyway (reason)",
+  "booking_swap.owner_override": "Salesforce owner override (reason)",
+  "rep_no_show.dispute": "Rep no-show disputed",
+  "rep_no_show.recorded": "Rep no-show recorded (shadow)",
+  "rep_no_show.clear": "Shadow rep no-show cleared",
+  "rep_no_show.keep": "Shadow rep no-show kept after review",
+  "sf_job.retry": "Salesforce job retried",
+  "sf_job.retry_bulk": "Salesforce jobs retried in bulk",
+  "user.salesforce_link": "Salesforce user override changed",
 };
 
 /** A readable label for an action; unknown actions are shown as stored. */
```

- [ ] **Step 4: Run the test**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/audit-diff.test.ts`
Expected: PASS (12 tests). Then `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass).

- [ ] **Step 5: Commit**

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/server/booking/audit.ts \
  src/lib/audit-diff.ts \
  tests/unit/audit-diff.test.ts
git commit -F - <<'EOF'
Add the launch audit actions and their labels

Booking entries for owner syncs and no-shows, admin-only entries (booking_swap,
rep_no_show, sf_job) with writeAdminOnlyAudit(), and readable labels for every new action.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A8: n8n Lead Actions contract and client

**Files:**
- Create: `src/server/salesforce/lead-actions.ts`, `src/server/salesforce/n8n-client.ts`
- Modify: `src/server/salesforce/readiness.ts`
- Test: `tests/unit/lead-actions-contract.test.ts`, `tests/integration/n8n-lead-actions-client.test.ts`, `tests/unit/salesforce-bulk.test.ts` (modify)

**Interfaces:**
- Consumes: `env().N8N_LEAD_ACTION_WEBHOOK_PATH` (Task A6), `signRequest()`, `integrationSettings()`, `sfLeadRetryDelaySeconds()`, `RetryAfterError`, `PermanentJobError`.
- Produces (overview, contract C5): request types `ChangeOwnerRequest`, `LeadStatusRequest`, `CreateTaskRequest`, `ClearTaskRequest`, `SfUserRef`, `leadActionRequestSchema`, `leadActionKey`, `soqlDateTime()`; response schemas and types `ChangeOwnerResponse`, `LeadStatusResponse`, `LeadChange`, `CreateTaskResponse`, `ClearTaskResponse`, `CHANGE_OWNER_SKIP_REASONS`; `postLeadAction(body, deps?)`, `type LeadActionDeps`, `type LeadActionOutcome`, `LEAD_ACTION_TIMEOUT_MS`, `N8nTransientError`, `throwLeadActionFailure(outcome, job, result?)`, `leadActionSummary()`; `n8nLeadActionUrl()` and `leadActionUrl` / `leadActionPath` in the readiness check.

The client test is an integration test because `postLeadAction` reads the signing secret through `integrationSettings()`.

- [ ] **Step 1: Write the failing tests**

Create `tests/unit/lead-actions-contract.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  changeOwnerResponseSchema,
  leadActionKey,
  leadActionRequestSchema,
  soqlDateTime,
  type ChangeOwnerRequest,
  type ClearTaskRequest,
  type CreateTaskRequest,
  type LeadStatusRequest,
} from "@/server/salesforce/lead-actions";

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const REQUEST_ID = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";
const LEAD = "00Q5e00000AbCdEEAV";
const envelope = { source: "btc-scheduler" as const, contract: 1 as const, bookingId: BOOKING, leadId: LEAD };

const changeOwner: ChangeOwnerRequest = {
  ...envelope,
  action: "change_owner",
  idempotencyKey: leadActionKey.changeOwner(BOOKING, REQUEST_ID),
  newOwner: { email: "new.rep@bigthinkcapital.com", sfUserId: null },
  acceptableOwners: [
    { email: "old.rep@bigthinkcapital.com", sfUserId: null },
    { email: "new.rep@bigthinkcapital.com", sfUserId: "005Vy00000TpHNtIAN" },
  ],
  moveMeetingTask: true,
  overrideOwnerGuard: false,
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z" },
};
const leadStatus: LeadStatusRequest = {
  ...envelope,
  action: "lead_status",
  idempotencyKey: leadActionKey.leadStatus(BOOKING, 1),
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
};
const createTask: CreateTaskRequest = {
  ...envelope,
  action: "create_task",
  idempotencyKey: leadActionKey.createTask(BOOKING, REQUEST_ID),
  kind: "rep_no_show",
  owner: { email: "rep@bigthinkcapital.com", sfUserId: null },
  meeting: { startUtc: "2026-12-10T15:00:00Z", endUtc: "2026-12-10T15:30:00Z", timezone: "America/New_York" },
};
const clearTask: ClearTaskRequest = {
  ...envelope,
  action: "clear_task",
  idempotencyKey: leadActionKey.clearTask(BOOKING, REQUEST_ID),
  kind: "rep_no_show",
  taskId: "00THp00000xYzAbMAK",
};

describe("Lead Actions requests", () => {
  it("accepts one valid request of each action", () => {
    for (const r of [changeOwner, leadStatus, createTask, clearTask]) {
      expect(leadActionRequestSchema.safeParse(r).success, r.action).toBe(true);
    }
  });

  it("uses the agreed idempotency key formats", () => {
    expect(changeOwner.idempotencyKey).toBe(`${BOOKING}:sf_owner:${REQUEST_ID}`);
    expect(leadStatus.idempotencyKey).toBe(`${BOOKING}:rep_no_show_check:1`);
    expect(createTask.idempotencyKey).toBe(`${BOOKING}:sf_task:rep_no_show:${REQUEST_ID}`);
    expect(clearTask.idempotencyKey).toBe(`${BOOKING}:sf_task:rep_no_show_clear:${REQUEST_ID}`);
    expect(leadActionKey.followupStatus(BOOKING, REQUEST_ID)).toBe(`${BOOKING}:rep_no_show_followup:${REQUEST_ID}`);
  });

  it("refuses unknown fields, unknown actions and bad values", () => {
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, note: "hello" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, action: "delete_lead" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, since: "2026-12-10T15:00:00.000Z" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, leadId: "001Vy00000TpHNtIAN" }).success).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...changeOwner, acceptableOwners: [] }).success).toBe(false);
    expect(
      leadActionRequestSchema.safeParse({ ...changeOwner, acceptableOwners: Array.from({ length: 21 }, (_, i) => ({ email: `r${i}@bigthinkcapital.com`, sfUserId: null })) }).success,
    ).toBe(false);
    expect(leadActionRequestSchema.safeParse({ ...leadStatus, idempotencyKey: "short" }).success).toBe(false);
  });

  it("formats SOQL datetimes in UTC whole seconds", () => {
    expect(soqlDateTime(new Date("2026-12-10T10:00:00.789-05:00"))).toBe("2026-12-10T15:00:00Z");
  });
});

describe("change_owner response", () => {
  it("parses the documented answer and fills defaults", () => {
    const r = changeOwnerResponseSchema.parse({
      status: "updated",
      action: "change_owner",
      leadId: LEAD,
      reason: null,
      previousOwnerId: "005Vy00000a8wLRIAY",
      ownerId: "005Vy00000TpHNtIAN",
      ownerApplied: true,
      taskMoved: 1,
      retryable: false,
      problems: [],
    });
    expect(r).toMatchObject({ status: "updated", ownerApplied: true, taskMoved: 1, replayed: false, error: null });
  });

  it("keeps a skip reason and survives malformed optional parts", () => {
    const r = changeOwnerResponseSchema.parse({ status: "skipped", action: "change_owner", reason: "owner_changed_elsewhere", taskMoved: "one", ownerId: 5 });
    expect(r).toMatchObject({ status: "skipped", reason: "owner_changed_elsewhere", taskMoved: 0, ownerId: null });
  });
});
```

Create `tests/integration/n8n-lead-actions-client.test.ts`:

```ts
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { verifySignature } from "@/server/crypto/hmac";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { PermanentJobError, RetryAfterError, type AttemptLog } from "@/server/jobs/types";
import { N8nTransientError, postLeadAction, throwLeadActionFailure, type LeadActionFailure } from "@/server/salesforce/n8n-client";
import type { LeadStatusRequest } from "@/server/salesforce/lead-actions";

const SECRET = "test-n8n-signing-secret";
const URL_ = "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action";
const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const LEAD = "00Q5e00000AbCdEEAV";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
  resetIntegrationSettingsCache();
});

const request: LeadStatusRequest = {
  source: "btc-scheduler",
  contract: 1,
  action: "lead_status",
  idempotencyKey: `${BOOKING}:rep_no_show_check:1`,
  bookingId: BOOKING,
  leadId: LEAD,
  since: "2026-12-10T15:00:00Z",
  rep: { email: "rep@bigthinkcapital.com", sfUserId: null },
};

const okBody = {
  status: "ok",
  action: "lead_status",
  leadId: LEAD,
  lead: { isDeleted: false, merged: false, isConverted: false, status: "Working - Contacted", statusDetail: "Meeting Booked" },
  rep: { resolved: true, userIds: ["005Vy00000TpHNtIAN"] },
  owner: { atStart: "005Vy00000TpHNtIAN", now: "005Vy00000TpHNtIAN" },
  otherRecords: { openLeads: 0, contacts: 0 },
  changes: [],
  truncated: false,
  retryable: false,
  problems: [],
};

function respond(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

describe("postLeadAction", () => {
  it("signs the request and parses a lead_status answer", async () => {
    const { fetchImpl, calls } = respond(200, okBody);
    const logs: AttemptLog[] = [];
    const out = await postLeadAction(request, { fetch: fetchImpl, log: (e) => logs.push(e) });

    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.response.status).toBe("ok");
    expect(out.response.rep).toEqual({ resolved: true, userIds: ["005Vy00000TpHNtIAN"] });
    expect(out.response.lead?.statusDetail).toBe("Meeting Booked");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(URL_);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["idempotency-key"]).toBe(request.idempotencyKey);
    expect(verifySignature(SECRET, calls[0].init.body as string, headers["x-btc-timestamp"], headers["x-btc-signature"])).toEqual({ ok: true });

    // The attempt log names fields, never values.
    expect(logs).toEqual([
      { request: { method: "POST", url: URL_, action: "lead_status", fields: Object.keys(request).sort() } },
      { responseCode: 200 },
    ]);
    expect(JSON.stringify(logs)).not.toContain("rep@bigthinkcapital.com");
  });

  it("treats malformed optional parts as missing", async () => {
    const { fetchImpl } = respond(200, { ...okBody, otherRecords: "lots", lead: 7, changes: [{ field: "Status" }], problems: "x" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.response.otherRecords).toBeNull();
    expect(out.response.lead).toBeNull();
    expect(out.response.changes).toBeNull();
    expect(out.response.problems).toEqual([]);
  });

  it.each([
    [401, { status: "error", error: "bad signature", retryable: false }, true],
    [404, "Not Found", true],
    [500, "<html>error</html>", true],
    [503, { status: "error", error: "Salesforce unavailable", retryable: true }, true],
    [422, { status: "error", error: "invalid leadId", retryable: false }, false],
    [400, "bad request", false],
    [413, "too large", false],
  ])("classifies HTTP %i", async (status, body, transientExpected) => {
    const { fetchImpl } = respond(status, body);
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.transient).toBe(transientExpected);
    expect(out.httpStatus).toBe(status);
  });

  it("honours Retry-After on 429", async () => {
    const { fetchImpl } = respond(429, "slow down", { "retry-after": "42" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: 429, retryAfterSeconds: 42 });
  });

  it("treats a 2xx answer that does not match the action as transient", async () => {
    const { fetchImpl } = respond(200, { status: "created", action: "create_task" });
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: 200 });
  });

  it("treats a timeout as transient", async () => {
    const hanging = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      })) as unknown as typeof fetch;
    const out = await postLeadAction(request, { fetch: hanging, timeoutMs: 20 });
    expect(out).toMatchObject({ ok: false, transient: true, httpStatus: null, message: "n8n request failed: timed out" });
  });

  it("does not call n8n without a signing secret", async () => {
    vi.stubEnv("N8N_SIGNING_SECRET", "");
    resetEnvCache();
    const { fetchImpl, calls } = respond(200, okBody);
    const out = await postLeadAction(request, { fetch: fetchImpl });
    expect(out).toMatchObject({ ok: false, transient: true, message: "N8N_SIGNING_SECRET is not configured" });
    expect(calls).toHaveLength(0);
  });
});

describe("throwLeadActionFailure", () => {
  const base: LeadActionFailure = { ok: false, transient: true, httpStatus: 503, message: "n8n lead_status failed", retryAfterSeconds: null, body: null };

  it("throws a RetryAfterError on the lead retry schedule for transient failures", () => {
    let thrown: unknown;
    try {
      throwLeadActionFailure(base, { attempts: 1, max_attempts: 8 });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(N8nTransientError);
    expect(thrown).toBeInstanceOf(RetryAfterError);
    // First delay of the lead schedule: 60 seconds plus up to 10% jitter.
    expect((thrown as RetryAfterError).retryAfterSeconds).toBeGreaterThanOrEqual(60);
    expect((thrown as RetryAfterError).retryAfterSeconds).toBeLessThanOrEqual(66);
  });

  it("uses Retry-After when n8n sent one", () => {
    expect(() => throwLeadActionFailure({ ...base, retryAfterSeconds: 42 }, { attempts: 1, max_attempts: 8 })).toThrow(
      expect.objectContaining({ retryAfterSeconds: 42 }),
    );
  });

  it("throws a PermanentJobError with the result for permanent failures", () => {
    expect(() => throwLeadActionFailure({ ...base, transient: false }, { attempts: 1, max_attempts: 8 }, { status: "error" })).toThrow(
      PermanentJobError,
    );
  });
});
```

Modify `tests/unit/salesforce-bulk.test.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/tests/unit/salesforce-bulk.test.ts
+++ b/tests/unit/salesforce-bulk.test.ts
@@ -6,7 +6,7 @@ import {
   sfLeadRetryDelaySeconds,
   sfLeadRetryWindowSeconds,
 } from "@/server/salesforce/retry";
-import { checkN8nLeadConfig, n8nLeadUrl } from "@/server/salesforce/readiness";
+import { checkN8nLeadConfig, n8nLeadActionUrl, n8nLeadUrl } from "@/server/salesforce/readiness";
 import { mergeQuestionMappings, parsePageRef } from "@/server/salesforce/admin";
 
 const DAY = 24 * 3600;
@@ -37,10 +37,21 @@ describe("lead retry schedule", () => {
 });
 
 describe("n8n lead readiness", () => {
-  const ok = { signingSecret: "s".repeat(40), secretUnreadable: false, baseUrl: "https://api.bigthinkcapital.com/", leadPath: "/webhook/btc-scheduler/lead" };
+  const ok = {
+    signingSecret: "s".repeat(40),
+    secretUnreadable: false,
+    baseUrl: "https://api.bigthinkcapital.com/",
+    leadPath: "/webhook/btc-scheduler/lead",
+    leadActionPath: "/webhook/btc-scheduler/lead-action",
+  };
 
-  it("is ready with a secret and a valid URL", () => {
-    expect(checkN8nLeadConfig(ok)).toEqual({ ready: true, problems: [], leadUrl: "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead" });
+  it("is ready with a secret and valid URLs", () => {
+    expect(checkN8nLeadConfig(ok)).toEqual({
+      ready: true,
+      problems: [],
+      leadUrl: "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead",
+      leadActionUrl: "https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action",
+    });
     expect(n8nLeadUrl({ N8N_BASE_URL: "https://n8n.example.com//", N8N_LEAD_WEBHOOK_PATH: "/x" })).toBe("https://n8n.example.com/x");
   });
 
@@ -59,6 +70,12 @@ describe("n8n lead readiness", () => {
     expect(checkN8nLeadConfig({ ...ok, leadPath: "webhook/lead" }).problems[0]).toMatch(/must start with/);
     expect(checkN8nLeadConfig({ ...ok, baseUrl: "ftp://n8n.example.com" }).ready).toBe(false);
   });
+
+  it("warns when the lead action URL is not usable", () => {
+    expect(checkN8nLeadConfig({ ...ok, leadActionPath: "" }).problems[0]).toMatch(/N8N_LEAD_ACTION_WEBHOOK_PATH/);
+    expect(checkN8nLeadConfig({ ...ok, leadActionPath: "webhook/lead-action" }).problems[0]).toMatch(/must start with/);
+    expect(n8nLeadActionUrl({ N8N_BASE_URL: "https://n8n.example.com/", N8N_LEAD_ACTION_WEBHOOK_PATH: "/a" })).toBe("https://n8n.example.com/a");
+  });
 });
 
 describe("parsePageRef", () => {
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/lead-actions-contract.test.ts tests/unit/salesforce-bulk.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/salesforce/lead-actions"`, and `n8nLeadActionUrl is not a function`.

- [ ] **Step 3: Implement**

Create `src/server/salesforce/lead-actions.ts`:

```ts
import { z } from "zod";

/**
 * Contract of the n8n workflow "BTC Scheduler - SF Lead Actions" (spec section 8,
 * n8n/sf-lead-actions.json). Requests are built by the owner sync (change_owner) and the rep
 * no-show checker and Task jobs (lead_status, create_task, clear_task) and sent with
 * postLeadAction() (src/server/salesforce/n8n-client.ts).
 *
 * Requests carry Salesforce Ids, picklist values, UTC times and employee emails only, never
 * merchant data. Responses carry Ids and picklist values only. Response schemas are lenient
 * about optional parts: a malformed optional part becomes null or empty instead of failing the
 * whole answer.
 */

export const LEAD_ACTIONS = ["change_owner", "lead_status", "create_task", "clear_task"] as const;
export type LeadActionName = (typeof LEAD_ACTIONS)[number];

/** n8n's SOQL datetime literal: UTC, whole seconds. */
export const SOQL_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

/** A Date as a SOQL datetime literal (floored to the second). */
export function soqlDateTime(at: Date): string {
  return new Date(Math.floor(at.getTime() / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
}

const LEAD_ID = /^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const USER_ID = /^005[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;
const TASK_ID = /^00T[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/;

// ---------------------------------------------------------------------------
// Requests
// ---------------------------------------------------------------------------

/** A Salesforce user by email, or the admin-set override Id (app.salesforce_user_links). */
export type SfUserRef = { email: string; sfUserId: string | null };

type Envelope<A extends LeadActionName> = {
  source: "btc-scheduler";
  contract: 1;
  action: A;
  /** 8 to 200 characters; also sent as the Idempotency-Key header. */
  idempotencyKey: string;
  bookingId: string;
  /** 00Q, 15 or 18 characters. */
  leadId: string;
};

/** Key formats (spec 8.3 to 8.5). */
export const leadActionKey = {
  changeOwner: (bookingId: string, requestId: string) => `${bookingId}:sf_owner:${requestId}`,
  leadStatus: (bookingId: string, attempt: number) => `${bookingId}:rep_no_show_check:${attempt}`,
  followupStatus: (bookingId: string, checkId: string) => `${bookingId}:rep_no_show_followup:${checkId}`,
  createTask: (bookingId: string, noShowId: string) => `${bookingId}:sf_task:rep_no_show:${noShowId}`,
  clearTask: (bookingId: string, noShowId: string) => `${bookingId}:sf_task:rep_no_show_clear:${noShowId}`,
} as const;

export type ChangeOwnerRequest = Envelope<"change_owner"> & {
  newOwner: SfUserRef;
  /** 1 to 20 people who have been a host of the booking or its predecessors, the new owner included. */
  acceptableOwners: SfUserRef[];
  moveMeetingTask: boolean;
  /** True only for an admin re-sync with the override (spec 3.6). */
  overrideOwnerGuard: boolean;
  meeting: { startUtc: string; endUtc: string };
};

export type LeadStatusRequest = Envelope<"lead_status"> & {
  /** The meeting start, floored to the second (SOQL datetime). */
  since: string;
  rep: SfUserRef;
};

export type CreateTaskRequest = Envelope<"create_task"> & {
  kind: "rep_no_show";
  owner: SfUserRef;
  meeting: { startUtc: string; endUtc: string; timezone: string };
};

export type ClearTaskRequest = Envelope<"clear_task"> & {
  kind: "rep_no_show";
  /** 00T, 18 characters (booking_no_shows.sf_task_id). */
  taskId: string;
};

export type LeadActionRequest = ChangeOwnerRequest | LeadStatusRequest | CreateTaskRequest | ClearTaskRequest;
export type LeadActionRequestFor<A extends LeadActionName> = Extract<LeadActionRequest, { action: A }>;

const sfUserRef = z.object({ email: z.email().max(254), sfUserId: z.string().regex(USER_ID).nullable() }).strict();
const envelope = {
  source: z.literal("btc-scheduler"),
  contract: z.literal(1),
  idempotencyKey: z.string().min(8).max(200),
  bookingId: z.uuid(),
  leadId: z.string().regex(LEAD_ID),
};
const soqlDate = z.string().regex(SOQL_DATETIME_RE);

/** Strict request schemas, the same rules n8n's Verify Signature applies before any SOQL. */
export const leadActionRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...envelope,
      action: z.literal("change_owner"),
      newOwner: sfUserRef,
      acceptableOwners: z.array(sfUserRef).min(1).max(20),
      moveMeetingTask: z.boolean(),
      overrideOwnerGuard: z.boolean(),
      meeting: z.object({ startUtc: soqlDate, endUtc: soqlDate }).strict(),
    })
    .strict(),
  z.object({ ...envelope, action: z.literal("lead_status"), since: soqlDate, rep: sfUserRef }).strict(),
  z
    .object({
      ...envelope,
      action: z.literal("create_task"),
      kind: z.literal("rep_no_show"),
      owner: sfUserRef,
      meeting: z.object({ startUtc: soqlDate, endUtc: soqlDate, timezone: z.string().min(1).max(64) }).strict(),
    })
    .strict(),
  z.object({ ...envelope, action: z.literal("clear_task"), kind: z.literal("rep_no_show"), taskId: z.string().regex(TASK_ID) }).strict(),
]);

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

/** Known skip reasons of change_owner. Unknown reasons are passed through as strings. */
export const CHANGE_OWNER_SKIP_REASONS = [
  "owner_not_found",
  "owner_ambiguous",
  "owner_changed_elsewhere",
  "converted_lead",
  "lead_not_found",
  "lead_merged",
  "parking_owner",
  "hot_lead",
] as const;
export type ChangeOwnerSkipReason = (typeof CHANGE_OWNER_SKIP_REASONS)[number];

const nullableString = z.string().max(500).nullish().catch(null).transform((v) => v ?? null);
const problems = z.array(z.string().max(500)).nullish().catch([]).transform((v) => v ?? []);
const flag = z.boolean().nullish().catch(false).transform((v) => v ?? false);
const sfId = (re: RegExp) => z.string().regex(re).nullish().catch(null).transform((v) => v ?? null);

const common = {
  leadId: sfId(LEAD_ID),
  reason: nullableString,
  error: nullableString,
  retryable: flag,
  problems,
  replayed: flag,
};

export const changeOwnerResponseSchema = z.object({
  status: z.enum(["updated", "unchanged", "skipped", "error"]),
  action: z.literal("change_owner"),
  ...common,
  previousOwnerId: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/),
  ownerId: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/),
  ownerApplied: z.boolean().nullish().catch(null).transform((v) => v ?? null),
  taskMoved: z.number().int().min(0).nullish().catch(null).transform((v) => v ?? 0),
});
export type ChangeOwnerResponse = z.output<typeof changeOwnerResponseSchema>;

const picklist = z.string().max(255).nullish().catch(null).transform((v) => v ?? null);
const isoOrNull = z.string().max(40).nullish().catch(null).transform((v) => v ?? null);
const historyValue = z
  .union([z.string().max(255), z.boolean(), z.number()])
  .nullish()
  .catch(null)
  .transform((v) => (v === undefined || v === null ? null : String(v)));

export const leadChangeSchema = z.object({
  /** "Status", "csbs__Status_Detail__c", "leadConverted" or "Owner" (Owner rows carry Ids). */
  field: z.string().max(100),
  at: z.string().max(40),
  actor: z.enum(["user", "integration"]),
  oldValue: historyValue,
  newValue: historyValue,
});
export type LeadChange = z.output<typeof leadChangeSchema>;

export const leadStatusResponseSchema = z.object({
  status: z.enum(["ok", "not_found", "error"]),
  action: z.literal("lead_status"),
  ...common,
  lead: z
    .object({
      isDeleted: flag,
      merged: flag,
      isConverted: flag,
      status: picklist,
      statusDetail: picklist,
      meetingBookedTime: isoOrNull,
      noShowStampedAt: isoOrNull,
      lastStatusChangeAt: isoOrNull,
      lastStatusDetailChangeAt: isoOrNull,
    })
    .nullish()
    .catch(null)
    .transform((v) => v ?? null),
  rep: z
    .object({ resolved: z.boolean(), userIds: z.array(z.string().regex(USER_ID)).max(50) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? { resolved: false, userIds: [] }),
  owner: z
    .object({ atStart: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/), now: sfId(/^00[5G][A-Za-z0-9]{12}([A-Za-z0-9]{3})?$/) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? { atStart: null, now: null }),
  otherRecords: z
    .object({ openLeads: z.number().int().min(0), contacts: z.number().int().min(0) })
    .nullish()
    .catch(null)
    .transform((v) => v ?? null),
  /** A malformed change list is treated as truncated history (never as "no activity"). */
  changes: z.array(leadChangeSchema).max(500).nullish().catch(null),
  truncated: flag,
});
export type LeadStatusResponse = z.output<typeof leadStatusResponseSchema>;

export const createTaskResponseSchema = z.object({
  status: z.enum(["created", "existing", "skipped", "error"]),
  action: z.literal("create_task"),
  ...common,
  taskId: sfId(TASK_ID),
  cleared: flag,
});
export type CreateTaskResponse = z.output<typeof createTaskResponseSchema>;

export const clearTaskResponseSchema = z.object({
  status: z.enum(["cleared", "skipped", "error"]),
  action: z.literal("clear_task"),
  ...common,
  taskId: sfId(TASK_ID),
});
export type ClearTaskResponse = z.output<typeof clearTaskResponseSchema>;

export type LeadActionResponseFor<A extends LeadActionName> = {
  change_owner: ChangeOwnerResponse;
  lead_status: LeadStatusResponse;
  create_task: CreateTaskResponse;
  clear_task: ClearTaskResponse;
}[A];

export const leadActionResponseSchemas: { [A in LeadActionName]: z.ZodType<LeadActionResponseFor<A>, unknown> } = {
  change_owner: changeOwnerResponseSchema,
  lead_status: leadStatusResponseSchema,
  create_task: createTaskResponseSchema,
  clear_task: clearTaskResponseSchema,
};

/** The error body every action answers with on 4xx and 5xx (when n8n reached its response node). */
export const leadActionErrorBodySchema = z.object({
  status: z.literal("error"),
  error: nullableString,
  retryable: flag,
  problems,
});
export type LeadActionErrorBody = z.output<typeof leadActionErrorBodySchema>;
```

Create `src/server/salesforce/n8n-client.ts`:

```ts
import "server-only";
import { env } from "@/server/env";
import { signRequest } from "@/server/crypto/hmac";
import { integrationSettings } from "@/server/settings/integrations";
import { PermanentJobError, RetryAfterError, type AttemptLog, type JobRow } from "@/server/jobs/types";
import { n8nLeadActionUrl } from "@/server/salesforce/readiness";
import { sfLeadRetryDelaySeconds } from "@/server/salesforce/retry";
import {
  leadActionErrorBodySchema,
  leadActionResponseSchemas,
  type LeadActionErrorBody,
  type LeadActionName,
  type LeadActionRequestFor,
  type LeadActionResponseFor,
} from "@/server/salesforce/lead-actions";

/**
 * Client of the n8n workflow "BTC Scheduler - SF Lead Actions" (spec 8.2). Same signing,
 * classification and retry rules as sf_lead_create (src/server/salesforce/jobs.ts), which keeps
 * its own code in this release:
 *
 * - The body is signed with N8N_SIGNING_SECRET (X-BTC-Timestamp, X-BTC-Signature) and carries
 *   Idempotency-Key = body.idempotencyKey.
 * - A 2xx answer whose body parses with the action's schema is a success.
 * - Transient (retried, and counted by the circuit breaker): network errors and timeouts,
 *   401 (secret rotation), 404 (workflow inactive), 429, 5xx, an error body with
 *   retryable: true, and a missing signing secret.
 * - Permanent: 400, 413 and 422 without a contract body, and an error body with
 *   retryable: false.
 *
 * Timeouts: 10 seconds for lead_status, 15 seconds for writes. The attempt log holds the
 * action, the URL and the body's field names, never values.
 */

export const LEAD_ACTION_TIMEOUT_MS: Readonly<Record<LeadActionName, number>> = {
  lead_status: 10_000,
  change_owner: 15_000,
  create_task: 15_000,
  clear_task: 15_000,
};

export type LeadActionDeps = {
  fetch?: typeof fetch;
  /** Unix seconds, for signing. */
  now?: () => number;
  timeoutMs?: number;
  /** Records the request summary and response code of this attempt (JobContext.log). */
  log?: (entry: AttemptLog) => void;
};

export type LeadActionSuccess<A extends LeadActionName> = { ok: true; httpStatus: number; response: LeadActionResponseFor<A> };

export type LeadActionFailure = {
  ok: false;
  /** True when the request may succeed later (retry, and count towards the circuit breaker). */
  transient: boolean;
  httpStatus: number | null;
  /** Short, value-free description for last_error. */
  message: string;
  /** From Retry-After on a 429, in seconds. */
  retryAfterSeconds: number | null;
  /** The error body, when n8n answered with one. */
  body: LeadActionErrorBody | null;
};

export type LeadActionOutcome<A extends LeadActionName> = LeadActionSuccess<A> | LeadActionFailure;

/** Summary of a request for job_attempts: action, URL and field names only. */
export function leadActionSummary(url: string, body: { action: string }): Record<string, unknown> {
  return { method: "POST", url, action: body.action, fields: Object.keys(body).sort() };
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const n = Number(value);
  if (Number.isFinite(n) && n >= 0) return Math.min(Math.ceil(n), 3600);
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(1, Math.min(3600, Math.ceil((at - Date.now()) / 1000)));
}

function failure(transient: boolean, message: string, httpStatus: number | null, extra: Partial<LeadActionFailure> = {}): LeadActionFailure {
  return { ok: false, transient, message, httpStatus, retryAfterSeconds: null, body: null, ...extra };
}

export async function postLeadAction<A extends LeadActionName>(
  body: LeadActionRequestFor<A>,
  deps: LeadActionDeps = {},
): Promise<LeadActionOutcome<A>> {
  const action = body.action as A;
  const url = n8nLeadActionUrl(env());
  deps.log?.({ request: leadActionSummary(url, body) });

  const secret = (await integrationSettings()).N8N_SIGNING_SECRET;
  if (!secret) return failure(true, "N8N_SIGNING_SECRET is not configured", null);

  const rawBody = JSON.stringify(body);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": body.idempotencyKey,
    ...signRequest(secret, rawBody, deps.now?.()),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? LEAD_ACTION_TIMEOUT_MS[action]);
  let res: Response;
  let text: string;
  try {
    res = await (deps.fetch ?? fetch)(url, { method: "POST", headers, body: rawBody, signal: controller.signal });
    text = await res.text();
  } catch (err) {
    const reason = (err as Error).name === "AbortError" ? "timed out" : (err as Error).message;
    return failure(true, `n8n request failed: ${reason}`.slice(0, 300), null);
  } finally {
    clearTimeout(timer);
  }
  deps.log?.({ responseCode: res.status });

  if (res.status === 401) {
    return failure(
      true,
      "n8n rejected the request signature (HTTP 401). Check that N8N_SIGNING_SECRET matches BTC_SCHEDULER_N8N_SIGNING_SECRET in n8n.",
      401,
    );
  }

  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }

  const errorBody = leadActionErrorBodySchema.safeParse(json);
  if (errorBody.success) {
    const message = `n8n ${action} failed: ${errorBody.data.error ?? "unknown error"}`.slice(0, 300);
    return failure(errorBody.data.retryable, message, res.status, { body: errorBody.data });
  }

  if (res.ok) {
    const parsed = leadActionResponseSchemas[action].safeParse(json);
    if (parsed.success) return { ok: true, httpStatus: res.status, response: parsed.data };
    return failure(true, `n8n returned HTTP ${res.status} without a valid ${action} response`, res.status);
  }

  if (res.status === 429) {
    const after = parseRetryAfter(res.headers.get("retry-after"));
    return failure(true, "n8n rate limited the request", 429, { retryAfterSeconds: after });
  }
  if ([400, 413, 422].includes(res.status)) {
    return failure(false, `n8n rejected the ${action} request (HTTP ${res.status})`, res.status);
  }
  // 404 (workflow inactive), 5xx and anything else: retry until fixed.
  return failure(true, `n8n returned HTTP ${res.status} without a valid response body`, res.status);
}

/**
 * A transient n8n failure, retried on the lead retry schedule (or after Retry-After). The
 * Salesforce lane counts every RetryAfterError towards the job kind's circuit breaker.
 */
export class N8nTransientError extends RetryAfterError {
  constructor(message: string, retryAfterSeconds: number) {
    super(message, retryAfterSeconds);
    this.name = "N8nTransientError";
  }
}

/** Throws the job error for a failed request: N8nTransientError or PermanentJobError. */
export function throwLeadActionFailure(
  outcome: LeadActionFailure,
  job: Pick<JobRow, "attempts" | "max_attempts">,
  result?: Record<string, unknown>,
): never {
  if (!outcome.transient) throw new PermanentJobError(outcome.message, result);
  throw new N8nTransientError(outcome.message, outcome.retryAfterSeconds ?? sfLeadRetryDelaySeconds(job.attempts, job.max_attempts));
}
```

Modify `src/server/salesforce/readiness.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/salesforce/readiness.ts
+++ b/src/server/salesforce/readiness.ts
@@ -4,9 +4,9 @@ import { integrationSettings } from "@/server/settings/integrations";
 
 /**
  * Whether the app can send lead requests to n8n: the signing secret is set (Admin > Settings
- * overrides the Vercel environment) and the lead webhook URL (environment only) is usable.
- * Shown on the Salesforce admin pages, because lead jobs fail and retry while either is
- * missing.
+ * overrides the Vercel environment) and the lead and lead-action webhook URLs (environment
+ * only) are usable. Shown on the Salesforce admin pages, because lead jobs fail and retry while
+ * any of them is missing.
  */
 
 /** The n8n lead workflow URL: N8N_BASE_URL followed by N8N_LEAD_WEBHOOK_PATH. */
@@ -14,11 +14,17 @@ export function n8nLeadUrl(e: Pick<Env, "N8N_BASE_URL" | "N8N_LEAD_WEBHOOK_PATH"
   return `${e.N8N_BASE_URL.replace(/\/+$/, "")}${e.N8N_LEAD_WEBHOOK_PATH}`;
 }
 
+/** The n8n Lead Actions workflow URL: N8N_BASE_URL followed by N8N_LEAD_ACTION_WEBHOOK_PATH. */
+export function n8nLeadActionUrl(e: Pick<Env, "N8N_BASE_URL" | "N8N_LEAD_ACTION_WEBHOOK_PATH">): string {
+  return `${e.N8N_BASE_URL.replace(/\/+$/, "")}${e.N8N_LEAD_ACTION_WEBHOOK_PATH}`;
+}
+
 export type N8nLeadReadiness = {
   ready: boolean;
   /** Sentences for the admin UI. They name settings, never their values. */
   problems: string[];
   leadUrl: string;
+  leadActionUrl: string;
 };
 
 export function checkN8nLeadConfig(input: {
@@ -27,6 +33,7 @@ export function checkN8nLeadConfig(input: {
   secretUnreadable: boolean;
   baseUrl: string;
   leadPath: string;
+  leadActionPath: string;
 }): N8nLeadReadiness {
   const problems: string[] = [];
   if (!input.signingSecret?.trim()) {
@@ -47,7 +54,18 @@ export function checkN8nLeadConfig(input: {
   } else if (!isHttpUrl(leadUrl)) {
     problems.push("The n8n lead URL (N8N_BASE_URL and N8N_LEAD_WEBHOOK_PATH in Vercel) is not a valid http or https URL.");
   }
-  return { ready: problems.length === 0, problems, leadUrl };
+
+  const leadActionUrl = n8nLeadActionUrl({ N8N_BASE_URL: input.baseUrl, N8N_LEAD_ACTION_WEBHOOK_PATH: input.leadActionPath });
+  if (!input.leadActionPath.trim()) {
+    problems.push(
+      "The n8n lead action webhook path (N8N_LEAD_ACTION_WEBHOOK_PATH) is empty in Vercel. Owner sync and rep no-show jobs cannot reach the n8n Lead Actions workflow.",
+    );
+  } else if (!input.leadActionPath.startsWith("/")) {
+    problems.push(`The n8n lead action webhook path (N8N_LEAD_ACTION_WEBHOOK_PATH) must start with "/". Lead action jobs are sent to ${leadActionUrl}.`);
+  } else if (!isHttpUrl(leadActionUrl)) {
+    problems.push("The n8n lead action URL (N8N_BASE_URL and N8N_LEAD_ACTION_WEBHOOK_PATH in Vercel) is not a valid http or https URL.");
+  }
+  return { ready: problems.length === 0, problems, leadUrl, leadActionUrl };
 }
 
 function isHttpUrl(value: string): boolean {
@@ -68,5 +86,6 @@ export async function n8nLeadReadiness(): Promise<N8nLeadReadiness> {
     secretUnreadable: cfg.unavailable.includes("N8N_SIGNING_SECRET"),
     baseUrl: e.N8N_BASE_URL,
     leadPath: e.N8N_LEAD_WEBHOOK_PATH,
+    leadActionPath: e.N8N_LEAD_ACTION_WEBHOOK_PATH,
   });
 }
```

- [ ] **Step 4: Run the tests**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/lead-actions-contract.test.ts tests/unit/salesforce-bulk.test.ts
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/n8n-lead-actions-client.test.ts
```

Expected: PASS (lead-actions-contract 6 tests, salesforce-bulk 11, n8n-lead-actions-client 16).

- [ ] **Step 5: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/server/salesforce/lead-actions.ts \
  src/server/salesforce/n8n-client.ts \
  src/server/salesforce/readiness.ts \
  tests/unit/lead-actions-contract.test.ts \
  tests/integration/n8n-lead-actions-client.test.ts \
  tests/unit/salesforce-bulk.test.ts
git commit -F - <<'EOF'
Add the n8n Lead Actions contract and client

Typed requests and lenient response schemas for change_owner, lead_status, create_task
and clear_task, and postLeadAction() with the signing, timeouts and error classification
of the lead job. The readiness check covers the lead action URL.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A9: Job kinds, shared rules, enqueue helpers and handler stubs

**Files:**
- Create: `src/lib/no-show-rules.ts`, `src/lib/host-swap.ts`, `src/lib/launch-reasons.ts`, `src/server/salesforce/lane-results.ts`, `src/server/salesforce/owner-sync-jobs.ts`, `src/server/no-shows/job-enqueue.ts`, `src/server/salesforce/owner-sync.ts` (stub, owned by F afterwards), `src/server/no-shows/jobs.ts` (stub, owned by I), `src/server/salesforce/no-show-task.ts` (stub, owned by I)
- Modify: `src/server/jobs/kinds.ts`, `src/server/jobs/registry.ts`, `src/server/salesforce/settings.ts`
- Test: `tests/unit/job-registry.test.ts` (modify), `tests/integration/job-worker.test.ts` (modify), `tests/unit/no-show-rules.test.ts`, `tests/unit/host-swap-types.test.ts`, `tests/unit/launch-reasons.test.ts`, `tests/integration/launch-enqueue.test.ts`

**Interfaces:**
- Consumes: `launchSwitchesIn()` (Task A6), `LeadActionDeps` and `CHANGE_OWNER_SKIP_REASONS` (Task A8), `getEffectiveSfSettings()`, `sfLeadMaxAttempts()`, `enqueue()`.
- Produces (overview, contracts C4, C6, C7, C12): `JobPayloads` entries `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`, `sf_rep_no_show_task`, email templates `booking_host_changed`, `host_booking_assigned`, `host_booking_removed` with `swap?: HostSwapRef`, Slack DM templates `booking_removed` and `rep_no_show`, `graph_event_delete.role?`; `SALESFORCE_JOB_KINDS`, `type SalesforceJobKind`; `mainWorkerKinds` without the lane kinds; `enqueueOwnerSync()`, `ownerSyncJobKey()`, `ownerSyncPayloadSchema`, `ownerSyncPlan()`, `enqueueOwnerSyncForSwap()`; `enqueueRepNoShowCheck()`, `enqueueRepNoShowFollowup()`, `enqueueRepNoShowTask()`, their key functions and payload schemas, `REP_NO_SHOW_CHECK_MAX_ATTEMPTS`; handler factories `createOwnerSyncHandlers()`, `createRepNoShowHandlers()`, `createRepNoShowTaskHandlers()` (stubs that defer); `SfSettingsRow.sync_owner_on_host_change`; all of `src/lib/no-show-rules.ts`, `src/lib/host-swap.ts`, `src/lib/launch-reasons.ts` and `src/server/salesforce/lane-results.ts`.

Stub handlers throw `DeferJobError` (1 hour), so a job enqueued before its package lands waits without using attempts.

- [ ] **Step 1: Write the failing tests**

Modify `tests/unit/job-registry.test.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/tests/unit/job-registry.test.ts
+++ b/tests/unit/job-registry.test.ts
@@ -2,8 +2,8 @@ import { describe, expect, it } from "vitest";
 import { readdirSync, readFileSync, statSync } from "node:fs";
 import path from "node:path";
 import { fileURLToPath } from "node:url";
-import { jobHandlers } from "@/server/jobs/registry";
-import { REMINDER_JOB_KINDS, type JobKind } from "@/server/jobs/kinds";
+import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
+import { DELTA_JOB_KINDS, REMINDER_JOB_KINDS, SALESFORCE_JOB_KINDS, type JobKind } from "@/server/jobs/kinds";
 import { SF_LEAD_JOB_KIND } from "@/server/salesforce/jobs";
 
 /**
@@ -32,6 +32,10 @@ const KINDS = {
   slack_admin_alert: true,
   outlook_reconnect_email: true,
   partner_email: true,
+  sf_lead_owner_sync: true,
+  rep_no_show_check: true,
+  rep_no_show_followup: true,
+  sf_rep_no_show_task: true,
 } as const satisfies Record<JobKind, true>;
 
 const ALL_KINDS = Object.keys(KINDS).sort();
@@ -79,6 +83,18 @@ describe("job registry", () => {
     for (const kind of ALL_KINDS) expect(typeof jobHandlers[kind], kind).toBe("function");
   });
 
+  it("runs the Salesforce kinds only on the Salesforce lane", () => {
+    expect([...SALESFORCE_JOB_KINDS].sort()).toEqual(
+      ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"].sort(),
+    );
+    for (const kind of SALESFORCE_JOB_KINDS) {
+      expect(jobHandlers[kind], kind).toBeTypeOf("function");
+      expect(mainWorkerKinds, kind).not.toContain(kind);
+    }
+    for (const kind of DELTA_JOB_KINDS) expect(mainWorkerKinds).not.toContain(kind);
+    expect([...mainWorkerKinds, ...SALESFORCE_JOB_KINDS, ...DELTA_JOB_KINDS].sort()).toEqual(ALL_KINDS);
+  });
+
   it("handles the kinds the reminders cron limits itself to", () => {
     for (const kind of REMINDER_JOB_KINDS) expect(jobHandlers[kind], kind).toBeTypeOf("function");
   });
```

Modify `tests/integration/job-worker.test.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/tests/integration/job-worker.test.ts
+++ b/tests/integration/job-worker.test.ts
@@ -132,10 +132,13 @@ describe("stale running jobs", () => {
 });
 
 describe("worker kinds and attempts", () => {
-  it("keeps graph_delta_sync out of the main worker", () => {
+  it("keeps graph_delta_sync and the Salesforce lane kinds out of the main worker", () => {
     expect(DELTA_JOB_KINDS).toEqual(["graph_delta_sync"]);
     expect(mainWorkerKinds).not.toContain("graph_delta_sync");
-    for (const kind of ["graph_event_upsert", "graph_event_delete", "graph_subscription_ensure", "email_send", "sf_lead_create", "webhook_deliver"]) {
+    for (const kind of ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"]) {
+      expect(mainWorkerKinds).not.toContain(kind);
+    }
+    for (const kind of ["graph_event_upsert", "graph_event_delete", "graph_subscription_ensure", "email_send", "webhook_deliver"]) {
       expect(mainWorkerKinds).toContain(kind);
     }
   });
```

Create `tests/unit/no-show-rules.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  ACTIVITY_FIELDS,
  BTC_MEETING_STATUS_DETAIL,
  isLateAssignment,
  LATE_ASSIGNMENT_THRESHOLD_MS,
  REP_NO_SHOW_DUE_AFTER_END_MS,
  swapExemptFromRepNoShowCheck,
} from "@/lib/no-show-rules";

const MIN = 60_000;
const start = new Date("2026-12-10T15:00:00Z");
const created = new Date("2026-12-08T12:00:00Z");

describe("isLateAssignment", () => {
  it("treats null assigned_at (rows from before the migration) as assigned at creation", () => {
    expect(isLateAssignment({ assignedAt: null, bookingCreatedAt: created, startAt: start })).toBe(false);
  });

  it("allows up to one minute after creation", () => {
    const lateBooking = new Date(start.getTime() - 30 * MIN);
    expect(isLateAssignment({ assignedAt: new Date(lateBooking.getTime() + MIN), bookingCreatedAt: lateBooking, startAt: start })).toBe(false);
    expect(isLateAssignment({ assignedAt: new Date(lateBooking.getTime() + MIN + 1), bookingCreatedAt: lateBooking, startAt: start })).toBe(true);
  });

  it("uses the 2-hour boundary before the start", () => {
    const boundary = new Date(start.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS);
    expect(isLateAssignment({ assignedAt: boundary, bookingCreatedAt: created, startAt: start })).toBe(false);
    expect(isLateAssignment({ assignedAt: new Date(boundary.getTime() + 1), bookingCreatedAt: created, startAt: start })).toBe(true);
  });
});

describe("swapExemptFromRepNoShowCheck", () => {
  it("exempts forced swaps and swaps less than 2 hours before the start", () => {
    const early = new Date(start.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS - MIN);
    expect(swapExemptFromRepNoShowCheck({ forced: false, now: early, startAt: start })).toBe(false);
    expect(swapExemptFromRepNoShowCheck({ forced: true, now: early, startAt: start })).toBe(true);
    expect(swapExemptFromRepNoShowCheck({ forced: false, now: new Date(start.getTime() - 90 * MIN), startAt: start })).toBe(true);
  });
});

describe("rule constants", () => {
  it("match the spec", () => {
    expect(REP_NO_SHOW_DUE_AFTER_END_MS).toBe(30 * MIN);
    expect(BTC_MEETING_STATUS_DETAIL).toBe("Meeting Booked");
    expect([...ACTIVITY_FIELDS]).toEqual(["Status", "csbs__Status_Detail__c"]);
  });
});
```

Create `tests/unit/host-swap-types.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { collapseConflictCodes, HARD_BLOCKS, SWAP_ERROR_STATUS } from "@/lib/host-swap";

describe("collapseConflictCodes", () => {
  it("collapses time off and out of office into unavailable, once, in a stable order", () => {
    expect(
      collapseConflictCodes([
        { code: "outside_working_hours" },
        { code: "time_off" },
        { code: "out_of_office" },
        { code: "outlook_busy" },
        { code: "outlook_busy" },
      ]),
    ).toEqual(["outlook_busy", "unavailable", "outside_working_hours"]);
    expect(collapseConflictCodes([{ code: "outlook_not_verified" }, { code: "unavailable" }])).toEqual(["outlook_not_verified", "unavailable"]);
    expect(collapseConflictCodes([])).toEqual([]);
  });
});

describe("swap error codes", () => {
  it("map every hard block to 409 and the request errors as the spec says", () => {
    for (const block of HARD_BLOCKS) expect(SWAP_ERROR_STATUS[block], block).toBe(409);
    expect(SWAP_ERROR_STATUS).toMatchObject({
      invalid_request: 400,
      from_required: 400,
      forbidden: 403,
      not_found: 404,
      host_unavailable: 409,
      idempotency_conflict: 409,
    });
  });
});
```

Create `tests/unit/launch-reasons.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import {
  HELD_REASONS,
  LEAD_ID_NOT_HONOURED,
  LEAD_LINK_LABELS,
  LEAD_LINK_SKIP_REASONS,
  NOT_EVALUATED_REASONS,
  OWNER_SYNC_SKIP_LABELS,
  OWNER_SYNC_SKIP_REASONS,
  REP_NO_SHOW_ERROR_REASON,
  REP_NO_SHOW_OUTCOME_LABELS,
  REP_NO_SHOW_OUTCOMES,
  REP_NO_SHOW_REASON_LABELS,
  TASK_SKIP_LABELS,
  TASK_SKIP_REASONS,
} from "@/lib/launch-reasons";
import { CHANGE_OWNER_SKIP_REASONS } from "@/server/salesforce/lead-actions";

const labelled = (codes: readonly string[], labels: Record<string, string>) => codes.filter((c) => !labels[c]?.trim());

describe("launch reason codes", () => {
  it("label every code", () => {
    expect(labelled(OWNER_SYNC_SKIP_REASONS, OWNER_SYNC_SKIP_LABELS)).toEqual([]);
    expect(labelled(REP_NO_SHOW_OUTCOMES, REP_NO_SHOW_OUTCOME_LABELS)).toEqual([]);
    expect(labelled([...HELD_REASONS, ...NOT_EVALUATED_REASONS, REP_NO_SHOW_ERROR_REASON], REP_NO_SHOW_REASON_LABELS)).toEqual([]);
    expect(labelled(TASK_SKIP_REASONS, TASK_SKIP_LABELS)).toEqual([]);
    expect(labelled([...LEAD_LINK_SKIP_REASONS, LEAD_ID_NOT_HONOURED], LEAD_LINK_LABELS)).toEqual([]);
  });

  it("cover every change_owner skip reason n8n can answer", () => {
    expect(CHANGE_OWNER_SKIP_REASONS.filter((r) => !(OWNER_SYNC_SKIP_REASONS as readonly string[]).includes(r))).toEqual([]);
  });

  it("show the Lead Id mismatch in the spec's words", () => {
    expect(LEAD_LINK_LABELS.lead_contact_mismatch).toBe("The Lead Id does not match the invitee");
  });
});
```

Create `tests/integration/launch-enqueue.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import { serviceTx, type Sql } from "@/server/db/client";
import { resetEnvCache } from "@/server/env";
import { resetIntegrationSettingsCache } from "@/server/settings/integrations";
import { enqueueOwnerSync, enqueueOwnerSyncForSwap, ownerSyncPlan } from "@/server/salesforce/owner-sync-jobs";
import {
  enqueueRepNoShowCheck,
  enqueueRepNoShowFollowup,
  enqueueRepNoShowTask,
  REP_NO_SHOW_CHECK_MAX_ATTEMPTS,
} from "@/server/no-shows/job-enqueue";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  resetIntegrationSettingsCache();
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  resetIntegrationSettingsCache();
});
afterEach(() => {
  vi.unstubAllEnvs();
  resetEnvCache();
});

async function page(settings: { owner_mode?: string; sync?: boolean } | null) {
  const host = await makeUser(sql);
  const eventTypeId = await makeIndividualEventType(sql, host.id);
  if (settings) {
    await sql`
      insert into app.event_type_sf_settings (event_type_id, create_sf_lead, owner_mode, owner_fixed_id, sync_owner_on_host_change)
      values (${eventTypeId}, true, ${settings.owner_mode ?? "assigned_host"},
              ${settings.owner_mode === "fixed" ? "005Vy00000TpHNtIAN" : null}, ${settings.sync ?? false})
    `;
  }
  const bookingId = await makeBooking(sql, { eventTypeId, hosts: [{ userId: host.id }], start: new Date(Date.now() + 86_400_000), end: new Date(Date.now() + 88_200_000) });
  return { eventTypeId, bookingId };
}

async function ownerSyncOn() {
  await sql`insert into app.integration_settings (key, is_secret, value_plain) values ('SF_LEAD_OWNER_SYNC', false, 'on')`;
}

describe("ownerSyncPlan", () => {
  const plan = (eventTypeId: string, over: Partial<{ primaryChanged: boolean; imported: boolean }> = {}) =>
    serviceTx((tx) => ownerSyncPlan(tx, { eventTypeId, primaryChanged: over.primaryChanged ?? true, imported: over.imported ?? false }));

  it("reports each reason in order", async () => {
    const on = await page({ sync: true });
    expect(await plan(on.eventTypeId, { primaryChanged: false })).toEqual({ status: "not_applicable", reason: "not_primary" });
    expect(await plan(on.eventTypeId, { imported: true })).toEqual({ status: "not_applicable", reason: "imported" });
    expect(await plan(on.eventTypeId)).toEqual({ status: "not_applicable", reason: "disabled" });
    await ownerSyncOn();
    expect(await plan(on.eventTypeId)).toEqual({ status: "queued", reason: null });
    expect(await plan((await page(null)).eventTypeId)).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await plan((await page({ sync: false })).eventTypeId)).toEqual({ status: "not_applicable", reason: "page_setting_off" });
    expect(await plan((await page({ owner_mode: "fixed", sync: true })).eventTypeId)).toEqual({ status: "not_applicable", reason: "owner_mode" });
  });

  it("reads SF_LEAD_OWNER_SYNC from Vercel when the panel has none", async () => {
    vi.stubEnv("SF_LEAD_OWNER_SYNC", "on");
    resetEnvCache();
    const on = await page({ sync: true });
    expect(await plan(on.eventTypeId)).toEqual({ status: "queued", reason: null });
  });
});

describe("enqueue helpers", () => {
  it("enqueues the owner sync once per swap, keyed by the swap id", async () => {
    await ownerSyncOn();
    const { eventTypeId, bookingId } = await page({ sync: true });
    const swapId = randomUUID();
    const input = { bookingId, eventTypeId, primaryChanged: true, imported: false, swapId };
    expect(await serviceTx((tx) => enqueueOwnerSyncForSwap(tx, input))).toEqual({ status: "queued", reason: null });
    await serviceTx((tx) => enqueueOwnerSyncForSwap(tx, input));
    const resyncId = randomUUID();
    await serviceTx((tx) => enqueueOwnerSync(tx, { bookingId, trigger: "resync", requestId: resyncId, overrideOwnerGuard: true }));
    const jobs = await sql<{ idempotency_key: string; payload: Record<string, unknown>; booking_id: string; max_attempts: number }[]>`
      select idempotency_key, payload, booking_id, max_attempts from app.jobs where kind = 'sf_lead_owner_sync' order by created_at
    `;
    expect(jobs).toEqual([
      { idempotency_key: `${bookingId}:sf_owner:${swapId}`, payload: { bookingId, trigger: "swap", requestId: swapId }, booking_id: bookingId, max_attempts: 8 },
      {
        idempotency_key: `${bookingId}:sf_owner:resync:${resyncId}`,
        payload: { bookingId, trigger: "resync", requestId: resyncId, overrideOwnerGuard: true },
        booking_id: bookingId,
        max_attempts: 8,
      },
    ]);
  });

  it("enqueues the rep no-show jobs with their keys and budgets", async () => {
    const { bookingId } = await page(null);
    const checkId = randomUUID();
    const noShowId = randomUUID();
    const runAt = new Date(Date.now() + 3_600_000);
    await serviceTx(async (tx) => {
      await enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 });
      await enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 });
      await enqueueRepNoShowFollowup(tx, { bookingId, checkId, runAt });
      await enqueueRepNoShowTask(tx, { bookingId, noShowId, action: "create" });
    });
    const jobs = await sql<{ kind: string; idempotency_key: string; max_attempts: number; run_at: Date }[]>`
      select kind, idempotency_key, max_attempts, run_at from app.jobs order by kind
    `;
    expect(jobs.map((j) => [j.kind, j.idempotency_key, j.max_attempts])).toEqual([
      ["rep_no_show_check", `${bookingId}:rep_no_show_check:1`, REP_NO_SHOW_CHECK_MAX_ATTEMPTS],
      ["rep_no_show_followup", `${bookingId}:rep_no_show_followup:${checkId}`, 8],
      ["sf_rep_no_show_task", `${bookingId}:sf_task:rep_no_show:${noShowId}`, 8],
    ]);
    expect(jobs[1].run_at.getTime()).toBe(runAt.getTime());
  });

  it("drops lane jobs of imported bookings like every booking job", async () => {
    const { bookingId } = await page(null);
    await sql`update app.bookings set import_source = 'calendly' where id = ${bookingId}`;
    await serviceTx((tx) => enqueueRepNoShowCheck(tx, { bookingId, attempt: 1 }));
    expect(await sql`select id from app.jobs`).toEqual([]);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/job-registry.test.ts tests/unit/no-show-rules.test.ts tests/unit/host-swap-types.test.ts tests/unit/launch-reasons.test.ts`
Expected: FAIL: unresolved imports (`@/lib/no-show-rules`, `@/lib/host-swap`, `@/lib/launch-reasons`) and `SALESFORCE_JOB_KINDS` is undefined.

- [ ] **Step 3: Add the shared rule and type modules**

Create `src/lib/no-show-rules.ts`:

```ts
/**
 * Fixed values of the no-show rules (spec sections 6 and 12). Code constants, not settings.
 * Pure: safe in client and server code.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** A host assigned less than this before the start is not checked for a rep no-show (A13). */
export const LATE_ASSIGNMENT_THRESHOLD_MS = 2 * HOUR;

/** Slack between a booking's creation and its hosts' assigned_at that still counts as "at creation". */
export const ASSIGNED_AT_CREATION_TOLERANCE_MS = MINUTE;

/** The rep no-show check is due this long after the scheduled end (the window W ends here). */
export const REP_NO_SHOW_DUE_AFTER_END_MS = 30 * MINUTE;

/** The follow-up read runs this long after the due time (spec 6.7). */
export const REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS = 24 * HOUR;

/** The sweep selects bookings that ended at most this long ago (no backfill). */
export const REP_NO_SHOW_SWEEP_LOOKBACK_MS = 24 * HOUR;

/** Bookings selected per sweep run. */
export const REP_NO_SHOW_SWEEP_BATCH = 200;

/** Re-checks follow merchant no-shows undone at most this long ago. */
export const REP_NO_SHOW_RECHECK_MAX_AGE_MS = 30 * 24 * HOUR;

/** While a lead job is open, the check defers until this long after its due time. */
export const REP_NO_SHOW_LEAD_WAIT_MS = 24 * HOUR;

/** Hosts can mark or undo a merchant no-show until this long after the end (A12). */
export const MERCHANT_NO_SHOW_HOST_WINDOW_MS = 7 * 24 * HOUR;

/** The Lead Status Detail value BTC writes when a meeting is booked. */
export const BTC_MEETING_STATUS_DETAIL = "Meeting Booked";

/** Lead fields whose change by a user inside the window counts as activity (A17, Q1). */
export const ACTIVITY_FIELDS = ["Status", "csbs__Status_Detail__c"] as const;

/** Swaps answer with a dialog warning when the start is closer than this. */
export const SWAP_SHORT_NOTICE_MS = 15 * MINUTE;

/**
 * True when a host's assignment is "late" for the rep no-show rule (spec 6.3 step 7): the
 * assignment happened more than a minute after the booking was created and less than 2 hours
 * before the start. A null assignedAt (rows that existed before the host swap migration) means
 * "assigned when the booking was created", which is never late.
 */
export function isLateAssignment(input: { assignedAt: Date | null; bookingCreatedAt: Date; startAt: Date }): boolean {
  if (!input.assignedAt) return false;
  const assigned = input.assignedAt.getTime();
  return (
    assigned > input.bookingCreatedAt.getTime() + ASSIGNED_AT_CREATION_TOLERANCE_MS &&
    assigned > input.startAt.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS
  );
}

/**
 * True when a host who gets a booking now is not checked for a rep no-show on it: the swap is
 * forced, or it happens less than 2 hours before the start (A13). Used for the swap response's
 * repNoShowCheckExempt and the Change host dialog note.
 */
export function swapExemptFromRepNoShowCheck(input: { forced: boolean; now: Date; startAt: Date }): boolean {
  return input.forced || input.now.getTime() > input.startAt.getTime() - LATE_ASSIGNMENT_THRESHOLD_MS;
}
```

Create `src/lib/host-swap.ts`:

```ts
/**
 * Host swap types shared by the swap service (src/server/booking/swap.ts), the REST and MCP
 * endpoints and the Change host dialog (spec 2.1 to 2.6). Pure: safe in client and server code.
 */

/** A reason the swap can never go ahead, whoever asks and whatever they force. */
export type HardBlock =
  | "imported"
  | "not_live"
  | "already_started"
  | "host_not_on_booking"
  | "host_changed"
  | "target_inactive"
  | "target_already_host"
  | "target_no_calendar"
  | "host_double_booked";

export const HARD_BLOCKS: readonly HardBlock[] = [
  "imported",
  "not_live",
  "already_started",
  "host_not_on_booking",
  "host_changed",
  "target_inactive",
  "target_already_host",
  "target_no_calendar",
  "host_double_booked",
];

/**
 * A conflict a caller may override with a reason ("Assign anyway", REST force). time_off and
 * out_of_office are shown with times to managers and admins only; other callers get
 * "unavailable" without times (A26).
 */
export type SoftConflict =
  | { code: "outlook_busy"; start: string; end: string; showAs: "busy" | "tentative" | "workingElsewhere" }
  | { code: "outlook_not_verified" }
  | { code: "time_off"; start: string; end: string }
  | { code: "out_of_office"; start: string; end: string }
  | { code: "unavailable" }
  | { code: "outside_working_hours" };

export type SoftConflictCode = SoftConflict["code"];

export type HostCheck = {
  /** No hard blocks and no soft conflicts. */
  free: boolean;
  /** Outlook answered live for the target (source "live"). */
  checkedLive: boolean;
  /** Every conflict can be overridden by this caller on this surface (never on MCP). */
  canForce: boolean;
  hardBlocks: HardBlock[];
  conflicts: SoftConflict[];
};

/**
 * Conflict codes as the booking history and the admin channel show them: time off and out of
 * office collapse into "unavailable", because page owners, team admins and the hosts can read
 * the history.
 */
export type CollapsedConflictCode = "outlook_busy" | "outlook_not_verified" | "unavailable" | "outside_working_hours";

/** The distinct collapsed codes of `conflicts`, in a stable order. */
export function collapseConflictCodes(conflicts: readonly Pick<SoftConflict, "code">[]): CollapsedConflictCode[] {
  const order: CollapsedConflictCode[] = ["outlook_busy", "outlook_not_verified", "unavailable", "outside_working_hours"];
  const present = new Set<CollapsedConflictCode>(
    conflicts.map((c) => (c.code === "time_off" || c.code === "out_of_office" ? "unavailable" : c.code)),
  );
  return order.filter((c) => present.has(c));
}

/** Who asked, on which surface. Team admins cannot override time off or out of office (A3). */
export type SwapCallerRole = "admin" | "team_admin";
export type SwapSurface = "web" | "api" | "mcp";

/** Why a swap did not enqueue a Salesforce owner sync; final at enqueue time (spec 2.6). */
export type OwnerSyncNotApplicableReason = "not_primary" | "owner_mode" | "page_setting_off" | "imported" | "disabled";

export type SalesforceOwnerEnqueue =
  | { status: "queued"; reason: null }
  | { status: "not_applicable"; reason: OwnerSyncNotApplicableReason };

/** The swap that an earlier request already applied (changed: false). */
export type AppliedSwap = { id: string; actorUserId: string | null; at: string; forced: boolean };

/** The `reassignment` object of the REST 200 answer and the MCP result. */
export type Reassignment = {
  /** swapId */
  id: string;
  changed: boolean;
  replayed: boolean;
  appliedSwap: AppliedSwap | null;
  fromUserId: string;
  toUserId: string;
  role: "primary" | "collective";
  forced: boolean;
  checkedLive: boolean;
  overriddenConflicts: CollapsedConflictCode[];
  repNoShowCheckExempt: boolean;
  salesforceOwner: SalesforceOwnerEnqueue;
};

/** Error codes of the swap and the availability check, with their HTTP status (spec 2.6). */
export const SWAP_ERROR_STATUS = {
  invalid_request: 400,
  from_required: 400,
  forbidden: 403,
  not_found: 404,
  imported: 409,
  not_live: 409,
  already_started: 409,
  host_not_on_booking: 409,
  host_changed: 409,
  target_already_host: 409,
  target_inactive: 409,
  target_no_calendar: 409,
  host_double_booked: 409,
  host_unavailable: 409,
  idempotency_conflict: 409,
} as const;
export type SwapErrorCode = keyof typeof SWAP_ERROR_STATUS;

/** Details of a 409 host_unavailable answer. */
export type HostUnavailableDetails = { checkedLive: boolean; conflicts: SoftConflict[]; canForce: boolean };

/** Shown on MCP when a swap meets a conflict (MCP cannot force). */
export const MCP_CANNOT_FORCE_MESSAGE = "Resolve the conflict, or a person can use Assign anyway on the booking page.";
```

Create `src/lib/launch-reasons.ts`:

```ts
/**
 * Reason codes of the launch features and their plain-English labels, shared by the job
 * handlers that record them and every page that shows them (booking page, Admin > Salesforce
 * jobs, Admin overview, /admin/no-shows). Pure: safe in client and server code. Codes are
 * stored in job results, app.rep_no_show_checks.reason and audit entries, so never rename one.
 */

/** Why an owner sync job ended "skipped" (spec 3.3 and 8.3). */
export const OWNER_SYNC_SKIP_REASONS = [
  "disabled",
  "booking_not_live",
  "superseded",
  "no_lead",
  "owner_mode",
  "page_setting_off",
  "partner_protected",
  "owner_not_found",
  "owner_ambiguous",
  "owner_changed_elsewhere",
  "converted_lead",
  "lead_not_found",
  "lead_merged",
  "parking_owner",
  "hot_lead",
] as const;
export type OwnerSyncSkipReason = (typeof OWNER_SYNC_SKIP_REASONS)[number];

export const OWNER_SYNC_SKIP_LABELS: Record<OwnerSyncSkipReason, string> = {
  disabled: "Owner sync is turned off (SF_LEAD_OWNER_SYNC)",
  booking_not_live: "The booking was cancelled or rescheduled",
  superseded: "A newer owner sync of this booking is waiting",
  no_lead: "The booking has no Salesforce Lead",
  owner_mode: "The page's Lead owner is not the assigned host",
  page_setting_off: "The page does not change the Lead owner when the host changes",
  partner_protected: "The partner duplicate check kept the Lead's owner",
  owner_not_found: "No active Salesforce user matches the new host",
  owner_ambiguous: "More than one Salesforce user matches the new host",
  owner_changed_elsewhere: "Someone else owns the Lead now; it was changed in Salesforce",
  converted_lead: "The Lead is converted",
  lead_not_found: "The Lead no longer exists",
  lead_merged: "The Lead was merged into another record",
  parking_owner: "The new host maps to the parking owner, which is never set",
  hot_lead: "The Lead is a Hot Lead",
};

/** Outcomes of app.rep_no_show_checks (spec 6.1). */
export const REP_NO_SHOW_OUTCOMES = ["pending", "held", "rep_no_show", "merchant_no_show", "not_evaluated", "error"] as const;
export type RepNoShowOutcome = (typeof REP_NO_SHOW_OUTCOMES)[number];

export const REP_NO_SHOW_OUTCOME_LABELS: Record<RepNoShowOutcome, string> = {
  pending: "Waiting",
  held: "Meeting held",
  rep_no_show: "Rep no-show",
  merchant_no_show: "Merchant no-show",
  not_evaluated: "Not evaluated",
  error: "Could not be checked",
};

/** Reasons of a "held" outcome (spec 6.3 rule rows 6, 8, 9 and 10). */
export const HELD_REASONS = ["converted", "status_changed", "status_detail_changed", "no_show_stamped"] as const;
export type HeldReason = (typeof HELD_REASONS)[number];

/** Reasons of a "not_evaluated" outcome (spec 6.3 handler steps and rule rows). */
export const NOT_EVALUATED_REASONS = [
  "mode_off",
  "booking_not_live",
  "cancelled_after_start",
  "flagged",
  "no_host",
  "forced_assignment",
  "late_assignment",
  "outlook_event_missing",
  "no_lead",
  "lead_pending",
  "lead_not_found",
  "lead_merged",
  "history_unavailable",
  "rep_not_in_salesforce",
  "lead_owned_by_other",
  "lead_meeting_time_differs",
  "converted_outside_window",
  "changed_before_start",
  "multiple_records",
] as const;
export type NotEvaluatedReason = (typeof NOT_EVALUATED_REASONS)[number];

/** The reason of an "error" outcome: the job used up its attempts without an answer. */
export const REP_NO_SHOW_ERROR_REASON = "attempts_exhausted";

export const REP_NO_SHOW_REASON_LABELS: Record<HeldReason | NotEvaluatedReason | typeof REP_NO_SHOW_ERROR_REASON, string> = {
  converted: "The Lead was converted during the meeting window",
  status_changed: "A user changed the Lead Status",
  status_detail_changed: "A user changed the Lead Status Detail",
  no_show_stamped: "The Lead was stamped Meeting No Show",
  mode_off: "Rep no-show checks were off",
  booking_not_live: "The booking was cancelled before the start or rescheduled",
  cancelled_after_start: "An admin cancelled the booking after it started",
  flagged: "The booking was flagged",
  no_host: "The booking had no active primary host",
  forced_assignment: "The host got the booking with Assign anyway",
  late_assignment: "The host got the booking less than 2 hours before the start",
  outlook_event_missing: "The Outlook event was never created",
  no_lead: "The booking has no confirmed Salesforce Lead",
  lead_pending: "Lead Create had not finished",
  lead_not_found: "The Lead no longer exists",
  lead_merged: "The Lead was merged into another record",
  history_unavailable: "Lead history was missing or incomplete",
  rep_not_in_salesforce: "The rep has no Salesforce user",
  lead_owned_by_other: "Someone else owned the Lead at the start",
  lead_meeting_time_differs: "The Lead was booked for a different meeting time",
  converted_outside_window: "The Lead was converted outside the meeting window",
  changed_before_start: "The Lead no longer said Meeting Booked",
  multiple_records: "Other open Leads or Contacts share the merchant's email",
  attempts_exhausted: "Salesforce could not be reached; retry the job from Admin > Salesforce jobs",
};

/** Why a rep no-show Task job ended "skipped" (spec 6.4, 6.5 and 8.5). */
export const TASK_SKIP_REASONS = ["cleared", "no_task", "converted_lead", "task_not_found"] as const;
export type TaskSkipReason = (typeof TASK_SKIP_REASONS)[number];

export const TASK_SKIP_LABELS: Record<TaskSkipReason, string> = {
  cleared: "The rep no-show was cleared before the Task was written",
  no_task: "No Task was written for this record",
  converted_lead: "The Lead is converted; no Task is added to Contacts or Opportunities",
  task_not_found: "The Task no longer exists in Salesforce",
};

/** Lead Create outcomes of a booking with a requested Lead Id (spec 4.3). */
export const LEAD_LINK_SKIP_REASONS = ["lead_id_not_found", "converted_lead", "lead_contact_mismatch"] as const;
export type LeadLinkSkipReason = (typeof LEAD_LINK_SKIP_REASONS)[number];

/** The permanent failure when an older workflow answered a leadId request by email. */
export const LEAD_ID_NOT_HONOURED = "lead_id_not_honoured";

export const LEAD_LINK_LABELS: Record<LeadLinkSkipReason | typeof LEAD_ID_NOT_HONOURED, string> = {
  lead_id_not_found: "No Lead has this Id",
  converted_lead: "The Lead with this Id is converted",
  lead_contact_mismatch: "The Lead Id does not match the invitee",
  lead_id_not_honoured: "Lead Create did not use the Lead Id; nothing was linked",
};
```

Create `src/server/salesforce/lane-results.ts`:

```ts
import type { HeldReason, NotEvaluatedReason, OwnerSyncSkipReason, RepNoShowOutcome, TaskSkipReason } from "@/lib/launch-reasons";

/**
 * Shapes of app.jobs.result for the new Salesforce lane kinds. The handlers (work packages F
 * and I) write them; Admin > Salesforce jobs, the Admin overview and the booking page's
 * Salesforce card (work package F) read them. Ids and reason codes only; never names, emails
 * or merchant data. Readers must tolerate missing fields (older results, failed jobs).
 */

/** sf_lead_owner_sync (spec 3.3 step 10). Salesforce Ids stay here, not in the audit entry. */
export type OwnerSyncJobResult = {
  trigger: "swap" | "resync";
  requestId: string;
  status: "updated" | "unchanged" | "skipped";
  reason: OwnerSyncSkipReason | null;
  /** BTC user id of the primary host the Lead was synced to. */
  targetUserId: string | null;
  /** n8n read the owner back after the PATCH (false: a flow re-routed the Lead). */
  ownerApplied: boolean | null;
  taskMoved: number;
  previousOwnerId: string | null;
  ownerId: string | null;
  overrideOwnerGuard: boolean;
  replayed: boolean;
};

/** rep_no_show_check (spec 6.3 step 12). */
export type RepNoShowCheckJobResult = {
  checkId: string;
  attempt: number;
  outcome: Exclude<RepNoShowOutcome, "pending">;
  reason: HeldReason | NotEvaluatedReason | null;
  mode: "off" | "record" | "notify";
  /** booking_no_shows.id when the outcome is rep_no_show. */
  noShowId: string | null;
};

/** rep_no_show_followup (spec 6.7). */
export type RepNoShowFollowupJobResult = {
  checkId: string;
  lateAction: { at: string; field: string; actor: "user" | "integration" } | null;
};

/** sf_rep_no_show_task (spec 6.4 and 6.5). */
export type RepNoShowTaskJobResult = {
  action: "create" | "clear";
  noShowId: string;
  status: "created" | "existing" | "cleared" | "skipped";
  reason: TaskSkipReason | null;
  taskId: string | null;
  replayed: boolean;
};
```

- [ ] **Step 4: Add the job kinds, the enqueue helpers and the handler stubs**

Modify `src/server/jobs/kinds.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/jobs/kinds.ts
+++ b/src/server/jobs/kinds.ts
@@ -11,7 +11,11 @@ import type { PartnerEmailTemplate } from "@/server/salesforce/partner-extras";
  * | graph_subscription_ensure | graph                | sign-in, renewal cron               |
  * | graph_delta_sync          | graph                | notifications, delta cron           |
  * | email_send                | email                | booking, graph conflict detection   |
- * | sf_lead_create            | salesforce           | booking (confirm, reschedule; if on)|
+ * | sf_lead_create            | salesforce (lane)    | booking (confirm, reschedule; if on)|
+ * | sf_lead_owner_sync        | salesforce (lane)    | host swap, Re-sync Salesforce owner |
+ * | rep_no_show_check         | no-shows (lane)      | rep no-show sweep                   |
+ * | rep_no_show_followup      | no-shows (lane)      | rep no-show check (rep_no_show)     |
+ * | sf_rep_no_show_task       | salesforce (lane)    | rep no-show check, clear (SQL)      |
  * | slack_membership_sync     | slack                | membership changes (any source)     |
  * | slack_usergroup_sync      | slack                | membership changes (any source)     |
  * | booking_reassign          | booking              | queue sync (removal_policy=reassign)|
@@ -26,7 +30,11 @@ import type { PartnerEmailTemplate } from "@/server/salesforce/partner-extras";
  */
 export type JobPayloads = {
   graph_event_upsert: { bookingId: string };
-  graph_event_delete: { bookingId: string; userId: string; graphEventId: string | null };
+  /**
+   * role: set by a host swap that removed the primary. The handler then skips the delete only
+   * when the user is again an active primary (app.outlook_delete_superseded, 3 arguments).
+   */
+  graph_event_delete: { bookingId: string; userId: string; graphEventId: string | null; role?: "primary" | "collective" };
   graph_subscription_ensure: { userId: string };
   graph_delta_sync: { userId: string };
   email_send: {
@@ -38,7 +46,10 @@ export type JobPayloads = {
       | "host_conflict_flagged"
       | "host_booking_notice"
       | "host_booking_reminder"
-      | "host_outlook_failed";
+      | "host_outlook_failed"
+      | "booking_host_changed"
+      | "host_booking_assigned"
+      | "host_booking_removed";
     bookingId: string;
     /** "invitee" or a user id for host-facing mail. */
     recipient: "invitee" | { userId: string };
@@ -46,9 +57,23 @@ export type JobPayloads = {
     offsetMin?: number;
     /** host_outlook_failed: what the dead Outlook job tried to do, and that job's id. */
     outlook?: { operation: "create" | "update" | "remove"; jobId: string };
+    /** booking_host_changed, host_booking_assigned, host_booking_removed: the manual host swap. */
+    swap?: HostSwapRef;
   };
   /** isReschedule: the job of a rescheduled booking, which only updates an existing Lead. */
   sf_lead_create: { bookingId: string; isReschedule?: boolean };
+  /**
+   * Level-triggered Salesforce Lead owner sync to the booking's current primary host
+   * (src/server/salesforce/owner-sync.ts). requestId is the swap id or the re-sync id.
+   * overrideOwnerGuard is true only for an admin re-sync with the override (spec 3.6).
+   */
+  sf_lead_owner_sync: { bookingId: string; trigger: "swap" | "resync"; requestId: string; overrideOwnerGuard?: boolean };
+  /** One rep no-show evaluation (src/server/no-shows/jobs.ts). attempt matches rep_no_show_checks.attempt. */
+  rep_no_show_check: { bookingId: string; attempt: number };
+  /** The late-action read 24 hours after a rep_no_show outcome (spec 6.7). */
+  rep_no_show_followup: { bookingId: string; checkId: string };
+  /** Create or clear the "BTC Scheduler: Rep No-Show" Task on the Lead (src/server/salesforce/no-show-task.ts). */
+  sf_rep_no_show_task: { bookingId: string; noShowId: string; action: "create" | "clear" };
   slack_membership_sync: { teamId: string; teamMemberId: string };
   /** Applies one member's status to the team's Slack user group (when one is linked). */
   slack_usergroup_sync: { teamId: string; teamMemberId: string };
@@ -58,7 +83,11 @@ export type JobPayloads = {
   /** Slack direct message to a host: a reminder, or a notice that a booking changed. */
   slack_dm_send:
     | { template: "booking_reminder"; bookingId: string; userId: string; offsetMin: number }
-    | { template: "booking_notice"; bookingId: string; userId: string; event: BookingNoticeEvent };
+    | { template: "booking_notice"; bookingId: string; userId: string; event: BookingNoticeEvent }
+    /** The host removed by a manual swap (gated by SLACK_HOST_DMS). */
+    | { template: "booking_removed"; bookingId: string; userId: string }
+    /** The rep a notify-mode rep no-show counts against (sent whenever the bot token is set). */
+    | { template: "rep_no_show"; bookingId: string; userId: string; noShowId: string };
   /** Post to the Slack bookings channel (SLACK_BOOKINGS_CHANNEL) that a booking changed. */
   slack_channel_post: { template: "booking_notice"; bookingId: string; event: BookingNoticeEvent };
   /** One booking event; inserted by the app.bookings and app.booking_hosts triggers. */
@@ -80,6 +109,12 @@ export type JobPayloads = {
   partner_email: { bookingId: string; template: PartnerEmailTemplate };
 };
 
+/**
+ * A manual host swap, carried by its emails so the text can name the actor and both hosts.
+ * Ids only; names are loaded when the email is sent.
+ */
+export type HostSwapRef = { swapId: string; actorUserId: string; fromUserId: string; toUserId: string };
+
 /** Booking changes that Slack booking notices report (slack_dm_send and slack_channel_post). */
 export type BookingNoticeEvent = "created" | "rescheduled" | "cancelled" | "reassigned";
 
@@ -96,4 +131,18 @@ export const REMINDER_JOB_KINDS = ["email_send", "sms_send", "slack_dm_send"] as
  */
 export const DELTA_JOB_KINDS = ["graph_delta_sync"] as const;
 
+/**
+ * Job kinds run only by /api/cron/salesforce-jobs (src/server/salesforce/lane.ts), behind the
+ * n8n circuit breakers. The main worker never claims them, so a slow n8n or Salesforce never
+ * delays confirmation emails, Outlook or Slack.
+ */
+export const SALESFORCE_JOB_KINDS = [
+  "sf_lead_create",
+  "sf_lead_owner_sync",
+  "rep_no_show_check",
+  "rep_no_show_followup",
+  "sf_rep_no_show_task",
+] as const;
+export type SalesforceJobKind = (typeof SALESFORCE_JOB_KINDS)[number];
+
 export type JobKind = keyof JobPayloads;
```

Modify `src/server/salesforce/settings.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/salesforce/settings.ts
+++ b/src/server/salesforce/settings.ts
@@ -39,6 +39,11 @@ export type SfSettingsRow = {
   partner_email_bcc: string[];
   /** Reply-To of partner emails; null uses EMAIL_FROM. */
   partner_email_reply_to: string | null;
+  /**
+   * "Change the Salesforce Lead owner when the host changes" (spec 3.7). Only effective with
+   * owner mode assigned_host and SF_LEAD_OWNER_SYNC on.
+   */
+  sync_owner_on_host_change: boolean;
   updated_by: string | null;
   updated_at: Date;
 };
@@ -77,6 +82,7 @@ export const SF_SETTINGS_COLUMNS = [
   "partner_email_to",
   "partner_email_bcc",
   "partner_email_reply_to",
+  "sync_owner_on_host_change",
   "updated_by",
   "updated_at",
 ] as const;
```

Create `src/server/salesforce/owner-sync-jobs.ts`:

```ts
import "server-only";
import { z } from "zod";
import type { Db } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";
import { getEffectiveSfSettings } from "@/server/salesforce/settings";
import { launchSwitchesIn } from "@/server/settings/switches";
import type { SalesforceOwnerEnqueue } from "@/lib/host-swap";

/**
 * Enqueuing the Salesforce Lead owner sync (spec 3.1 and 3.6). The handler is
 * src/server/salesforce/owner-sync.ts; it re-reads every condition when it runs.
 *
 * Job keys (unique per kind):
 *   swap    <bookingId>:sf_owner:<swapId>
 *   resync  <bookingId>:sf_owner:resync:<resyncId>
 */

export const OWNER_SYNC_JOB_KIND = "sf_lead_owner_sync";

export type OwnerSyncPayload = JobPayloads["sf_lead_owner_sync"];

export const ownerSyncPayloadSchema = z.object({
  bookingId: z.uuid(),
  trigger: z.enum(["swap", "resync"]),
  requestId: z.uuid(),
  overrideOwnerGuard: z.boolean().optional(),
});

export function ownerSyncJobKey(p: Pick<OwnerSyncPayload, "bookingId" | "trigger" | "requestId">): string {
  return p.trigger === "resync" ? `${p.bookingId}:sf_owner:resync:${p.requestId}` : `${p.bookingId}:sf_owner:${p.requestId}`;
}

/** Adds one owner sync job. Returns the job id, or null when the same key was enqueued before. */
export async function enqueueOwnerSync(db: Db, payload: OwnerSyncPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "sf_lead_owner_sync",
    payload: { ...payload },
    idempotencyKey: ownerSyncJobKey(payload),
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: payload.bookingId,
  });
}

/**
 * Whether a manual swap syncs the Lead owner (A8, spec 3.1), without enqueuing anything. In
 * order: the primary host did not change (not_primary); the booking is imported (imported);
 * SF_LEAD_OWNER_SYNC is off (disabled); the page's effective Salesforce settings are missing
 * (page_setting_off) or their owner mode is not assigned_host (owner_mode); the page's
 * sync_owner_on_host_change is off (page_setting_off). Partner protection is not checked here;
 * the handler checks it when it runs. Read on `db`, normally the swap transaction.
 */
export async function ownerSyncPlan(
  db: Db,
  input: { eventTypeId: string; primaryChanged: boolean; imported: boolean },
): Promise<SalesforceOwnerEnqueue> {
  if (!input.primaryChanged) return { status: "not_applicable", reason: "not_primary" };
  if (input.imported) return { status: "not_applicable", reason: "imported" };
  if (!(await launchSwitchesIn(db)).sfLeadOwnerSync) return { status: "not_applicable", reason: "disabled" };
  const { settings } = await getEffectiveSfSettings(input.eventTypeId, db);
  if (!settings) return { status: "not_applicable", reason: "page_setting_off" };
  if (settings.owner_mode !== "assigned_host") return { status: "not_applicable", reason: "owner_mode" };
  if (!settings.sync_owner_on_host_change) return { status: "not_applicable", reason: "page_setting_off" };
  return { status: "queued", reason: null };
}

/**
 * The swap transaction's one call (work package B): plans and, when it applies, enqueues the
 * owner sync keyed by the swap id. Returns what the REST answer reports as salesforceOwner.
 */
export async function enqueueOwnerSyncForSwap(
  db: Db,
  input: { bookingId: string; eventTypeId: string; primaryChanged: boolean; imported: boolean; swapId: string },
): Promise<SalesforceOwnerEnqueue> {
  const plan = await ownerSyncPlan(db, input);
  if (plan.status === "queued") {
    await enqueueOwnerSync(db, { bookingId: input.bookingId, trigger: "swap", requestId: input.swapId });
  }
  return plan;
}
```

Create `src/server/no-shows/job-enqueue.ts`:

```ts
import "server-only";
import { z } from "zod";
import type { Db } from "@/server/db/client";
import { enqueue } from "@/server/jobs/queue";
import type { JobPayloads } from "@/server/jobs/kinds";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";

/**
 * Enqueuing the rep no-show jobs (spec 6.3, 6.4, 6.5 and 6.7). Handlers: rep_no_show_check and
 * rep_no_show_followup in src/server/no-shows/jobs.ts, sf_rep_no_show_task in
 * src/server/salesforce/no-show-task.ts. All run on the Salesforce lane.
 *
 * Job keys (unique per kind):
 *   rep_no_show_check     <bookingId>:rep_no_show_check:<attempt>
 *   rep_no_show_followup  <bookingId>:rep_no_show_followup:<checkId>
 *   sf_rep_no_show_task   <bookingId>:sf_task:rep_no_show:<noShowId>          (create)
 *                         <bookingId>:sf_task:rep_no_show_clear:<noShowId>    (clear; also enqueued
 *                                                                              by app.clear_rep_no_show)
 */

/** 12 attempts on the lead retry schedule: the 12-hour step repeats, about 74 hours in all. */
export const REP_NO_SHOW_CHECK_MAX_ATTEMPTS = 12;

export const repNoShowCheckPayloadSchema = z.object({ bookingId: z.uuid(), attempt: z.number().int().min(1).max(100) });
export const repNoShowFollowupPayloadSchema = z.object({ bookingId: z.uuid(), checkId: z.uuid() });
export const repNoShowTaskPayloadSchema = z.object({ bookingId: z.uuid(), noShowId: z.uuid(), action: z.enum(["create", "clear"]) });

export type RepNoShowCheckPayload = JobPayloads["rep_no_show_check"];
export type RepNoShowFollowupPayload = JobPayloads["rep_no_show_followup"];
export type RepNoShowTaskPayload = JobPayloads["sf_rep_no_show_task"];

export function repNoShowCheckKey(p: RepNoShowCheckPayload): string {
  return `${p.bookingId}:rep_no_show_check:${p.attempt}`;
}

export function repNoShowFollowupKey(p: RepNoShowFollowupPayload): string {
  return `${p.bookingId}:rep_no_show_followup:${p.checkId}`;
}

export function repNoShowTaskKey(p: RepNoShowTaskPayload): string {
  return p.action === "create"
    ? `${p.bookingId}:sf_task:rep_no_show:${p.noShowId}`
    : `${p.bookingId}:sf_task:rep_no_show_clear:${p.noShowId}`;
}

export async function enqueueRepNoShowCheck(db: Db, p: RepNoShowCheckPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "rep_no_show_check",
    payload: { bookingId: p.bookingId, attempt: p.attempt },
    idempotencyKey: repNoShowCheckKey(p),
    maxAttempts: REP_NO_SHOW_CHECK_MAX_ATTEMPTS,
    bookingId: p.bookingId,
  });
}

/** `runAt` is the check's due_at plus 24 hours (REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS). */
export async function enqueueRepNoShowFollowup(db: Db, p: RepNoShowFollowupPayload & { runAt: Date }): Promise<string | null> {
  return enqueue(db, {
    kind: "rep_no_show_followup",
    payload: { bookingId: p.bookingId, checkId: p.checkId },
    idempotencyKey: repNoShowFollowupKey(p),
    runAt: p.runAt,
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: p.bookingId,
  });
}

export async function enqueueRepNoShowTask(db: Db, p: RepNoShowTaskPayload): Promise<string | null> {
  return enqueue(db, {
    kind: "sf_rep_no_show_task",
    payload: { bookingId: p.bookingId, noShowId: p.noShowId, action: p.action },
    idempotencyKey: repNoShowTaskKey(p),
    maxAttempts: sfLeadMaxAttempts(),
    bookingId: p.bookingId,
  });
}
```

Create `src/server/salesforce/owner-sync.ts` (stub; work package F replaces the body):

```ts
import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * sf_lead_owner_sync handler (spec 3.3). Work package F replaces the stub below with the
 * level-triggered owner sync; the factory name, its deps and the handler key stay.
 */

export type OwnerSyncDeps = LeadActionDeps & { sql?: Sql };

export function createOwnerSyncHandlers(deps: OwnerSyncDeps = {}): Record<string, JobHandler> {
  void deps;
  const handler: JobHandler = async () => {
    throw new DeferJobError("The sf_lead_owner_sync handler is not available in this build", 3600);
  };
  return { sf_lead_owner_sync: handler };
}

/** Job handlers owned by the owner sync module. Keys are job kinds. */
export const ownerSyncHandlers: Record<string, JobHandler> = createOwnerSyncHandlers();
```

Create `src/server/no-shows/jobs.ts` (stub; work package I replaces the bodies):

```ts
import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * rep_no_show_check and rep_no_show_followup handlers (spec 6.3 and 6.7). Work package I
 * replaces the stubs below; the factory name, its deps and the handler keys stay.
 */

export type RepNoShowJobDeps = LeadActionDeps & { sql?: Sql; clock?: () => Date };

export function createRepNoShowHandlers(deps: RepNoShowJobDeps = {}): Record<string, JobHandler> {
  void deps;
  const notReady = (kind: string): JobHandler => async () => {
    throw new DeferJobError(`The ${kind} handler is not available in this build`, 3600);
  };
  return { rep_no_show_check: notReady("rep_no_show_check"), rep_no_show_followup: notReady("rep_no_show_followup") };
}

/** Job handlers owned by the no-shows module. Keys are job kinds. */
export const repNoShowHandlers: Record<string, JobHandler> = createRepNoShowHandlers();
```

Create `src/server/salesforce/no-show-task.ts` (stub; work package I replaces the body):

```ts
import "server-only";
import { DeferJobError, type JobHandler } from "@/server/jobs/types";
import type { LeadActionDeps } from "@/server/salesforce/n8n-client";
import type { Sql } from "@/server/db/client";

/**
 * sf_rep_no_show_task handler (spec 6.4 and 6.5). Work package I replaces the stub below; the
 * factory name, its deps and the handler key stay.
 */

export type RepNoShowTaskDeps = LeadActionDeps & { sql?: Sql };

export function createRepNoShowTaskHandlers(deps: RepNoShowTaskDeps = {}): Record<string, JobHandler> {
  void deps;
  const handler: JobHandler = async () => {
    throw new DeferJobError("The sf_rep_no_show_task handler is not available in this build", 3600);
  };
  return { sf_rep_no_show_task: handler };
}

/** Job handlers owned by the rep no-show Task module. Keys are job kinds. */
export const repNoShowTaskHandlers: Record<string, JobHandler> = createRepNoShowTaskHandlers();
```

Modify `src/server/jobs/registry.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/jobs/registry.ts
+++ b/src/server/jobs/registry.ts
@@ -1,6 +1,6 @@
 import "server-only";
 import type { JobHandler } from "@/server/jobs/types";
-import { DELTA_JOB_KINDS } from "@/server/jobs/kinds";
+import { DELTA_JOB_KINDS, SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
 import { graphHandlers } from "@/server/graph/jobs";
 import { slackHandlers } from "@/server/slack/jobs";
 import { salesforceHandlers } from "@/server/salesforce/jobs";
@@ -11,6 +11,9 @@ import { smsHandlers } from "@/server/sms/jobs";
 import { slackDmHandlers } from "@/server/slack/dm-jobs";
 import { webhookHandlers } from "@/server/webhooks/jobs";
 import { alertHandlers } from "@/server/alerts/jobs";
+import { ownerSyncHandlers } from "@/server/salesforce/owner-sync";
+import { repNoShowHandlers } from "@/server/no-shows/jobs";
+import { repNoShowTaskHandlers } from "@/server/salesforce/no-show-task";
 
 export const jobHandlers: Record<string, JobHandler> = {
   ...graphHandlers,
@@ -23,9 +26,15 @@ export const jobHandlers: Record<string, JobHandler> = {
   ...slackDmHandlers,
   ...webhookHandlers,
   ...alertHandlers,
+  ...ownerSyncHandlers,
+  ...repNoShowHandlers,
+  ...repNoShowTaskHandlers,
 };
 
-/** Kinds run by the main /api/cron/jobs worker: every registered kind except DELTA_JOB_KINDS. */
+/**
+ * Kinds run by the main /api/cron/jobs worker: every registered kind except DELTA_JOB_KINDS
+ * (/api/cron/graph-delta-jobs) and SALESFORCE_JOB_KINDS (/api/cron/salesforce-jobs).
+ */
 export const mainWorkerKinds: string[] = Object.keys(jobHandlers).filter(
-  (kind) => !(DELTA_JOB_KINDS as readonly string[]).includes(kind),
+  (kind) => !(DELTA_JOB_KINDS as readonly string[]).includes(kind) && !(SALESFORCE_JOB_KINDS as readonly string[]).includes(kind),
 );
```

- [ ] **Step 5: Run the tests**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/job-registry.test.ts tests/unit/no-show-rules.test.ts tests/unit/host-swap-types.test.ts tests/unit/launch-reasons.test.ts
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-enqueue.test.ts tests/integration/job-worker.test.ts tests/integration/alerts.test.ts tests/integration/outlook-retry.test.ts
```

Expected: PASS (job-registry 5, no-show-rules 5, host-swap-types 2, launch-reasons 3, launch-enqueue 5, job-worker 12, and the two unchanged files).

- [ ] **Step 6: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/lib/no-show-rules.ts \
  src/lib/host-swap.ts \
  src/lib/launch-reasons.ts \
  src/server/salesforce/lane-results.ts \
  src/server/jobs/kinds.ts \
  src/server/salesforce/settings.ts \
  src/server/salesforce/owner-sync-jobs.ts \
  src/server/no-shows/job-enqueue.ts \
  src/server/salesforce/owner-sync.ts \
  src/server/no-shows/jobs.ts \
  src/server/salesforce/no-show-task.ts \
  src/server/jobs/registry.ts \
  tests/unit/job-registry.test.ts \
  tests/integration/job-worker.test.ts \
  tests/unit/no-show-rules.test.ts \
  tests/unit/host-swap-types.test.ts \
  tests/unit/launch-reasons.test.ts \
  tests/integration/launch-enqueue.test.ts
git commit -F - <<'EOF'
Add the launch job kinds, shared rules and enqueue helpers

Payload types and keys for the owner sync, rep no-show check, follow-up and Task jobs,
the Salesforce lane kind list, the owner sync plan for swaps, handler stubs that defer
until their packages land, and the shared host swap types, no-show rules and reason codes.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A10: Salesforce lane, circuit breakers and `/api/cron/salesforce-jobs`

**Files:**
- Create: `src/server/salesforce/circuit-breaker.ts`, `src/server/salesforce/lane.ts`, `src/server/no-shows/sweep.ts` (stub, owned by I afterwards), `src/app/api/cron/salesforce-jobs/route.ts`
- Modify: `src/server/jobs/worker.ts` (`maxJobs`), `vercel.json` (ninth cron)
- Test: `tests/integration/salesforce-lane.test.ts`

**Interfaces:**
- Consumes: `SALESFORCE_JOB_KINDS`, `jobHandlers` (Task A9), `runJobs()`, `assertCron()`, `logError()`.
- Produces (overview, contract C4): `BREAKER_THRESHOLD = 5`, `BREAKER_PAUSE_SECONDS = 300`, `BREAKER_NAMES`, `BREAKER_KINDS`, `breakerFor(kind)`, `breakerStates(db)`, `openBreakers(db)`, `recordBreakerFailure(db, name)`, `recordBreakerSuccess(db, name)`; `withBreakers(handlers, sql)`, `laneHandlers()`, `runSalesforceLane({ deadlineMs, sql?, handlers? })`, `type LaneReport`; `runRepNoShowSweep(opts?)`, `type SweepReport` (stub returns zeros); `runJobs(..., { maxJobs })`; the route `GET /api/cron/salesforce-jobs`.

Lane rule (contract C4): a handler on the lane throws `RetryAfterError` (or a subclass) only for a transient n8n failure; that is what the breaker counts.

- [ ] **Step 1: Write the failing test**

Create `tests/integration/salesforce-lane.test.ts`:

```ts
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, truncateAll } from "../helpers/db";
import type { Sql } from "@/server/db/client";
import { jobHandlers, mainWorkerKinds } from "@/server/jobs/registry";
import { runJobs } from "@/server/jobs/worker";
import { DeferJobError, PermanentJobError, RetryAfterError, type JobHandler } from "@/server/jobs/types";
import { BREAKER_PAUSE_SECONDS, BREAKER_THRESHOLD, breakerFor, breakerStates } from "@/server/salesforce/circuit-breaker";
import { runSalesforceLane } from "@/server/salesforce/lane";
import { GET } from "@/app/api/cron/salesforce-jobs/route";

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

async function addJob(kind: string): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, idempotency_key, max_attempts)
    values (${kind}, ${sql.json({ bookingId: randomUUID(), attempt: 1 })}, ${randomUUID()}, 8)
    returning id
  `;
  return j.id;
}

async function jobsOf(kind: string) {
  return sql<{ status: string; attempts: number }[]>`select status::text as status, attempts from app.jobs where kind = ${kind} order by created_at, id`;
}

const transient: JobHandler = async () => {
  throw new RetryAfterError("n8n returned HTTP 503", 60);
};
const ok: JobHandler = async () => ({ result: { status: "ok" } });

describe("Salesforce lane", () => {
  it("maps every lane kind to its breaker", () => {
    expect(breakerFor("sf_lead_create")).toBe("n8n_lead_create");
    for (const k of ["sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"]) {
      expect(breakerFor(k)).toBe("n8n_lead_actions");
    }
    expect(breakerFor("email_send")).toBeNull();
  });

  it("is the only worker that claims lane kinds", async () => {
    const id = await addJob("sf_lead_create");
    const report = await runJobs(jobHandlers, { sql, kinds: mainWorkerKinds, deadlineMs: 3000 });
    expect(report.claimed).toBe(0);
    const [job] = await sql`select status::text as status, attempts from app.jobs where id = ${id}`;
    expect(job).toEqual({ status: "pending", attempts: 0 });
  });

  it("opens a breaker after five transient failures and pauses only its own kinds", async () => {
    for (let i = 0; i < BREAKER_THRESHOLD + 2; i++) await addJob("rep_no_show_check");
    await addJob("sf_lead_create");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { rep_no_show_check: transient, sf_lead_create: ok } });

    expect(report.paused).toEqual(["n8n_lead_actions"]);
    expect(report.succeeded).toBe(1);
    const checks = await jobsOf("rep_no_show_check");
    expect(checks.filter((j) => j.status === "failed")).toHaveLength(BREAKER_THRESHOLD);
    // The jobs left while the breaker is open use no attempts.
    expect(checks.filter((j) => j.status === "pending")).toEqual([
      { status: "pending", attempts: 0 },
      { status: "pending", attempts: 0 },
    ]);
    expect(await jobsOf("sf_lead_create")).toEqual([{ status: "succeeded", attempts: 1 }]);

    const states = await breakerStates(sql);
    const actions = states.find((s) => s.name === "n8n_lead_actions")!;
    expect(actions.consecutiveFailures).toBe(BREAKER_THRESHOLD);
    const pauseMs = actions.openUntil!.getTime() - Date.now();
    expect(pauseMs).toBeGreaterThan((BREAKER_PAUSE_SECONDS - 30) * 1000);
    expect(pauseMs).toBeLessThanOrEqual(BREAKER_PAUSE_SECONDS * 1000);
    expect(states.find((s) => s.name === "n8n_lead_create")).toEqual({ name: "n8n_lead_create", consecutiveFailures: 0, openUntil: null });
  });

  it("re-opens at once when the first job after the pause fails", async () => {
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() - interval '1 second')`;
    for (let i = 0; i < 3; i++) await addJob("sf_lead_owner_sync");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_lead_owner_sync: transient } });
    expect(report.claimed).toBe(1);
    const [state] = (await breakerStates(sql)).filter((s) => s.name === "n8n_lead_actions");
    expect(state.consecutiveFailures).toBe(6);
    expect(state.openUntil!.getTime()).toBeGreaterThan(Date.now());
  });

  it("closes and resets after a success", async () => {
    await sql`insert into app.circuit_breakers (name, consecutive_failures, open_until) values ('n8n_lead_actions', 5, now() - interval '1 second')`;
    for (let i = 0; i < 3; i++) await addJob("sf_rep_no_show_task");
    const report = await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { sf_rep_no_show_task: ok } });
    expect(report).toMatchObject({ claimed: 3, succeeded: 3, paused: [] });
    expect((await breakerStates(sql)).find((s) => s.name === "n8n_lead_actions")).toEqual({
      name: "n8n_lead_actions",
      consecutiveFailures: 0,
      openUntil: null,
    });
  });

  it("does not count deferrals or permanent failures", async () => {
    await addJob("rep_no_show_followup");
    await addJob("sf_lead_owner_sync");
    const defer: JobHandler = async () => {
      throw new DeferJobError("waiting for the lead job", 300);
    };
    const permanent: JobHandler = async () => {
      throw new PermanentJobError("n8n rejected the request (HTTP 422)");
    };
    await runSalesforceLane({ sql, deadlineMs: 10_000, handlers: { rep_no_show_followup: defer, sf_lead_owner_sync: permanent } });
    expect(await sql`select * from app.circuit_breakers`).toEqual([]);
    expect(await jobsOf("rep_no_show_followup")).toEqual([{ status: "pending", attempts: 0 }]);
    expect(await jobsOf("sf_lead_owner_sync")).toEqual([{ status: "dead", attempts: 1 }]);
  });

  it("keeps the stub handlers' jobs pending without using attempts", async () => {
    await addJob("sf_rep_no_show_task");
    await runSalesforceLane({ sql, deadlineMs: 5000 });
    expect(await jobsOf("sf_rep_no_show_task")).toEqual([{ status: "pending", attempts: 0 }]);
  });
});

describe("GET /api/cron/salesforce-jobs", () => {
  it("refuses requests without the cron secret", async () => {
    const res = await GET(new Request("http://localhost/api/cron/salesforce-jobs"));
    expect(res.status).toBe(401);
  });

  it("runs the sweep and then the lane", async () => {
    const res = await GET(
      new Request("http://localhost/api/cron/salesforce-jobs", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      sweep: { firstChecks: 0, rechecks: 0, mode: "off" },
      claimed: 0,
      succeeded: 0,
      retried: 0,
      dead: 0,
      unknownKind: 0,
      paused: [],
    });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/salesforce-lane.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/salesforce/circuit-breaker"`.

- [ ] **Step 3: Implement**

Modify `src/server/jobs/worker.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/jobs/worker.ts
+++ b/src/server/jobs/worker.ts
@@ -71,17 +71,19 @@ async function claimNext(sql: Sql, kinds: string[]): Promise<ClaimedJob | null>
  * deadline is checked before each job: no job starts after deadlineMs, so a caller with a
  * hard time limit sets deadlineMs to that limit minus JOB_HEADROOM_MS. Because jobs are
  * claimed one at a time, none is left claimed but not started when the deadline passes.
+ * `maxJobs` stops after that many claims (the Salesforce lane re-reads its circuit breakers
+ * between jobs).
  */
 export async function runJobs(
   handlers: Record<string, JobHandler>,
-  opts: { deadlineMs?: number; kinds?: string[]; sql?: Sql } = {},
+  opts: { deadlineMs?: number; kinds?: string[]; sql?: Sql; maxJobs?: number } = {},
 ): Promise<WorkerReport> {
   const sql = opts.sql ?? service();
   const deadline = Date.now() + (opts.deadlineMs ?? 45_000);
   const report: WorkerReport = { claimed: 0, succeeded: 0, retried: 0, dead: 0, unknownKind: 0 };
   const kinds = opts.kinds ?? Object.keys(handlers);
 
-  while (Date.now() < deadline) {
+  while (Date.now() < deadline && report.claimed < (opts.maxJobs ?? Number.POSITIVE_INFINITY)) {
     const claimed = await claimNext(sql, kinds);
     if (!claimed) break;
     report.claimed++;
```

Create `src/server/salesforce/circuit-breaker.ts`:

```ts
import "server-only";
import type { Db } from "@/server/db/client";
import type { SalesforceJobKind } from "@/server/jobs/kinds";

/**
 * Circuit breakers of the Salesforce lane (spec section 7), one per n8n workflow, so an inactive
 * Lead Actions workflow cannot pause Lead Create:
 *
 *   n8n_lead_create   sf_lead_create
 *   n8n_lead_actions  sf_lead_owner_sync, rep_no_show_check, rep_no_show_followup, sf_rep_no_show_task
 *
 * BREAKER_THRESHOLD transient failures in a row (timeout, network error, 401, 404, 429, 5xx)
 * open the breaker for BREAKER_PAUSE_SECONDS. While it is open the lane does not claim the
 * breaker's kinds, so their jobs stay pending and use no attempts. After the pause the lane
 * tries a job again: another failure re-opens the breaker at once (the count is still at or
 * above the threshold); a success resets it.
 *
 * State lives in app.circuit_breakers (no app_user grants): read and write it on the service
 * connection only.
 */

export const BREAKER_THRESHOLD = 5;
export const BREAKER_PAUSE_SECONDS = 300;

export const BREAKER_NAMES = ["n8n_lead_create", "n8n_lead_actions"] as const;
export type BreakerName = (typeof BREAKER_NAMES)[number];

export const BREAKER_KINDS: Readonly<Record<BreakerName, readonly SalesforceJobKind[]>> = {
  n8n_lead_create: ["sf_lead_create"],
  n8n_lead_actions: ["sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"],
};

/** The breaker that guards a job kind, or null for kinds outside the Salesforce lane. */
export function breakerFor(kind: string): BreakerName | null {
  for (const name of BREAKER_NAMES) if ((BREAKER_KINDS[name] as readonly string[]).includes(kind)) return name;
  return null;
}

export type BreakerState = { name: BreakerName; consecutiveFailures: number; openUntil: Date | null };

/** Both breakers; a breaker without a row has never failed. */
export async function breakerStates(db: Db): Promise<BreakerState[]> {
  const rows = await db<{ name: BreakerName; consecutive_failures: number; open_until: Date | null }[]>`
    select name, consecutive_failures, open_until from app.circuit_breakers
  `;
  const byName = new Map(rows.map((r) => [r.name, r]));
  return BREAKER_NAMES.map((name) => {
    const r = byName.get(name);
    return { name, consecutiveFailures: r?.consecutive_failures ?? 0, openUntil: r?.open_until ?? null };
  });
}

/** Breakers whose pause has not ended (database time). */
export async function openBreakers(db: Db): Promise<BreakerName[]> {
  const rows = await db<{ name: BreakerName }[]>`
    select name from app.circuit_breakers where open_until is not null and open_until > now()
  `;
  return rows.map((r) => r.name);
}

/** Counts one transient failure; the threshold-th failure in a row (and any after it) opens the breaker. */
export async function recordBreakerFailure(db: Db, name: BreakerName): Promise<BreakerState> {
  const [r] = await db<{ consecutive_failures: number; open_until: Date | null }[]>`
    insert into app.circuit_breakers (name, consecutive_failures, open_until, updated_at)
    values (${name}, 1,
            case when 1 >= ${BREAKER_THRESHOLD} then now() + make_interval(secs => ${BREAKER_PAUSE_SECONDS}) end,
            now())
    on conflict (name) do update set
      consecutive_failures = app.circuit_breakers.consecutive_failures + 1,
      open_until = case
        when app.circuit_breakers.consecutive_failures + 1 >= ${BREAKER_THRESHOLD}
          then now() + make_interval(secs => ${BREAKER_PAUSE_SECONDS})
        else app.circuit_breakers.open_until
      end,
      updated_at = now()
    returning consecutive_failures, open_until
  `;
  return { name, consecutiveFailures: r.consecutive_failures, openUntil: r.open_until };
}

/** A success closes the breaker and resets its count. */
export async function recordBreakerSuccess(db: Db, name: BreakerName): Promise<void> {
  await db`
    update app.circuit_breakers set consecutive_failures = 0, open_until = null, updated_at = now()
    where name = ${name} and (consecutive_failures <> 0 or open_until is not null)
  `;
}
```

Create `src/server/salesforce/lane.ts`:

```ts
import "server-only";
import { service, type Sql } from "@/server/db/client";
import { SALESFORCE_JOB_KINDS } from "@/server/jobs/kinds";
import { jobHandlers } from "@/server/jobs/registry";
import { RetryAfterError, type JobHandler } from "@/server/jobs/types";
import { runJobs, type WorkerReport } from "@/server/jobs/worker";
import { breakerFor, openBreakers, recordBreakerFailure, recordBreakerSuccess, type BreakerName } from "@/server/salesforce/circuit-breaker";

/**
 * The Salesforce lane (spec section 7): runs SALESFORCE_JOB_KINDS one job at a time, behind the
 * n8n circuit breakers. /api/cron/salesforce-jobs calls it after the rep no-show sweep.
 *
 * Breaker accounting wraps each handler:
 * - the handler returns: success, the breaker closes;
 * - it throws RetryAfterError or a subclass (N8nTransientError, the lead job's retryable
 *   errors, a 429 with Retry-After): a transient n8n failure, counted;
 * - anything else (DeferJobError, PermanentJobError, database errors): not counted.
 * So lane handlers must throw RetryAfterError only for transient n8n failures.
 */

export type LaneReport = WorkerReport & { paused: BreakerName[] };

/** Wraps lane handlers with breaker accounting on `sql`. */
export function withBreakers(handlers: Record<string, JobHandler>, sql: Sql): Record<string, JobHandler> {
  const out: Record<string, JobHandler> = {};
  for (const [kind, handler] of Object.entries(handlers)) {
    const breaker = breakerFor(kind);
    if (!breaker) continue;
    out[kind] = async (job, ctx) => {
      try {
        const result = await handler(job, ctx);
        await recordBreakerSuccess(sql, breaker);
        return result;
      } catch (err) {
        if (err instanceof RetryAfterError) await recordBreakerFailure(sql, breaker);
        throw err;
      }
    };
  }
  return out;
}

/** The registered handlers of the lane's kinds. */
export function laneHandlers(): Record<string, JobHandler> {
  return Object.fromEntries(SALESFORCE_JOB_KINDS.filter((k) => jobHandlers[k]).map((k) => [k, jobHandlers[k]]));
}

/**
 * Runs lane jobs until the deadline, re-reading the breakers before each claim so that an
 * opening breaker stops its kinds at once. `handlers` defaults to the registered ones.
 */
export async function runSalesforceLane(opts: { deadlineMs: number; sql?: Sql; handlers?: Record<string, JobHandler> }): Promise<LaneReport> {
  const sql = opts.sql ?? service();
  const handlers = withBreakers(opts.handlers ?? laneHandlers(), sql);
  const deadline = Date.now() + opts.deadlineMs;
  const report: LaneReport = { claimed: 0, succeeded: 0, retried: 0, dead: 0, unknownKind: 0, paused: [] };

  while (Date.now() < deadline) {
    const open = await openBreakers(sql);
    for (const name of open) if (!report.paused.includes(name)) report.paused.push(name);
    const kinds = Object.keys(handlers).filter((k) => !open.includes(breakerFor(k)!));
    if (!kinds.length) break;
    const r = await runJobs(handlers, { sql, kinds, deadlineMs: deadline - Date.now(), maxJobs: 1 });
    report.claimed += r.claimed;
    report.succeeded += r.succeeded;
    report.retried += r.retried;
    report.dead += r.dead;
    report.unknownKind += r.unknownKind;
    if (r.claimed === 0) break;
  }
  return report;
}
```

Create `src/server/no-shows/sweep.ts` (stub; work package I replaces the body):

```ts
import "server-only";
import type { Sql } from "@/server/db/client";

/**
 * The rep no-show sweep (spec 6.3), run at the start of every /api/cron/salesforce-jobs run.
 * Work package I replaces the stub below with the selection of first checks and re-checks and
 * the rep_no_show_check enqueues; the name, options and report shape stay.
 */

export type SweepReport = { firstChecks: number; rechecks: number; mode: "off" | "record" | "notify" };

export async function runRepNoShowSweep(opts: { sql?: Sql; now?: Date } = {}): Promise<SweepReport> {
  void opts;
  return { firstChecks: 0, rechecks: 0, mode: "off" };
}
```

Create `src/app/api/cron/salesforce-jobs/route.ts`:

```ts
import { NextResponse } from "next/server";
import { assertCron } from "@/server/http/cron";
import { JOB_HEADROOM_MS } from "@/server/jobs/worker";
import { logError } from "@/server/errors/log";
import { runRepNoShowSweep, type SweepReport } from "@/server/no-shows/sweep";
import { runSalesforceLane } from "@/server/salesforce/lane";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Runs every minute (vercel.json). First the rep no-show sweep (spec 6.3), then the Salesforce
 * lane: sf_lead_create, sf_lead_owner_sync, rep_no_show_check, rep_no_show_followup and
 * sf_rep_no_show_task behind the n8n circuit breakers. The main /api/cron/jobs worker never
 * claims these kinds, so a slow n8n never delays confirmations, Outlook or Slack. A failing
 * sweep is logged and does not stop the lane.
 */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const started = Date.now();
  let sweep: SweepReport | { error: true };
  try {
    sweep = await runRepNoShowSweep();
  } catch (err) {
    await logError(err, { source: "cron", route: "/api/cron/salesforce-jobs", context: { step: "rep_no_show_sweep" } });
    sweep = { error: true };
  }
  const lane = await runSalesforceLane({ deadlineMs: maxDuration * 1000 - JOB_HEADROOM_MS - (Date.now() - started) });
  return NextResponse.json({ sweep, ...lane });
}
```

Modify `vercel.json`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/vercel.json
+++ b/vercel.json
@@ -6,6 +6,7 @@
     { "path": "/api/cron/graph-subscriptions", "schedule": "0 */6 * * *" },
     { "path": "/api/cron/graph-delta", "schedule": "*/15 * * * *" },
     { "path": "/api/cron/graph-delta-jobs", "schedule": "* * * * *" },
+    { "path": "/api/cron/salesforce-jobs", "schedule": "* * * * *" },
     { "path": "/api/cron/reminders", "schedule": "*/5 * * * *" },
     { "path": "/api/cron/queue-sync-health", "schedule": "*/10 * * * *" },
     { "path": "/api/cron/alerts", "schedule": "*/10 * * * *" },
```

- [ ] **Step 4: Run the tests**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/salesforce-lane.test.ts tests/integration/job-worker.test.ts tests/integration/salesforce-leads.test.ts`
Expected: PASS (salesforce-lane 9 tests; the others unchanged).

- [ ] **Step 5: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/server/jobs/worker.ts \
  src/server/salesforce/circuit-breaker.ts \
  src/server/salesforce/lane.ts \
  src/server/no-shows/sweep.ts \
  src/app/api/cron/salesforce-jobs/route.ts \
  vercel.json \
  tests/integration/salesforce-lane.test.ts
git commit -F - <<'EOF'
Run Salesforce jobs on their own lane behind n8n circuit breakers

A new every-minute cron, /api/cron/salesforce-jobs, runs the rep no-show sweep and then
the five Salesforce lane kinds one job at a time. Five transient n8n failures in a row
pause that workflow's kinds for five minutes without using attempts. The main worker no
longer claims these kinds.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A11: Salesforce job retry service

**Files:**
- Create: `src/server/salesforce/sf-jobs.ts`
- Test: `tests/integration/sf-jobs-retry.test.ts`

**Interfaces:**
- Consumes: `app.retry_sf_job`, `app.retry_sf_jobs`, `app.sf_jobs` (Task A5); `writeAdminOnlyAudit()` (Task A7); `SALESFORCE_JOB_KINDS`, `REP_NO_SHOW_CHECK_MAX_ATTEMPTS` (Task A9); `sfLeadMaxAttempts()`.
- Produces (overview, contract C4): `retrySfJob(actor: DbActor, jobId: string): Promise<SfJobRetryResult>`, `retrySfJobs(actor: DbActor, { kind, from, to }): Promise<{ retried; refused }>`, `class SfJobRetryError` with `code: "forbidden" | "not_found" | "refused" | "rescheduled" | "invalid"`, `sfJobRetryBudget(kind)`, `isSalesforceJobKind(value)`. Audit `sf_job.retry` and `sf_job.retry_bulk` in the same transaction. Package F builds the UI on these.

- [ ] **Step 1: Write the failing test**

Create `tests/integration/sf-jobs-retry.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { retrySfJob, retrySfJobs, SfJobRetryError } from "@/server/salesforce/sf-jobs";

/** app.retry_sf_job and app.retry_sf_jobs (migration 20261209120500) through their TS wrappers (sf-jobs.ts). */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const HOUR = 3_600_000;

async function setup() {
  const admin = await makeUser(sql, { role: "admin" });
  const manager = await makeUser(sql, { role: "manager" });
  const host = await makeUser(sql);
  const et = await makeIndividualEventType(sql, host.id);
  const booking = (startH: number, status: "confirmed" | "cancelled" = "confirmed") =>
    makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + startH * HOUR), end: new Date(Date.now() + (startH + 0.5) * HOUR), status });
  return { admin, manager, host, booking };
}

async function job(kind: string, payload: Record<string, unknown>, bookingId: string | null, status = "dead", createdAt: Date = new Date()): Promise<string> {
  const [j] = await sql<{ id: string }[]>`
    insert into app.jobs (kind, payload, booking_id, status, attempts, max_attempts, created_at)
    values (${kind}, ${sql.json(payload as never)}, ${bookingId}, ${status}, 8, 8, ${createdAt})
    returning id
  `;
  return j.id;
}


describe("retrySfJob", () => {
  it("retries a dead owner sync of a live booking and audits it", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24);
    const id = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b);
    const r = await retrySfJob(admin.id, id);
    expect(r).toMatchObject({ id, kind: "sf_lead_owner_sync", bookingId: b, status: "pending", prevStatus: "dead", attempts: 8, maxAttempts: 16 });
    const [audit] = await sql`select action, entity_type, entity_id, actor_user_id, after from app.audit_log`;
    expect(audit).toMatchObject({ action: "sf_job.retry", entity_type: "sf_job", entity_id: id, actor_user_id: admin.id });
    expect(audit.after).toMatchObject({ kind: "sf_lead_owner_sync", status: "pending" });
  });

  it("refuses an owner sync for a booking that is no longer live", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24, "cancelled");
    const id = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b);
    await expect(retrySfJob(admin.id, id)).rejects.toMatchObject({ code: "refused" });
    expect(await sql`select id from app.audit_log`).toEqual([]);
  });

  it("refuses a Task create for a cleared record but retries its clear", async () => {
    const { admin, host, booking } = await setup();
    const b = await booking(-1);
    const [n] = await sql<{ id: string }[]>`
      insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by_role)
      values (${b}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), 'admin') returning id
    `;
    const create = await job("sf_rep_no_show_task", { bookingId: b, noShowId: n.id, action: "create" }, b);
    const clearJob = await job("sf_rep_no_show_task", { bookingId: b, noShowId: n.id, action: "clear" }, b, "failed");
    await expect(retrySfJob(admin.id, create)).rejects.toMatchObject({ code: "refused" });
    expect(await retrySfJob(admin.id, clearJob)).toMatchObject({ status: "pending", prevStatus: "failed" });
  });

  it("sets an error check back to pending and refuses a decided one; checks get 12 attempts", async () => {
    const { admin, booking } = await setup();
    const b = await booking(-2);
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at, outcome, reason) values (${b}, 1, now(), 'error', 'n8n_unreachable'), (${b}, 2, now(), 'held', 'status_changed')`;
    const first = await job("rep_no_show_check", { bookingId: b, attempt: 1 }, b);
    const second = await job("rep_no_show_check", { bookingId: b, attempt: 2 }, b);
    expect(await retrySfJob(admin.id, first)).toMatchObject({ status: "pending", maxAttempts: 20 });
    const [check] = await sql`select outcome, reason, checked_at from app.rep_no_show_checks where attempt = 1`;
    expect(check).toEqual({ outcome: "pending", reason: null, checked_at: null });
    await expect(retrySfJob(admin.id, second)).rejects.toMatchObject({ code: "refused" });
  });

  it("retries a dead lead job through retry_sf_lead_job", async () => {
    const { admin, booking } = await setup();
    const b = await booking(24);
    await sql`update app.bookings set sf_lead_status = 'failed' where id = ${b}`;
    const id = await job("sf_lead_create", { bookingId: b }, b);
    expect(await retrySfJob(admin.id, id)).toMatchObject({ kind: "sf_lead_create", status: "pending", prevStatus: "dead" });
    const [bk] = await sql`select sf_lead_status from app.bookings where id = ${b}`;
    expect(bk.sf_lead_status).toBe("pending");
  });

  it("refuses non-admins, running jobs and other kinds", async () => {
    const { admin, manager, booking } = await setup();
    const b = await booking(24);
    const running = await job("sf_lead_owner_sync", { bookingId: b, trigger: "swap", requestId: b }, b, "running");
    const email = await job("email_send", { bookingId: b }, b);
    await expect(retrySfJob(manager.id, running)).rejects.toMatchObject({ code: "not_found" });
    await expect(retrySfJob(admin.id, running)).rejects.toMatchObject({ code: "refused" });
    await expect(retrySfJob(admin.id, email)).rejects.toBeInstanceOf(SfJobRetryError);
  });
});

describe("retrySfJobs", () => {
  it("retries dead jobs of one kind in the range, counting refusals", async () => {
    const { admin, booking } = await setup();
    const live = await booking(24);
    const cancelled = await booking(24, "cancelled");
    const inRange = new Date(Date.now() - 2 * HOUR);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "swap", requestId: live }, live, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "resync", requestId: cancelled }, live, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: cancelled, trigger: "swap", requestId: cancelled }, cancelled, "dead", inRange);
    await job("sf_lead_owner_sync", { bookingId: live, trigger: "swap", requestId: admin.id }, live, "dead", new Date(Date.now() - 48 * HOUR));
    await job("rep_no_show_followup", { bookingId: live, checkId: live }, live, "dead", inRange);

    const r = await retrySfJobs(admin.id, { kind: "sf_lead_owner_sync", from: new Date(Date.now() - 24 * HOUR), to: new Date() });
    expect(r).toEqual({ retried: 2, refused: 1 });
    const statuses = await sql<{ kind: string; status: string }[]>`select kind, status::text as status from app.jobs order by kind, status`;
    expect(statuses.filter((s) => s.status === "pending")).toHaveLength(2);
    const [audit] = await sql`select action, entity_id, after from app.audit_log`;
    expect(audit).toMatchObject({ action: "sf_job.retry_bulk", entity_id: "sf_lead_owner_sync" });
    expect(audit.after).toMatchObject({ kind: "sf_lead_owner_sync", retried: 2, refused: 1 });
  });

  it("refuses non-admins and an empty range", async () => {
    const { admin, manager } = await setup();
    await expect(retrySfJobs(manager.id, { kind: "rep_no_show_check", from: new Date(0), to: new Date() })).rejects.toMatchObject({ code: "forbidden" });
    await expect(retrySfJobs(admin.id, { kind: "rep_no_show_check", from: new Date(), to: new Date(0) })).rejects.toMatchObject({ code: "invalid" });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/sf-jobs-retry.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/salesforce/sf-jobs"`.

- [ ] **Step 3: Implement**

Create `src/server/salesforce/sf-jobs.ts`:

```ts
import "server-only";
import { withUser, type DbActor } from "@/server/db/client";
import { writeAdminOnlyAudit } from "@/server/booking/audit";
import type { JobRow } from "@/server/jobs/types";
import { SALESFORCE_JOB_KINDS, type SalesforceJobKind } from "@/server/jobs/kinds";
import { REP_NO_SHOW_CHECK_MAX_ATTEMPTS } from "@/server/no-shows/job-enqueue";
import { sfLeadMaxAttempts } from "@/server/salesforce/retry";

/**
 * Admin retries of Salesforce lane jobs (spec section 7), through app.retry_sf_job and
 * app.retry_sf_jobs under the admin's row-level security. Each writes its admin-only audit
 * entry (sf_job.retry, sf_job.retry_bulk) in the same transaction. Admin > Salesforce jobs
 * (work package F) calls these.
 *
 * Skipped outcomes are succeeded jobs and are not retried here: an admin redoes an owner sync
 * with Re-sync Salesforce owner.
 */

export type SfJobRetryErrorCode = "forbidden" | "not_found" | "refused" | "rescheduled" | "invalid";

export class SfJobRetryError extends Error {
  constructor(
    readonly code: SfJobRetryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SfJobRetryError";
  }
}

export type SfJobRetryResult = {
  id: string;
  kind: SalesforceJobKind;
  bookingId: string | null;
  status: string;
  attempts: number;
  maxAttempts: number;
  prevStatus: string;
};

/** Attempts a retried job gets: 12 for a rep no-show check, the lead budget otherwise. */
export function sfJobRetryBudget(kind: SalesforceJobKind): number {
  return kind === "rep_no_show_check" ? REP_NO_SHOW_CHECK_MAX_ATTEMPTS : sfLeadMaxAttempts();
}

export function isSalesforceJobKind(value: unknown): value is SalesforceJobKind {
  return typeof value === "string" && (SALESFORCE_JOB_KINDS as readonly string[]).includes(value);
}

function mapRetryError(err: unknown): never {
  const e = err as { code?: string; message?: string };
  switch (e?.code) {
    case "42501":
      throw new SfJobRetryError("forbidden", "Only admins can retry Salesforce jobs.");
    case "P0002":
      throw new SfJobRetryError("not_found", "Job not found.");
    case "55000":
      throw new SfJobRetryError("refused", String(e.message ?? "This job cannot be retried."));
    case "BTC01":
      throw new SfJobRetryError("rescheduled", "This booking was rescheduled. Retry the Salesforce job of the new booking instead.");
    case "22023":
      throw new SfJobRetryError("invalid", String(e.message ?? "The request is invalid."));
    default:
      throw err;
  }
}

/** Retries one dead or failed lane job. */
export async function retrySfJob(actor: DbActor, jobId: string): Promise<SfJobRetryResult> {
  const actorUserId = typeof actor === "string" ? actor : actor.id;
  try {
    return await withUser(actor, async (tx) => {
      const [job] = await tx<Pick<JobRow, "kind">[]>`select kind from app.sf_jobs where id = ${jobId}`;
      if (!job || !isSalesforceJobKind(job.kind)) throw new SfJobRetryError("not_found", "Job not found.");
      const [row] = await tx<
        { id: string; kind: SalesforceJobKind; booking_id: string | null; status: string; attempts: number; max_attempts: number; prev_status: string }[]
      >`
        select id, kind, booking_id, status::text as status, attempts, max_attempts, prev_status::text as prev_status
        from app.retry_sf_job(${jobId}, ${sfJobRetryBudget(job.kind)})
      `;
      await writeAdminOnlyAudit(tx, {
        action: "sf_job.retry",
        entityId: row.id,
        actorUserId,
        before: { status: row.prev_status },
        after: { kind: row.kind, bookingId: row.booking_id, status: row.status, maxAttempts: row.max_attempts },
      });
      return {
        id: row.id,
        kind: row.kind,
        bookingId: row.booking_id,
        status: row.status,
        attempts: row.attempts,
        maxAttempts: row.max_attempts,
        prevStatus: row.prev_status,
      };
    });
  } catch (err) {
    if (err instanceof SfJobRetryError) throw err;
    mapRetryError(err);
  }
}

/** Retries up to 500 dead jobs of one kind created in [from, to), applying each job's refusals. */
export async function retrySfJobs(
  actor: DbActor,
  input: { kind: SalesforceJobKind; from: Date; to: Date },
): Promise<{ retried: number; refused: number }> {
  if (!isSalesforceJobKind(input.kind)) throw new SfJobRetryError("invalid", "Unknown Salesforce job kind.");
  const actorUserId = typeof actor === "string" ? actor : actor.id;
  try {
    return await withUser(actor, async (tx) => {
      const [r] = await tx<{ retried: number; refused: number }[]>`
        select retried, refused from app.retry_sf_jobs(${input.kind}, ${input.from}, ${input.to}, ${sfJobRetryBudget(input.kind)})
      `;
      await writeAdminOnlyAudit(tx, {
        action: "sf_job.retry_bulk",
        entityId: input.kind,
        actorUserId,
        after: { kind: input.kind, from: input.from.toISOString(), to: input.to.toISOString(), retried: r.retried, refused: r.refused },
      });
      return { retried: r.retried, refused: r.refused };
    });
  } catch (err) {
    if (err instanceof SfJobRetryError) throw err;
    mapRetryError(err);
  }
}
```

- [ ] **Step 4: Run the test**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/sf-jobs-retry.test.ts tests/integration/salesforce-bulk.test.ts`
Expected: PASS (sf-jobs-retry 8 tests).

- [ ] **Step 5: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/server/salesforce/sf-jobs.ts \
  tests/integration/sf-jobs-retry.test.ts
git commit -F - <<'EOF'
Add the Salesforce job retry service

Single and bulk retry of Salesforce lane jobs through app.retry_sf_job and
app.retry_sf_jobs under the admin's row-level security, with their admin-only audit
entries in the same transaction.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A12: Booking API fields and filters, API errors, and the MCP and OpenAPI registration points

**Files:**
- Create: `src/server/api/idempotency.ts`, `src/server/api/errors.ts`, `src/server/no-shows/summary.ts`, `src/server/no-shows/sql-errors.ts`, `src/server/api/services/booking-cancel.ts` (owned by H afterwards), `src/server/mcp/tool-def.ts`, `src/server/mcp/tools-host-swap.ts` (B), `src/server/mcp/tools-time-off.ts` (G), `src/server/mcp/tools-merchant-no-show.ts` (H), `src/server/mcp/tools-rep-no-show.ts` (I), `src/server/api/openapi-helpers.ts`, `src/server/api/openapi-host-swap.ts` (B), `src/server/api/openapi-time-off.ts` (G), `src/server/api/openapi-merchant-no-show.ts` (H), `src/server/api/openapi-rep-no-show.ts` (I)
- Modify: `src/server/api/services/bookings.ts`, `src/app/api/v1/bookings/[id]/cancel/route.ts`, `src/server/mcp/tools.ts`, `src/server/api/openapi.ts`, `src/server/booking/view.ts`, `src/server/booking/create.ts`, `src/server/booking/manage.ts`
- Test: `tests/integration/launch-booking-api.test.ts`, `tests/unit/launch-api-registration.test.ts`

**Interfaces:**
- Consumes: `salesforceIdSchema()` (Task A2), tables of Task A4, `SWAP_ERROR_STATUS` (Task A9).
- Produces (overview, contracts C8, C9): `apiIdempotencyKey(callerUserId, key)`, `canonicalJson()`, `requestHash()`; `LAUNCH_API_ERRORS`, `LAUNCH_API_MESSAGES`, `type LaunchApiErrorCode`, `launchApiError(code, details?, message?)`, `isSwapErrorCode()`; `NO_SHOW_SQLSTATE`, `noShowErrorCode(err, nothingActive)`; `loadBookingNoShows(tx, ids)`, `EMPTY_NO_SHOW_INFO`, types `BookingNoShows`, `MerchantNoShowSummary`, `RepNoShowSummary`, `RepNoShowCheckSummary`, `BookingNoShowInfo`, `NO_SHOW_FILTERS`, `noShowFilterSchema`, `noShowFilterSql(db, filter)`; `BookingSummary` gains `flaggedReason`, `salesforce`, `noShows`, `repNoShowCheck`; `listBookingsSchema` gains `salesforceLeadId` and `noShow`; `cancelBooking` moves to `src/server/api/services/booking-cancel.ts`; `ToolDef`, `tool()`, `id()`, `READ`, `WRITE`, `DESTRUCTIVE` in `tool-def.ts`; tool arrays `HOST_SWAP_TOOLS`, `TIME_OFF_TOOLS`, `MERCHANT_NO_SHOW_TOOLS`, `REP_NO_SHOW_TOOLS`; OpenAPI helpers and `hostSwapPaths()`, `timeOffPaths()`, `merchantNoShowPaths()`, `repNoShowPaths()`; `insertBooking(..., { sfLeadIdRequested })`, `BookingRow.sf_lead_id_requested`, reschedules copy `sf_lead_id_requested`.

- [ ] **Step 1: Write the failing tests**

Create `tests/integration/launch-booking-api.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { futureSlot, invitee, makeEvent, makeHost } from "../helpers/booking-flow-fixtures";
import { makeBooking, makeIndividualEventType } from "../helpers/booking-fixtures";
import type { Sql } from "@/server/db/client";
import { createBooking } from "@/server/booking/create";
import { rescheduleByInvitee } from "@/server/booking/manage";
import { loadActiveUser } from "@/server/auth/session";
import { ApiError, type Caller } from "@/server/api/context";
import { getBooking, listBookings } from "@/server/api/services/bookings";
import { cancelBooking } from "@/server/api/services/booking-cancel";
import { apiIdempotencyKey, canonicalJson, requestHash } from "@/server/api/idempotency";

/**
 * The REST and MCP booking summary gains flaggedReason, salesforce, noShows and repNoShowCheck,
 * and the list gains the salesforceLeadId and noShow filters (spec 4.4 and 6.6).
 */

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
});

const LEAD15 = "00Q5e00000AbCdE";
const LEAD18 = "00Q5e00000AbCdEEAV";
const HOUR = 3_600_000;

async function callerOf(userId: string): Promise<Caller> {
  return { user: (await loadActiveUser(sql, userId))!, via: "api", tokenId: null, clientId: null };
}

async function world() {
  const admin = await makeUser(sql, { role: "admin" });
  const host = await makeUser(sql, { name: "Hannah Host" });
  const et = await makeIndividualEventType(sql, host.id);
  const b = (h: number, status: "confirmed" | "cancelled" = "confirmed") =>
    makeBooking(sql, { eventTypeId: et, hosts: [{ userId: host.id }], start: new Date(Date.now() + h * HOUR), end: new Date(Date.now() + (h + 0.5) * HOUR), status });
  return { admin: await callerOf(admin.id), adminId: admin.id, host, b };
}

describe("salesforceLeadId filter and the salesforce summary", () => {
  it("matches the confirmed or the requested Lead Id, 15 or 18 characters, any status", async () => {
    const { admin, b } = await world();
    const confirmed = await b(24);
    const requested = await b(48, "cancelled");
    await b(72);
    await sql`update app.bookings set sf_lead_id = ${LEAD18}, sf_lead_status = 'updated', sf_lead_matched_by = 'lead_id' where id = ${confirmed}`;
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18} where id = ${requested}`;

    // The checksum (last 3 characters) is compared without regard to case.
    for (const id of [LEAD15, LEAD18, `${LEAD15}eav`]) {
      const found = await listBookings(admin, { salesforceLeadId: id });
      expect(found.map((x) => x.id).sort(), id).toEqual([confirmed, requested].sort());
    }
    const [one] = await listBookings(admin, { salesforceLeadId: LEAD15, status: "confirmed" });
    expect(one.salesforce).toEqual({ leadId: LEAD18, requestedLeadId: null, leadStatus: "updated", matchedBy: "lead_id" });
    expect(one.flaggedReason).toBeNull();
  });

  it("refuses a bad checksum or prefix with 400", async () => {
    const { admin } = await world();
    for (const bad of ["00Q5e00000AbCdEAAA", "00Qbad", "0015e00000AbCdEEAV"]) {
      const err = await listBookings(admin, { salesforceLeadId: bad }).catch((e: unknown) => e);
      expect(err, bad).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(400);
    }
  });
});

describe("noShow filter and the no-show summary", () => {
  it("filters by active no-show rows and summarizes them", async () => {
    const { admin, adminId, host, b } = await world();
    const merchant = await b(-2);
    const rep = await b(-3);
    const disputed = await b(-4);
    const cleared = await b(-5);
    const none = await b(-6);
    await sql`insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note) values (${merchant}, 'merchant', ${host.id}, 'host', 'web', 'No answer')`;
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode) values (${rep}, 'rep', ${host.id}, 'system', 'system', 'record')`;
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, disputed_at, disputed_by) values (${disputed}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), ${host.id})`;
    await sql`insert into app.booking_no_shows (booking_id, kind, user_id, marked_by_role, source, mode, undone_at, undone_by, undone_by_role, undo_reason)
              values (${cleared}, 'rep', ${host.id}, 'system', 'system', 'notify', now(), ${adminId}, 'admin', 'Rep was on the call')`;
    await sql`insert into app.rep_no_show_checks (booking_id, attempt, due_at, checked_at, outcome, reason) values (${rep}, 1, now(), now(), 'rep_no_show', null), (${none}, 1, now(), now(), 'held', 'status_changed')`;

    const ids = async (noShow: "merchant" | "rep" | "rep_disputed" | "any" | "none") => (await listBookings(admin, { noShow })).map((x) => x.id).sort();
    expect(await ids("merchant")).toEqual([merchant]);
    expect(await ids("rep")).toEqual([rep, disputed].sort());
    expect(await ids("rep_disputed")).toEqual([disputed]);
    expect(await ids("any")).toEqual([merchant, rep, disputed].sort());
    expect(await ids("none")).toEqual([cleared, none].sort());

    const m = await getBooking(admin, merchant);
    expect(m.noShows.merchant).toMatchObject({ markedBy: { id: host.id, name: "Hannah Host" }, source: "web", note: "No answer" });
    expect(m.noShows.rep).toBeNull();
    const r = await getBooking(admin, rep);
    expect(r.noShows.rep).toMatchObject({ user: { id: host.id, name: "Hannah Host" }, mode: "record", disputedAt: null, cleared: null });
    expect(r.repNoShowCheck).toMatchObject({ outcome: "rep_no_show", reason: null });
    const c = await getBooking(admin, cleared);
    expect(c.noShows.rep?.cleared).toMatchObject({ by: { id: adminId }, reason: "Rep was on the call" });
    const [n] = await listBookings(admin, { noShow: "none", status: "confirmed", from: new Date(Date.now() - 6.5 * HOUR).toISOString(), to: new Date(Date.now() - 5.5 * HOUR).toISOString() });
    expect(n.repNoShowCheck).toMatchObject({ outcome: "held", reason: "status_changed" });
    expect(JSON.stringify(n)).not.toContain("sf_task_id");
  });
});

describe("cancel moved to booking-cancel.ts", () => {
  it("still cancels through the API service", async () => {
    const { admin, b } = await world();
    const id = await b(24);
    const detail = await cancelBooking(admin, id, "Merchant asked");
    expect(detail.status).toBe("cancelled");
  });
});

describe("reschedule keeps the requested Lead Id", () => {
  it("copies sf_lead_id_requested to the new booking", async () => {
    const host = await makeHost(sql);
    const ev = await makeEvent(sql, { userId: host.id });
    const r1 = await createBooking({ owner: { kind: "user", slug: host.slug }, eventSlug: ev.slug, language: "en", start: futureSlot(2, 15), durationMin: 30, ...invitee() });
    await sql`update app.bookings set sf_lead_id_requested = ${LEAD18} where id = ${r1.bookingId}`;
    const r2 = await rescheduleByInvitee(r1.token, { start: futureSlot(2, 17) });
    const [row] = await sql`select sf_lead_id_requested, sf_lead_id from app.bookings where id = ${r2.bookingId}`;
    expect(row).toEqual({ sf_lead_id_requested: LEAD18, sf_lead_id: null });
  });
});

describe("API idempotency keys", () => {
  it("scopes keys to the caller and hashes bodies canonically", () => {
    const a = apiIdempotencyKey("11111111-1111-4111-8111-111111111111", "retry-me-please");
    const b = apiIdempotencyKey("22222222-2222-4222-8222-222222222222", "retry-me-please");
    expect(a).toMatch(/^api_[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(apiIdempotencyKey("11111111-1111-4111-8111-111111111111", undefined)).toBeNull();
    expect(canonicalJson({ b: 1, a: { d: [2, { y: 1, x: 2 }], c: undefined } })).toBe('{"a":{"d":[2,{"x":2,"y":1}]},"b":1}');
    expect(requestHash({ a: 1, b: 2 })).toBe(requestHash({ b: 2, a: 1 }));
    expect(requestHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
```

Create `tests/unit/launch-api-registration.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { TOOLS } from "@/server/mcp/tools";
import { HOST_SWAP_TOOLS } from "@/server/mcp/tools-host-swap";
import { TIME_OFF_TOOLS } from "@/server/mcp/tools-time-off";
import { MERCHANT_NO_SHOW_TOOLS } from "@/server/mcp/tools-merchant-no-show";
import { REP_NO_SHOW_TOOLS } from "@/server/mcp/tools-rep-no-show";
import { openApiDocument } from "@/server/api/openapi";
import { LAUNCH_API_ERRORS, launchApiError } from "@/server/api/errors";
import { noShowErrorCode } from "@/server/no-shows/sql-errors";

/**
 * Registration points of the API (work package A): MCP tool modules and OpenAPI path modules
 * are listed by the shared files, so packages B to K add tools and paths without editing them.
 */

describe("MCP tool modules", () => {
  it("are listed by TOOLS and start empty", () => {
    for (const mod of [HOST_SWAP_TOOLS, TIME_OFF_TOOLS, MERCHANT_NO_SHOW_TOOLS, REP_NO_SHOW_TOOLS]) {
      expect(mod).toEqual([]);
      for (const t of mod) expect(TOOLS).toContain(t);
    }
    const names = TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(expect.arrayContaining(["list_bookings", "cancel_booking", "schedule_meeting", "list_audit_log"]));
  });
});

describe("OpenAPI path modules", () => {
  it("keep the existing paths and the new list filters", () => {
    const doc = openApiDocument();
    expect(Object.keys(doc.paths)).toEqual(expect.arrayContaining(["/bookings", "/bookings/{id}/cancel", "/import/calendly"]));
    const params = (doc.paths["/bookings"].get as { parameters: { name: string }[] }).parameters.map((p) => p.name);
    expect(params).toEqual(expect.arrayContaining(["salesforceLeadId", "noShow"]));
  });
});

describe("launch API errors", () => {
  it("map codes to the spec's HTTP statuses", () => {
    expect(LAUNCH_API_ERRORS).toMatchObject({
      from_required: 400,
      forbidden: 403,
      not_found: 404,
      host_unavailable: 409,
      host_double_booked: 409,
      time_off_limit: 409,
      idempotency_key_used: 409,
      not_started: 409,
      not_marked: 409,
      not_recorded: 409,
      reason_required: 409,
    });
    const err = launchApiError("host_unavailable", { checkedLive: true, conflicts: [], canForce: false });
    expect(err).toMatchObject({ status: 409, code: "host_unavailable", details: { canForce: false } });
  });

  it("map the no-show SQLSTATEs", () => {
    expect(noShowErrorCode({ code: "BTC21" }, "not_marked")).toBe("not_started");
    expect(noShowErrorCode({ code: "BTC23" }, "not_marked")).toBe("not_marked");
    expect(noShowErrorCode({ code: "BTC23" }, "not_recorded")).toBe("not_recorded");
    expect(noShowErrorCode({ code: "BTC20" }, "not_marked")).toBe("forbidden");
    expect(noShowErrorCode({ code: "42501" }, "not_recorded")).toBe("forbidden");
    expect(noShowErrorCode({ code: "BTC25" }, "not_marked")).toBe("imported");
    expect(noShowErrorCode({ code: "23505" }, "not_marked")).toBeNull();
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/launch-api-registration.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/mcp/tools-host-swap"`.

- [ ] **Step 3: Add the API helpers and the no-show summary**

Create `src/server/api/idempotency.ts`:

```ts
import "server-only";
import { sha256Hex } from "@/server/crypto/random";

/**
 * Caller-scoped idempotency keys for the REST API and MCP. The booking engine accepts only
 * [A-Za-z0-9_-]{8,100}, while callers may send any 8 to 200 character string, so the scoped key
 * is a hash: "api_" plus the hex SHA-256 of "<caller user id>:<key>". Two admins or automations
 * using the same key therefore never collide. Used for bookings (app.bookings.idempotency_key),
 * host swaps (the booking.reassign audit entry's after.requestKey) and time off
 * (app.api_idempotency_keys).
 */
export function apiIdempotencyKey(callerUserId: string, key: string): string;
export function apiIdempotencyKey(callerUserId: string, key: string | null | undefined): string | null;
export function apiIdempotencyKey(callerUserId: string, key: string | null | undefined): string | null {
  return key ? `api_${sha256Hex(`${callerUserId}:${key}`)}` : null;
}

/** Stable JSON: object keys sorted at every level, so equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Hex SHA-256 of the canonical JSON of a request body (app.api_idempotency_keys.request_hash). */
export function requestHash(body: unknown): string {
  return sha256Hex(canonicalJson(body));
}
```

Create `src/server/api/errors.ts`:

```ts
import "server-only";
import { ApiError } from "@/server/api/context";
import { SWAP_ERROR_STATUS, type SwapErrorCode } from "@/lib/host-swap";

/**
 * Error codes of the launch API endpoints and their HTTP status (spec sections 2.6, 5, 6.2, 6.5
 * and 6.8). Every package raises these through launchApiError(), so the REST answers, the MCP
 * results and the OpenAPI document agree. The body is { error: { code, message, details } }.
 */
export const LAUNCH_API_ERRORS = {
  ...SWAP_ERROR_STATUS,
  // Time off API (spec 5).
  time_off_limit: 409,
  idempotency_key_used: 409,
  // Merchant and rep no-shows (spec 6.2, 6.5).
  not_started: 409,
  not_marked: 409,
  not_recorded: 409,
  impersonating: 403,
  // Cancellation after the start (spec 6.8).
  reason_required: 409,
} as const satisfies Record<string, number>;
export type LaunchApiErrorCode = keyof typeof LAUNCH_API_ERRORS;

export const LAUNCH_API_MESSAGES: Record<LaunchApiErrorCode, string> = {
  invalid_request: "The request is invalid.",
  from_required: "This booking has more than one active host. Say which host to replace (fromUserId).",
  forbidden: "You do not have permission to do that.",
  not_found: "Not found.",
  imported: "This booking was imported from Calendly. Change it in Calendly.",
  not_live: "This booking is cancelled or was rescheduled.",
  already_started: "This meeting has started; its host can no longer be changed.",
  host_not_on_booking: "That user is not an active host of this booking.",
  host_changed: "The host changed since this request started. Check the booking and try again.",
  target_already_host: "That user is already a host of this booking.",
  target_inactive: "That user is not active.",
  target_no_calendar: "That user has no working Outlook connection.",
  host_double_booked: "That user has another BTC Scheduler meeting at this time.",
  host_unavailable: "That user is not free at this time.",
  idempotency_conflict: "This idempotency key was used with a different request.",
  time_off_limit: "This person already has 100 upcoming time off blocks.",
  idempotency_key_used: "This idempotency key was used for time off that has since been deleted.",
  not_started: "This meeting has not started yet.",
  not_marked: "No merchant no-show is marked on this booking.",
  not_recorded: "No rep no-show is recorded on this booking.",
  impersonating: "This is not available while you are signed in as someone else.",
  reason_required: "This meeting has started. Cancelling it needs a reason of at least 3 characters.",
};

export function launchApiError(code: LaunchApiErrorCode, details?: Record<string, unknown>, message?: string): ApiError {
  return new ApiError(LAUNCH_API_ERRORS[code], code, message ?? LAUNCH_API_MESSAGES[code], details);
}

export function isSwapErrorCode(code: string): code is SwapErrorCode {
  return Object.hasOwn(SWAP_ERROR_STATUS, code);
}
```

Create `src/server/no-shows/sql-errors.ts`:

```ts
import "server-only";
import type { LaunchApiErrorCode } from "@/server/api/errors";

/**
 * SQLSTATEs raised by the no-show functions of migration 20261209120300_no_shows.sql, and the
 * API error code each one maps to. BTC23 ("nothing to undo, clear or keep") maps by context.
 */
export const NO_SHOW_SQLSTATE = {
  notFound: "P0002",
  notAllowed: "BTC20",
  notStarted: "BTC21",
  notLive: "BTC22",
  nothingActive: "BTC23",
  impersonating: "BTC24",
  imported: "BTC25",
  adminOnly: "42501",
  invalid: "22023",
} as const;

/**
 * The API error code for a database error from a no-show function, or null when it is not one
 * of the codes above. `nothingActive` names the BTC23 meaning for the caller.
 */
export function noShowErrorCode(err: unknown, nothingActive: "not_marked" | "not_recorded"): LaunchApiErrorCode | null {
  switch ((err as { code?: string } | null)?.code) {
    case NO_SHOW_SQLSTATE.notFound:
      return "not_found";
    case NO_SHOW_SQLSTATE.notAllowed:
    case NO_SHOW_SQLSTATE.adminOnly:
      return "forbidden";
    case NO_SHOW_SQLSTATE.notStarted:
      return "not_started";
    case NO_SHOW_SQLSTATE.notLive:
      return "not_live";
    case NO_SHOW_SQLSTATE.nothingActive:
      return nothingActive;
    case NO_SHOW_SQLSTATE.impersonating:
      return "impersonating";
    case NO_SHOW_SQLSTATE.imported:
      return "imported";
    case NO_SHOW_SQLSTATE.invalid:
      return "invalid_request";
    default:
      return null;
  }
}
```

Create `src/server/no-shows/summary.ts`:

```ts
import "server-only";
import { z } from "zod";
import type { Db, Tx } from "@/server/db/client";

/**
 * No-show data of bookings as the REST API, MCP and the booking pages show it (spec 6.6). Read
 * in the caller's row-level security transaction, so record-mode rep rows and check rows appear
 * only for managers and admins. Never includes sf_task_id.
 */

export type MerchantNoShowSummary = {
  id: string;
  markedAt: string;
  markedBy: { id: string; name: string } | null;
  source: string;
  note: string | null;
};

export type RepNoShowSummary = {
  id: string;
  recordedAt: string;
  user: { id: string; name: string };
  mode: "record" | "notify";
  disputedAt: string | null;
  disputeClosedAt: string | null;
  cleared: { at: string; by: { id: string; name: string } | null; reason: string | null } | null;
};

export type BookingNoShows = { merchant: MerchantNoShowSummary | null; rep: RepNoShowSummary | null };

export type RepNoShowCheckSummary = { outcome: string; reason: string | null; checkedAt: string | null };

export type BookingNoShowInfo = { noShows: BookingNoShows; repNoShowCheck: RepNoShowCheckSummary | null };

export const EMPTY_NO_SHOW_INFO: BookingNoShowInfo = { noShows: { merchant: null, rep: null }, repNoShowCheck: null };

type Row = {
  id: string;
  booking_id: string;
  kind: "merchant" | "rep";
  created_at: Date;
  marked_by: string | null;
  marked_by_name: string | null;
  source: string;
  note: string | null;
  user_id: string | null;
  user_name: string | null;
  mode: "record" | "notify" | null;
  disputed_at: Date | null;
  dispute_closed_at: Date | null;
  undone_at: Date | null;
  undone_by: string | null;
  undone_by_name: string | null;
  undo_reason: string | null;
};

/**
 * The active merchant mark and the rep record (active or cleared) of each booking, and its
 * latest rep no-show check. Bookings without any get EMPTY_NO_SHOW_INFO.
 */
export async function loadBookingNoShows(tx: Tx, bookingIds: string[]): Promise<Map<string, BookingNoShowInfo>> {
  const out = new Map<string, BookingNoShowInfo>();
  if (!bookingIds.length) return out;
  const rows = await tx<Row[]>`
    select n.id, n.booking_id, n.kind, n.created_at, n.marked_by, mb.name as marked_by_name, n.source, n.note,
           n.user_id, ru.name as user_name, n.mode, n.disputed_at, n.dispute_closed_at,
           n.undone_at, n.undone_by, ub.name as undone_by_name, n.undo_reason
    from app.booking_no_shows n
    left join app.users mb on mb.id = n.marked_by
    left join app.users ru on ru.id = n.user_id
    left join app.users ub on ub.id = n.undone_by
    where n.booking_id = any(${bookingIds}::uuid[])
      and (n.kind = 'rep' or n.undone_at is null)
  `;
  const checks = await tx<{ booking_id: string; outcome: string; reason: string | null; checked_at: Date | null }[]>`
    select distinct on (c.booking_id) c.booking_id, c.outcome, c.reason, c.checked_at
    from app.rep_no_show_checks c
    where c.booking_id = any(${bookingIds}::uuid[])
    order by c.booking_id, c.attempt desc
  `;
  const info = (id: string): BookingNoShowInfo => {
    let v = out.get(id);
    if (!v) {
      v = { noShows: { merchant: null, rep: null }, repNoShowCheck: null };
      out.set(id, v);
    }
    return v;
  };
  for (const r of rows) {
    if (r.kind === "merchant") {
      info(r.booking_id).noShows.merchant = {
        id: r.id,
        markedAt: r.created_at.toISOString(),
        markedBy: r.marked_by ? { id: r.marked_by, name: r.marked_by_name ?? "Unknown user" } : null,
        source: r.source,
        note: r.note,
      };
    } else {
      info(r.booking_id).noShows.rep = {
        id: r.id,
        recordedAt: r.created_at.toISOString(),
        user: { id: r.user_id!, name: r.user_name ?? "Unknown user" },
        mode: r.mode!,
        disputedAt: r.disputed_at?.toISOString() ?? null,
        disputeClosedAt: r.dispute_closed_at?.toISOString() ?? null,
        cleared: r.undone_at
          ? { at: r.undone_at.toISOString(), by: r.undone_by ? { id: r.undone_by, name: r.undone_by_name ?? "Unknown user" } : null, reason: r.undo_reason }
          : null,
      };
    }
  }
  for (const c of checks) {
    info(c.booking_id).repNoShowCheck = { outcome: c.outcome, reason: c.reason, checkedAt: c.checked_at?.toISOString() ?? null };
  }
  return out;
}

/** Values of the noShow filter (REST, MCP and the bookings list). */
export const NO_SHOW_FILTERS = ["merchant", "rep", "rep_disputed", "any", "none"] as const;
export type NoShowFilter = (typeof NO_SHOW_FILTERS)[number];
export const noShowFilterSchema = z.enum(NO_SHOW_FILTERS);

/**
 * The SQL condition of a noShow filter on a query whose bookings alias is `b`, starting with
 * "and". Only active rows count; under row-level security, record-mode rep rows match only for
 * managers and admins.
 */
export function noShowFilterSql(db: Db, filter: NoShowFilter | undefined) {
  const active = (kind: "merchant" | "rep" | null, disputed = false) => db`
    exists (
      select 1 from app.booking_no_shows ns
      where ns.booking_id = b.id and ns.undone_at is null
        ${kind ? db`and ns.kind = ${kind}` : db``}
        ${disputed ? db`and ns.disputed_at is not null and ns.dispute_closed_at is null` : db``}
    )
  `;
  switch (filter) {
    case "merchant":
      return db`and ${active("merchant")}`;
    case "rep":
      return db`and ${active("rep")}`;
    case "rep_disputed":
      return db`and ${active("rep", true)}`;
    case "any":
      return db`and ${active(null)}`;
    case "none":
      return db`and not ${active(null)}`;
    default:
      return db``;
  }
}
```

- [ ] **Step 4: Extend the booking API and move cancel**

Modify `src/server/api/services/bookings.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/api/services/bookings.ts
+++ b/src/server/api/services/bookings.ts
@@ -3,15 +3,16 @@ import { z } from "zod";
 import { service } from "@/server/db/client";
 import { loadBookingHistory, type BookingHistoryEntry } from "@/server/audit-log";
 import { decryptSecret } from "@/server/crypto/aes";
-import { sha256Hex } from "@/server/crypto/random";
 import { createBooking } from "@/server/booking/create";
 import { rescheduleByInvitee } from "@/server/booking/manage";
-import { cancelBookingAsHost } from "@/server/booking/host-actions";
 import { bookingOptions } from "@/server/booking/providers";
 import { loadEventTypeById } from "@/server/booking/load";
 import { BookingError, BookingNotFoundError, BookingValidationError, SlotTakenError } from "@/server/booking/types";
 import { ApiError, asCaller, inCallerContext, invalid, notFound, type Caller } from "@/server/api/context";
+import { apiIdempotencyKey } from "@/server/api/idempotency";
+import { EMPTY_NO_SHOW_INFO, loadBookingNoShows, noShowFilterSchema, noShowFilterSql, type BookingNoShowInfo } from "@/server/no-shows/summary";
 import { can } from "@/lib/permissions";
+import { salesforceIdSchema } from "@/lib/salesforce-id";
 
 const iso = z.iso.datetime({ offset: true });
 const uuid = z.string().uuid();
@@ -25,6 +26,13 @@ export const listBookingsSchema = z.object({
   eventTypeId: uuid.optional(),
   /** Only bookings where the caller is a host, even for managers and admins. */
   mine: z.boolean().optional(),
+  /**
+   * Bookings whose confirmed or requested Salesforce Lead is this one (15 or 18 characters).
+   * Any status unless `status` is given.
+   */
+  salesforceLeadId: salesforceIdSchema("00Q").optional(),
+  /** Bookings with an active merchant or rep no-show (rep rows in record mode: managers and admins only). */
+  noShow: noShowFilterSchema.optional(),
   limit: z.number().int().min(1).max(200).default(50),
   offset: z.number().int().min(0).max(10000).default(0),
 });
@@ -42,7 +50,10 @@ export type BookingSummary = {
   createdVia: string;
   importedFrom: string | null;
   createdAt: string;
-};
+  flaggedReason: string | null;
+  /** Admin-only (the API is admin-only). Never on public pages, manage pages, invitee emails or webhooks. */
+  salesforce: { leadId: string | null; requestedLeadId: string | null; leadStatus: string | null; matchedBy: string | null };
+} & BookingNoShowInfo;
 
 type Row = {
   id: string;
@@ -63,10 +74,15 @@ type Row = {
   created_via: string;
   import_source: string | null;
   created_at: Date;
+  flagged_reason: string | null;
+  sf_lead_id: string | null;
+  sf_lead_id_requested: string | null;
+  sf_lead_status: string | null;
+  sf_lead_matched_by: string | null;
   hosts: BookingSummary["hosts"];
 };
 
-function toSummary(r: Row): BookingSummary {
+function toSummary(r: Row, info: BookingNoShowInfo = EMPTY_NO_SHOW_INFO): BookingSummary {
   return {
     id: r.id,
     status: r.status,
@@ -80,9 +96,19 @@ function toSummary(r: Row): BookingSummary {
     createdVia: r.created_via,
     importedFrom: r.import_source,
     createdAt: r.created_at.toISOString(),
+    flaggedReason: r.flagged_reason,
+    salesforce: { leadId: r.sf_lead_id, requestedLeadId: r.sf_lead_id_requested, leadStatus: r.sf_lead_status, matchedBy: r.sf_lead_matched_by },
+    noShows: info.noShows,
+    repNoShowCheck: info.repNoShowCheck,
   };
 }
 
+/** Booking columns every summary query selects (alias b for app.bookings, et, t). */
+const SUMMARY_COLUMNS = `b.id, b.status::text as status, b.start_at, b.end_at, b.language, b.event_type_id, et.name as event_type_name,
+  t.name as team_name, b.invitee_name, b.invitee_email::text as invitee_email, b.invitee_phone, b.invitee_timezone,
+  b.location_type::text as location_type, b.location_detail, b.online_meeting_url, b.created_via, b.import_source, b.created_at,
+  b.flagged_reason, b.sf_lead_id, b.sf_lead_id_requested, b.sf_lead_status, b.sf_lead_matched_by`;
+
 /** Bookings the caller may see (agents: their own; managers and admins: all), soonest first. */
 export async function listBookings(caller: Caller, raw: z.input<typeof listBookingsSchema>): Promise<BookingSummary[]> {
   const parsed = listBookingsSchema.safeParse(raw);
@@ -91,9 +117,7 @@ export async function listBookings(caller: Caller, raw: z.input<typeof listBooki
   const mineOnly = q.mine || !can(caller.user.role, "bookings.read_all");
   return asCaller(caller, async (tx) => {
     const rows = await tx<Row[]>`
-      select b.id, b.status::text as status, b.start_at, b.end_at, b.language, b.event_type_id, et.name as event_type_name,
-             t.name as team_name, b.invitee_name, b.invitee_email::text as invitee_email, b.invitee_phone, b.invitee_timezone,
-             b.location_type::text as location_type, b.location_detail, b.online_meeting_url, b.created_via, b.import_source, b.created_at,
+      select ${tx.unsafe(SUMMARY_COLUMNS)},
              coalesce((
                select json_agg(json_build_object('userId', u.id, 'name', u.name, 'email', u.email, 'role', bh.role, 'active', bh.active) order by bh.role, u.name)
                from app.booking_hosts bh join app.users u on u.id = bh.user_id
@@ -107,11 +131,14 @@ export async function listBookings(caller: Caller, raw: z.input<typeof listBooki
         ${q.to ? tx`and b.start_at < ${q.to}` : tx``}
         ${q.status ? tx`and b.status = ${q.status}` : tx``}
         ${q.eventTypeId ? tx`and b.event_type_id = ${q.eventTypeId}` : tx``}
+        ${q.salesforceLeadId ? tx`and (b.sf_lead_id = ${q.salesforceLeadId} or b.sf_lead_id_requested = ${q.salesforceLeadId})` : tx``}
+        ${noShowFilterSql(tx, q.noShow)}
         ${mineOnly ? tx`and exists (select 1 from app.booking_hosts mh where mh.booking_id = b.id and mh.user_id = ${caller.user.id} and mh.reassigned_at is null)` : tx``}
       order by b.start_at, b.id
       limit ${q.limit} offset ${q.offset}
     `;
-    return rows.map(toSummary);
+    const info = await loadBookingNoShows(tx, rows.map((r) => r.id));
+    return rows.map((r) => toSummary(r, info.get(r.id)));
   });
 }
 
@@ -128,9 +155,7 @@ export async function getBooking(caller: Caller, id: string): Promise<BookingDet
   if (!uuid.safeParse(id).success) throw notFound("Booking");
   const detail = await asCaller(caller, async (tx) => {
     const [row] = await tx<(Row & { cancel_reason: string | null; cancelled_by: string | null; rescheduled_from_id: string | null })[]>`
-      select b.id, b.status::text as status, b.start_at, b.end_at, b.language, b.event_type_id, et.name as event_type_name,
-             t.name as team_name, b.invitee_name, b.invitee_email::text as invitee_email, b.invitee_phone, b.invitee_timezone,
-             b.location_type::text as location_type, b.location_detail, b.online_meeting_url, b.created_via, b.import_source, b.created_at,
+      select ${tx.unsafe(SUMMARY_COLUMNS)},
              b.cancel_reason, b.cancelled_by, b.rescheduled_from_id,
              coalesce((
                select json_agg(json_build_object('userId', u.id, 'name', u.name, 'email', u.email, 'role', bh.role, 'active', bh.active) order by bh.role, u.name)
@@ -150,12 +175,13 @@ export async function getBooking(caller: Caller, id: string): Promise<BookingDet
       order by q.position nulls last, a.question_key
     `;
     const history = await loadBookingHistory(tx, id);
-    return { row, answers, history };
+    const info = (await loadBookingNoShows(tx, [id])).get(id);
+    return { row, answers, history, info };
   });
   if (!detail) throw notFound("Booking");
-  const { row, answers, history } = detail;
+  const { row, answers, history, info } = detail;
   return {
-    ...toSummary(row),
+    ...toSummary(row, info),
     answers: answers.map((a) => ({ key: a.key, label: a.label ? (a.label[row.language] ?? a.label.en ?? Object.values(a.label)[0] ?? null) : null, value: a.value })),
     cancelReason: row.cancel_reason,
     cancelledBy: row.cancelled_by,
@@ -186,15 +212,6 @@ export const scheduleSchema = z.object({
   idempotencyKey: z.string().min(8).max(100).optional(),
 });
 
-/**
- * Scopes a caller's idempotency key to that caller. The booking engine accepts only
- * [A-Za-z0-9_-]{8,100}, while API callers may send any 8-100 character string, so the
- * scoped key is a hash: "api_" plus the hex SHA-256 of "<user id>:<key>".
- */
-function apiIdempotencyKey(caller: Caller, key: string | undefined): string | null {
-  return key ? `api_${sha256Hex(`${caller.user.id}:${key}`)}` : null;
-}
-
 function mapBookingError(err: unknown): never {
   if (err instanceof BookingValidationError) throw new ApiError(400, "invalid_request", "The booking request is invalid.", { fields: err.fieldErrors });
   if (err instanceof SlotTakenError) throw new ApiError(409, "slot_unavailable", "That time is no longer available.");
@@ -230,7 +247,7 @@ export async function scheduleBooking(caller: Caller, raw: unknown): Promise<Boo
           smsConsent: v.invitee.smsConsent === true,
           timezone: v.invitee.timezone,
           answers: v.answers,
-          idempotencyKey: apiIdempotencyKey(caller, v.idempotencyKey),
+          idempotencyKey: apiIdempotencyKey(caller.user.id, v.idempotencyKey),
         },
         // The engine writes the booking.create audit entry in its own transaction.
         { ...bookingOptions(), createdVia: caller.via === "mcp" ? "mcp" : "api", actorUserId: caller.user.id },
@@ -252,10 +269,9 @@ async function getBookingAsService(caller: Caller, id: string): Promise<BookingD
     return await getBooking(caller, id);
   } catch (err) {
     if (!(err instanceof ApiError) || err.status !== 404) throw err;
-    const [row] = await service()<Row[]>`
-      select b.id, b.status::text as status, b.start_at, b.end_at, b.language, b.event_type_id, et.name as event_type_name,
-             t.name as team_name, b.invitee_name, b.invitee_email::text as invitee_email, b.invitee_phone, b.invitee_timezone,
-             b.location_type::text as location_type, b.location_detail, b.online_meeting_url, b.created_via, b.import_source, b.created_at,
+    const sql = service();
+    const [row] = await sql<Row[]>`
+      select ${sql.unsafe(SUMMARY_COLUMNS)},
              '[]'::json as hosts
       from app.bookings b join app.event_types et on et.id = b.event_type_id left join app.teams t on t.id = et.team_id
       where b.id = ${id}
@@ -265,18 +281,6 @@ async function getBookingAsService(caller: Caller, id: string): Promise<BookingD
   }
 }
 
-export async function cancelBooking(caller: Caller, id: string, reason: string | null): Promise<BookingDetail> {
-  if (!uuid.safeParse(id).success) throw notFound("Booking");
-  const r = (reason ?? "").trim().slice(0, 500) || null;
-  const res = await inCallerContext(caller, () => cancelBookingAsHost(caller.user.id, id, r));
-  if (!res.ok) {
-    if (res.reason === "not_found") throw notFound("Booking");
-    if (res.reason === "imported") throw new ApiError(409, "imported", "This booking was imported from Calendly. Cancel or reschedule it in Calendly.");
-    throw new ApiError(409, "not_cancellable", "This booking can no longer be cancelled.");
-  }
-  return getBooking(caller, id);
-}
-
 /**
  * Moves a booking to a new time through the same flow as the invitee's reschedule link, so
  * the invitee and hosts are notified and Outlook is updated. Only people who may change the
```

Create `src/server/api/services/booking-cancel.ts` (owned by package H afterwards):

```ts
import "server-only";
import { z } from "zod";
import { cancelBookingAsHost } from "@/server/booking/host-actions";
import { ApiError, inCallerContext, notFound, type Caller } from "@/server/api/context";
import { getBooking, type BookingDetail } from "@/server/api/services/bookings";

/**
 * Cancel a booking through the REST API and MCP (POST /api/v1/bookings/{id}/cancel,
 * cancel_booking). Work package H adds the cancellation-after-start rule (spec 6.8) here.
 */
export async function cancelBooking(caller: Caller, id: string, reason: string | null): Promise<BookingDetail> {
  if (!z.uuid().safeParse(id).success) throw notFound("Booking");
  const r = (reason ?? "").trim().slice(0, 500) || null;
  const res = await inCallerContext(caller, () => cancelBookingAsHost(caller.user.id, id, r));
  if (!res.ok) {
    if (res.reason === "not_found") throw notFound("Booking");
    if (res.reason === "imported") throw new ApiError(409, "imported", "This booking was imported from Calendly. Cancel or reschedule it in Calendly.");
    throw new ApiError(409, "not_cancellable", "This booking can no longer be cancelled.");
  }
  return getBooking(caller, id);
}
```

Modify `src/app/api/v1/bookings/[id]/cancel/route.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/app/api/v1/bookings/[id]/cancel/route.ts
+++ b/src/app/api/v1/bookings/[id]/cancel/route.ts
@@ -1,5 +1,5 @@
 import { apiRoute, readJsonBody } from "@/server/api/http";
-import { cancelBooking } from "@/server/api/services/bookings";
+import { cancelBooking } from "@/server/api/services/booking-cancel";
 
 export const dynamic = "force-dynamic";
 
```

- [ ] **Step 5: Write and copy `sf_lead_id_requested` in the booking engine**

Modify `src/server/booking/view.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/booking/view.ts
+++ b/src/server/booking/view.ts
@@ -23,6 +23,8 @@ export type BookingRow = {
   rescheduled_from_id: string | null;
   sf_lead_id: string | null;
   sf_lead_status: string | null;
+  /** The Lead Id an admin's API booking supplied (never copied into sf_lead_id at insert). */
+  sf_lead_id_requested: string | null;
   created_at: Date;
   /** When the invitee agreed to reminder texts (null: no merchant texts). */
   sms_consent_at: Date | null;
@@ -32,7 +34,7 @@ export async function bookingById(db: Db, id: string, opts: { forUpdate?: boolea
   const [row] = await db<BookingRow[]>`
     select id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email,
            invitee_phone, invitee_timezone, location_type, location_detail, online_meeting_url,
-           cancel_reason, rescheduled_from_id, sf_lead_id, sf_lead_status, created_at, sms_consent_at
+           cancel_reason, rescheduled_from_id, sf_lead_id, sf_lead_status, sf_lead_id_requested, created_at, sms_consent_at
     from app.bookings where id = ${id}
     ${opts.forUpdate ? db`for update` : db``}
   `;
```

Modify `src/server/booking/create.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/booking/create.ts
+++ b/src/server/booking/create.ts
@@ -234,6 +234,8 @@ export async function insertBooking(
     rescheduledFromId?: string | null;
     sfLeadId?: string | null;
     sfLeadStatus?: string | null;
+    /** The Lead Id an admin's API booking supplied (18 characters); copied on reschedule. */
+    sfLeadIdRequested?: string | null;
     createdVia?: "public" | "api" | "mcp" | "reschedule";
   },
 ): Promise<void> {
@@ -243,13 +245,13 @@ export async function insertBooking(
       id, event_type_id, language, status, start_at, end_at, invitee_name, invitee_email,
       invitee_phone, invitee_timezone, location_type, location_detail, manage_token_hash,
       manage_token_enc, idempotency_key, rescheduled_from_id, sf_lead_id, sf_lead_status, created_via,
-      sms_consent_at
+      sms_consent_at, sf_lead_id_requested
     ) values (
       ${b.id}, ${et.id}, ${et.language}, 'confirmed', ${new Date(b.startMs)}, ${new Date(b.endMs)},
       ${b.name}, ${b.email}, ${b.phone}, ${b.timezone}, ${et.location_type}, ${et.location_detail},
       ${b.tokenHash}, ${b.tokenEnc}, ${b.idempotencyKey}, ${b.rescheduledFromId ?? null},
       ${b.sfLeadId ?? null}, ${b.sfLeadStatus ?? null}, ${b.createdVia ?? (b.rescheduledFromId ? "reschedule" : "public")},
-      ${b.smsConsentAt ?? null}
+      ${b.smsConsentAt ?? null}, ${b.sfLeadIdRequested ?? null}
     )
   `;
 }
```

Modify `src/server/booking/manage.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/booking/manage.ts
+++ b/src/server/booking/manage.ts
@@ -229,6 +229,7 @@ export async function rescheduleByInvitee(
               rescheduledFromId: old.id,
               sfLeadId: old.sf_lead_id,
               sfLeadStatus: old.sf_lead_status,
+              sfLeadIdRequested: old.sf_lead_id_requested,
             });
             await insertBookingHosts(sp, bookingId, hosts, range);
             await sp`
```

- [ ] **Step 6: Add the MCP and OpenAPI registration points**

Create `src/server/mcp/tool-def.ts`:

```ts
import "server-only";
import { z } from "zod";
import type { Capability } from "@/lib/permissions";
import type { Caller } from "@/server/api/context";

/**
 * The MCP tool definition and its helpers, shared by src/server/mcp/tools.ts and the feature
 * tool modules it lists (tools-host-swap.ts, tools-time-off.ts, tools-merchant-no-show.ts,
 * tools-rep-no-show.ts).
 */

export type ToolDef = {
  name: string;
  title: string;
  description: string;
  input: z.ZodType;
  capability?: Capability;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  run: (caller: Caller, args: never) => Promise<unknown>;
};

export const id = (what: string) => z.string().uuid().describe(`${what} id (UUID)`);

export function tool<S extends z.ZodType>(def: Omit<ToolDef, "input" | "run"> & { input: S; run: (caller: Caller, args: z.output<S>) => Promise<unknown> }): ToolDef {
  return def as unknown as ToolDef;
}

export const READ = { readOnlyHint: true, openWorldHint: false };
export const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
export const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
```

Create `src/server/mcp/tools-host-swap.ts` (owned by B):

```ts
import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package B (host swap): reassign_booking_host (DESTRUCTIVE, openWorldHint,
 * no force or reason in its schema) and check_host_availability (READ). Listed by
 * src/server/mcp/tools.ts; define each with tool() from src/server/mcp/tool-def.ts.
 */
export const HOST_SWAP_TOOLS: ToolDef[] = [];
```

Create `src/server/mcp/tools-time-off.ts` (owned by G):

```ts
import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package G (time off API): list_time_off (READ), add_time_off (WRITE) and
 * remove_time_off (DESTRUCTIVE). Listed by src/server/mcp/tools.ts; define each with tool()
 * from src/server/mcp/tool-def.ts.
 */
export const TIME_OFF_TOOLS: ToolDef[] = [];
```

Create `src/server/mcp/tools-merchant-no-show.ts` (owned by H):

```ts
import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package H (merchant no-shows): mark_merchant_no_show and
 * undo_merchant_no_show (WRITE). Listed by src/server/mcp/tools.ts; define each with tool()
 * from src/server/mcp/tool-def.ts.
 */
export const MERCHANT_NO_SHOW_TOOLS: ToolDef[] = [];
```

Create `src/server/mcp/tools-rep-no-show.ts` (owned by I):

```ts
import "server-only";
import type { ToolDef } from "@/server/mcp/tool-def";

/**
 * MCP tools of work package I (rep no-shows): clear_rep_no_show (DESTRUCTIVE). Listed by
 * src/server/mcp/tools.ts; define each with tool() from src/server/mcp/tool-def.ts.
 */
export const REP_NO_SHOW_TOOLS: ToolDef[] = [];
```

Modify `src/server/mcp/tools.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/mcp/tools.ts
+++ b/src/server/mcp/tools.ts
@@ -1,8 +1,14 @@
 import "server-only";
 import { z } from "zod";
-import { can, type Capability } from "@/lib/permissions";
+import { can } from "@/lib/permissions";
 import type { Caller } from "@/server/api/context";
-import { cancelBooking, getBooking, listBookings, listBookingsSchema, rescheduleBooking, scheduleBooking, scheduleSchema } from "@/server/api/services/bookings";
+import { DESTRUCTIVE, id, READ, tool, WRITE, type ToolDef } from "@/server/mcp/tool-def";
+import { HOST_SWAP_TOOLS } from "@/server/mcp/tools-host-swap";
+import { TIME_OFF_TOOLS } from "@/server/mcp/tools-time-off";
+import { MERCHANT_NO_SHOW_TOOLS } from "@/server/mcp/tools-merchant-no-show";
+import { REP_NO_SHOW_TOOLS } from "@/server/mcp/tools-rep-no-show";
+import { getBooking, listBookings, listBookingsSchema, rescheduleBooking, scheduleBooking, scheduleSchema } from "@/server/api/services/bookings";
+import { cancelBooking } from "@/server/api/services/booking-cancel";
 import {
   availableSlots,
   changeQuestions,
@@ -38,17 +44,8 @@ import {
  * capability the caller's role lacks are not listed and are refused if called.
  */
 
-export type ToolDef = {
-  name: string;
-  title: string;
-  description: string;
-  input: z.ZodType;
-  capability?: Capability;
-  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
-  run: (caller: Caller, args: never) => Promise<unknown>;
-};
+export type { ToolDef };
 
-const id = (what: string) => z.string().uuid().describe(`${what} id (UUID)`);
 const questionSchema = z.object({
   key: z.string().describe("Lowercase key, letters, numbers and underscores, starting with a letter"),
   type: z.enum(["text", "textarea", "phone", "email", "dropdown", "checkbox"]),
@@ -57,14 +54,6 @@ const questionSchema = z.object({
   options: z.array(z.object({ value: z.string(), label: z.object({ en: z.string().optional(), es: z.string().optional() }) })).optional().describe("Dropdown options"),
 });
 
-function tool<S extends z.ZodType>(def: Omit<ToolDef, "input" | "run"> & { input: S; run: (caller: Caller, args: z.output<S>) => Promise<unknown> }): ToolDef {
-  return def as unknown as ToolDef;
-}
-
-const READ = { readOnlyHint: true, openWorldHint: false };
-const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
-const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
-
 export const TOOLS: ToolDef[] = [
   tool({
     name: "whoami",
@@ -277,6 +266,11 @@ export const TOOLS: ToolDef[] = [
     annotations: READ,
     run: (caller, args) => listAudit(caller, args),
   }),
+  // Launch APIs: one module per work package, so packages never edit this list.
+  ...HOST_SWAP_TOOLS,
+  ...TIME_OFF_TOOLS,
+  ...MERCHANT_NO_SHOW_TOOLS,
+  ...REP_NO_SHOW_TOOLS,
 ];
 
 export function toolsFor(caller: Caller): ToolDef[] {
```

Create `src/server/api/openapi-helpers.ts`:

```ts
import "server-only";
import { z } from "zod";

/**
 * Building blocks of the OpenAPI document (src/server/api/openapi.ts), shared with the feature
 * path modules it lists (openapi-host-swap.ts, openapi-time-off.ts,
 * openapi-merchant-no-show.ts, openapi-rep-no-show.ts). Schemas come from the same zod
 * schemas the endpoints validate with.
 */

export function schema(s: z.ZodType): Record<string, unknown> {
  const out = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
}

export function queryParams(s: z.ZodObject): Record<string, unknown>[] {
  return Object.entries(s.shape).map(([name, field]) => ({ name, in: "query", required: false, schema: schema(field as z.ZodType) }));
}

export const idParam = (name: string, what: string) => ({ name, in: "path", required: true, description: `${what} id`, schema: { type: "string", format: "uuid" } });
export const json = (s: z.ZodType) => ({ required: true, content: { "application/json": { schema: schema(s) } } });
export const ok = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object", properties: { data: {} } } } },
});
export const errors = {
  "400": { $ref: "#/components/responses/Error" },
  "401": { $ref: "#/components/responses/Error" },
  "403": { $ref: "#/components/responses/Error" },
  "404": { $ref: "#/components/responses/Error" },
  "409": { $ref: "#/components/responses/Error" },
  "429": { $ref: "#/components/responses/Error" },
};

/** OpenAPI paths keyed by path, relative to /api/v1. */
export type OpenApiPaths = Record<string, Record<string, unknown>>;
```

Create `src/server/api/openapi-host-swap.ts` (owned by B):

```ts
import "server-only";
import type { OpenApiPaths } from "@/server/api/openapi-helpers";

/**
 * OpenAPI paths of work package B: POST /bookings/{id}/reassign and
 * GET /bookings/{id}/host-availability. Listed by src/server/api/openapi.ts.
 */
export function hostSwapPaths(): OpenApiPaths {
  return {};
}
```

Create `src/server/api/openapi-time-off.ts` (owned by G):

```ts
import "server-only";
import type { OpenApiPaths } from "@/server/api/openapi-helpers";

/**
 * OpenAPI paths of work package G: GET and POST /time-off, DELETE /time-off/{id}. Listed by
 * src/server/api/openapi.ts.
 */
export function timeOffPaths(): OpenApiPaths {
  return {};
}
```

Create `src/server/api/openapi-merchant-no-show.ts` (owned by H):

```ts
import "server-only";
import type { OpenApiPaths } from "@/server/api/openapi-helpers";

/**
 * OpenAPI paths of work package H: POST and DELETE /bookings/{id}/merchant-no-show. Listed by
 * src/server/api/openapi.ts.
 */
export function merchantNoShowPaths(): OpenApiPaths {
  return {};
}
```

Create `src/server/api/openapi-rep-no-show.ts` (owned by I):

```ts
import "server-only";
import type { OpenApiPaths } from "@/server/api/openapi-helpers";

/**
 * OpenAPI paths of work package I: POST /bookings/{id}/rep-no-show/clear. Listed by
 * src/server/api/openapi.ts.
 */
export function repNoShowPaths(): OpenApiPaths {
  return {};
}
```

Modify `src/server/api/openapi.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/api/openapi.ts
+++ b/src/server/api/openapi.ts
@@ -4,34 +4,14 @@ import { env } from "@/server/env";
 import { listBookingsSchema, scheduleSchema } from "@/server/api/services/bookings";
 import { createEventTypeSchema, listEventTypesSchema, slotsQuerySchema, updateEventTypeSchema } from "@/server/api/services/eventTypes";
 import { createUserSchema, listAuditSchema, listUsersSchema, updateUserSchema } from "@/server/api/services/directory";
+import { errors, idParam, json, ok, queryParams, schema } from "@/server/api/openapi-helpers";
+import { hostSwapPaths } from "@/server/api/openapi-host-swap";
+import { timeOffPaths } from "@/server/api/openapi-time-off";
+import { merchantNoShowPaths } from "@/server/api/openapi-merchant-no-show";
+import { repNoShowPaths } from "@/server/api/openapi-rep-no-show";
 
 /** OpenAPI 3.1 description of /api/v1, generated from the same zod schemas the endpoints validate with. */
 
-function schema(s: z.ZodType): Record<string, unknown> {
-  const out = z.toJSONSchema(s, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
-  delete out.$schema;
-  return out;
-}
-
-function queryParams(s: z.ZodObject): Record<string, unknown>[] {
-  return Object.entries(s.shape).map(([name, field]) => ({ name, in: "query", required: false, schema: schema(field as z.ZodType) }));
-}
-
-const idParam = (name: string, what: string) => ({ name, in: "path", required: true, description: `${what} id`, schema: { type: "string", format: "uuid" } });
-const json = (s: z.ZodType) => ({ required: true, content: { "application/json": { schema: schema(s) } } });
-const ok = (description: string) => ({
-  description,
-  content: { "application/json": { schema: { type: "object", properties: { data: {} } } } },
-});
-const errors = {
-  "400": { $ref: "#/components/responses/Error" },
-  "401": { $ref: "#/components/responses/Error" },
-  "403": { $ref: "#/components/responses/Error" },
-  "404": { $ref: "#/components/responses/Error" },
-  "409": { $ref: "#/components/responses/Error" },
-  "429": { $ref: "#/components/responses/Error" },
-};
-
 export function openApiDocument() {
   const question = schema(
     z.object({
@@ -152,6 +132,11 @@ export function openApiDocument() {
           responses: { "200": ok("Import report"), "413": { $ref: "#/components/responses/Error" }, ...errors },
         },
       },
+      // Launch APIs: one module per work package, so packages never edit this file.
+      ...hostSwapPaths(),
+      ...timeOffPaths(),
+      ...merchantNoShowPaths(),
+      ...repNoShowPaths(),
     },
   };
 }
```

- [ ] **Step 7: Run the tests**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/launch-api-registration.test.ts
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/launch-booking-api.test.ts tests/integration/api-mcp.test.ts tests/integration/audit-history.test.ts tests/integration/booking-manage-flows.test.ts tests/integration/mcp-batch.test.ts
```

Expected: PASS (launch-api-registration 4 tests, launch-booking-api 6, api-mcp 17, and the other files unchanged).

- [ ] **Step 8: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add src/server/api/idempotency.ts \
  src/server/api/errors.ts \
  src/server/no-shows/sql-errors.ts \
  src/server/no-shows/summary.ts \
  src/server/api/services/bookings.ts \
  src/server/api/services/booking-cancel.ts \
  "src/app/api/v1/bookings/[id]/cancel/route.ts" \
  src/server/booking/view.ts \
  src/server/booking/create.ts \
  src/server/booking/manage.ts \
  src/server/mcp/tool-def.ts \
  src/server/mcp/tools-host-swap.ts \
  src/server/mcp/tools-time-off.ts \
  src/server/mcp/tools-merchant-no-show.ts \
  src/server/mcp/tools-rep-no-show.ts \
  src/server/mcp/tools.ts \
  src/server/api/openapi-helpers.ts \
  src/server/api/openapi-host-swap.ts \
  src/server/api/openapi-time-off.ts \
  src/server/api/openapi-merchant-no-show.ts \
  src/server/api/openapi-rep-no-show.ts \
  src/server/api/openapi.ts \
  tests/integration/launch-booking-api.test.ts \
  tests/unit/launch-api-registration.test.ts
git commit -F - <<'EOF'
Extend the booking API and add API registration points

Bookings in the REST API and MCP gain flaggedReason, salesforce, noShows and
repNoShowCheck and the salesforceLeadId and noShow filters. Adds caller-scoped
idempotency helpers, the launch error catalog, the no-show summary loader, keeps the
requested Lead Id on reschedule, moves cancel to its own module, and adds one MCP tool
module and one OpenAPI path module per package.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A13: Booking page slots, message templates and the swap service stub

**Files:**
- Create: `src/app/(app)/bookings/[id]/slot-types.ts`, `src/app/(app)/bookings/[id]/SalesforceCard.tsx`, `src/app/(app)/bookings/[id]/ChangeHostSlot.tsx` (C), `src/app/(app)/bookings/[id]/CancelBookingSlot.tsx` (H), `src/app/(app)/bookings/[id]/MerchantNoShowPanel.tsx` (H), `src/app/(app)/bookings/[id]/RepNoShowPanel.tsx` (I), `src/app/(app)/bookings/[id]/LeadLinkLines.tsx` (E), `src/app/(app)/bookings/[id]/OwnerSyncPanel.tsx` (F), `src/app/(app)/bookings/[id]/RepNoShowCheckLines.tsx` (I), `src/server/slack/dm-booking-removed.ts` (C), `src/server/slack/dm-rep-no-show.ts` (I), `src/server/slack/swap-admin-text.ts` (C), `src/server/booking/swap.ts` (B)
- Modify: `src/app/(app)/bookings/[id]/page.tsx`, `src/server/slack/dm-jobs.ts`, `src/server/salesforce/jobs.ts` (export `predecessorChain`)
- Test: `tests/unit/launch-messaging-registration.test.ts`

**Interfaces:**
- Consumes: `HostCheck`, `Reassignment`, `SwapErrorCode`, `SwapSurface`, `CollapsedConflictCode` (Task A9); `slackText()`, `formatNoticeTime()`, `slackLink()`; `liveFreeBusyDetailed` type.
- Produces (overview, contracts C6, C12, C13): `type BookingSlotProps`, `type SlotBooking` and the eight slot components; `SalesforceCard` (frozen); `bookingRemovedDmSchema`, `handleBookingRemovedDm()`, `repNoShowDmSchema`, `handleRepNoShowDm()`; `forcedSwapAdminText()`, `selfAssignAdminText()`, `ADMIN_POST_ZONE`; `SwapActor`, `HostCheckRequest`, `SwapRequest`, `SwapOptions`, `SwapError`, `checkHostAvailability()`, `swapBookingHost()` (stubs that throw); `predecessorChain(db, bookingId)` exported.

The page shows exactly what it showed before: the cancel button rule moved unchanged into `CancelBookingSlot`, and `SalesforceCard` holds the same admin-only lines. The internal e2e suite in Task A14 covers the booking page.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/launch-messaging-registration.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { DeferJobError } from "@/server/jobs/types";
import { handleSlackDm } from "@/server/slack/dm-jobs";
import { forcedSwapAdminText, selfAssignAdminText } from "@/server/slack/swap-admin-text";
import { checkHostAvailability, swapBookingHost } from "@/server/booking/swap";

/**
 * Registration points of messages and the swap service (work package A): new Slack DM templates
 * are parsed and routed to their modules, the swap admin texts exist with their final
 * signatures, and the swap service stub fails loudly until work package B replaces it.
 */

const BOOKING = "3f1c2b8e-6a51-4f0e-9a43-6e1f6b2f5a10";
const USER = "9d2f7a43-1c55-4c47-8b7e-0f2a1e3d4c5b";

describe("Slack DM templates", () => {
  it("parse booking_removed and rep_no_show and wait for their handlers", async () => {
    const log = () => {};
    await expect(handleSlackDm({ id: "j1", payload: { template: "booking_removed", bookingId: BOOKING, userId: USER } }, { log })).rejects.toBeInstanceOf(
      DeferJobError,
    );
    await expect(
      handleSlackDm({ id: "j2", payload: { template: "rep_no_show", bookingId: BOOKING, userId: USER, noShowId: USER } }, { log }),
    ).rejects.toBeInstanceOf(DeferJobError);
    await expect(handleSlackDm({ id: "j3", payload: { template: "rep_no_show", bookingId: BOOKING, userId: USER } }, { log })).rejects.toThrow(
      /Invalid slack_dm_send payload/,
    );
  });
});

describe("swap admin channel texts", () => {
  const startAt = new Date("2026-12-10T15:00:00Z");

  it("names page, Eastern time, hosts, actor and overridden kinds, escaped", () => {
    const text = forcedSwapAdminText({
      pageName: "Intro <call>",
      startAt,
      fromName: "Ann & Co",
      toName: "Bob",
      actorName: "Ada Admin",
      overriddenConflictCodes: ["outlook_busy", "unavailable"],
      bookingUrl: "https://book.example.com/bookings/1",
    });
    expect(text).toContain("Host change with Assign anyway: Intro &lt;call&gt;, Thu, Dec 10, 2026, 10:00 AM EST, Ann &amp; Co to Bob by Ada Admin.");
    expect(text).toContain("Overridden: Outlook busy, unavailable (time off or out of office).");
    expect(text).toContain("<https://book.example.com/bookings/1|Open booking>");
  });

  it("reports a team admin assigning a meeting to themselves", () => {
    expect(selfAssignAdminText({ pageName: "Intro", startAt, teamAdminName: "Tia", fromName: "Ann", bookingUrl: "https://book.example.com/bookings/1" })).toMatch(
      /^Team admin Tia assigned a meeting to themselves: Intro, Thu, Dec 10, 2026, 10:00 AM EST, previously Ann\./,
    );
  });
});

describe("swap service stub", () => {
  it("fails until work package B implements it", async () => {
    const actor = { user: { id: USER } as never, surface: "web" as const };
    await expect(checkHostAvailability(actor, { bookingId: BOOKING, toUserId: USER })).rejects.toThrow(/work package B/);
    await expect(swapBookingHost(actor, { bookingId: BOOKING, toUserId: USER })).rejects.toThrow(/work package B/);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/launch-messaging-registration.test.ts`
Expected: FAIL: `Failed to resolve import "@/server/slack/swap-admin-text"`.

- [ ] **Step 3: Add the Slack templates, the admin texts and the swap service stub**

Create `src/server/slack/dm-booking-removed.ts` (owned by C afterwards):

```ts
import "server-only";
import { z } from "zod";
import { DeferJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";

/**
 * slack_dm_send template booking_removed: the host a manual swap removed (spec 9, gated by
 * SLACK_HOST_DMS). Work package C replaces the stub handler; the schema and the handler's
 * signature stay. Text: "You were removed from <page> on <time>. New host: <name>."
 */
export const bookingRemovedDmSchema = z.object({ template: z.literal("booking_removed"), bookingId: z.uuid(), userId: z.uuid() });
export type BookingRemovedDm = z.infer<typeof bookingRemovedDmSchema>;

export async function handleBookingRemovedDm(
  job: Pick<JobRow, "id" | "payload">,
  p: BookingRemovedDm,
  ctx: Pick<JobContext, "log">,
  deps: SlackDmDeps,
): Promise<JobResult> {
  void job;
  void p;
  void ctx;
  void deps;
  throw new DeferJobError("The booking_removed message is not available in this build", 3600);
}
```

Create `src/server/slack/dm-rep-no-show.ts` (owned by I afterwards):

```ts
import "server-only";
import { z } from "zod";
import { DeferJobError, type JobContext, type JobResult, type JobRow } from "@/server/jobs/types";
import type { SlackDmDeps } from "@/server/slack/dm-jobs";

/**
 * slack_dm_send template rep_no_show: the rep a notify-mode rep no-show counts against (spec
 * 6.4 and 9). Sent whenever the bot token is set, regardless of SLACK_HOST_DMS. Work package I
 * replaces the stub handler; the schema and the handler's signature stay.
 */
export const repNoShowDmSchema = z.object({ template: z.literal("rep_no_show"), bookingId: z.uuid(), userId: z.uuid(), noShowId: z.uuid() });
export type RepNoShowDm = z.infer<typeof repNoShowDmSchema>;

export async function handleRepNoShowDm(
  job: Pick<JobRow, "id" | "payload">,
  p: RepNoShowDm,
  ctx: Pick<JobContext, "log">,
  deps: SlackDmDeps,
): Promise<JobResult> {
  void job;
  void p;
  void ctx;
  void deps;
  throw new DeferJobError("The rep_no_show message is not available in this build", 3600);
}
```

Modify `src/server/slack/dm-jobs.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/slack/dm-jobs.ts
+++ b/src/server/slack/dm-jobs.ts
@@ -9,6 +9,8 @@ import type { SlackClient } from "@/server/slack/client";
 import { agentReminderSlackText } from "@/server/slack/dm";
 import { deliverSlackDm, skipped, slackClientOrNull } from "@/server/slack/deliver";
 import { handleBookingNoticeDm, handleSlackChannelPost, hostDmReminderText, noticeDmSchema } from "@/server/slack/booking-notices";
+import { bookingRemovedDmSchema, handleBookingRemovedDm } from "@/server/slack/dm-booking-removed";
+import { handleRepNoShowDm, repNoShowDmSchema } from "@/server/slack/dm-rep-no-show";
 
 const reminderSchema = z.object({
   template: z.literal("booking_reminder"),
@@ -17,7 +19,7 @@ const reminderSchema = z.object({
   offsetMin: z.number().int().positive(),
 });
 
-const payloadSchema = z.discriminatedUnion("template", [reminderSchema, noticeDmSchema]);
+const payloadSchema = z.discriminatedUnion("template", [reminderSchema, noticeDmSchema, bookingRemovedDmSchema, repNoShowDmSchema]);
 
 export type SlackDmDeps = { client?: () => SlackClient | Promise<SlackClient>; sql?: Sql; now?: number };
 
@@ -31,12 +33,16 @@ export type SlackDmDeps = { client?: () => SlackClient | Promise<SlackClient>; s
  *   message offset while SLACK_HOST_DMS is on (src/server/slack/booking-notices.ts).
  * - booking_notice: a booking was created, rescheduled, cancelled or reassigned
  *   (booking-notices.ts).
+ * - booking_removed: the host a manual swap removed (dm-booking-removed.ts).
+ * - rep_no_show: a notify-mode rep no-show, to the rep (dm-rep-no-show.ts).
  */
 export async function handleSlackDm(job: Pick<JobRow, "id" | "payload">, ctx: Pick<JobContext, "log">, deps: SlackDmDeps = {}): Promise<JobResult> {
   const parsed = payloadSchema.safeParse(job.payload);
   if (!parsed.success) throw new PermanentJobError("Invalid slack_dm_send payload");
   const p = parsed.data;
   if (p.template === "booking_notice") return handleBookingNoticeDm(job, p, ctx, deps);
+  if (p.template === "booking_removed") return handleBookingRemovedDm(job, p, ctx, deps);
+  if (p.template === "rep_no_show") return handleRepNoShowDm(job, p, ctx, deps);
 
   const sql = deps.sql ?? service();
   const booking = await bookingById(sql, p.bookingId);
```

Create `src/server/slack/swap-admin-text.ts` (owned by C afterwards):

```ts
import "server-only";
import { formatNoticeTime, slackText } from "@/server/slack/booking-notice-text";
import { slackLink } from "@/server/slack/dm";
import type { CollapsedConflictCode } from "@/lib/host-swap";

/**
 * Admin channel texts of host swaps (spec 9), carried by slack_admin_alert { text }. The swap
 * (work package B) builds them when it enqueues; work package C owns the wording and its tests.
 * No invitee details and no reason text, ever. Times are shown in Eastern Time.
 */

export const ADMIN_POST_ZONE = "America/New_York";

const CONFLICT_WORDS: Record<CollapsedConflictCode, string> = {
  outlook_busy: "Outlook busy",
  outlook_not_verified: "Outlook not checked live",
  unavailable: "unavailable (time off or out of office)",
  outside_working_hours: "outside working hours",
};

export type ForcedSwapAdminInput = {
  pageName: string;
  startAt: Date;
  fromName: string;
  toName: string;
  actorName: string;
  overriddenConflictCodes: CollapsedConflictCode[];
  bookingUrl: string;
};

/** "Host change with Assign anyway: <page>, <time ET>, <from> to <to> by <actor>. Overridden: <kinds>." */
export function forcedSwapAdminText(i: ForcedSwapAdminInput): string {
  const kinds = i.overriddenConflictCodes.map((c) => CONFLICT_WORDS[c]).join(", ") || "none";
  return [
    `Host change with Assign anyway: ${slackText(i.pageName)}, ${formatNoticeTime(i.startAt, ADMIN_POST_ZONE)}, ` +
      `${slackText(i.fromName)} to ${slackText(i.toName)} by ${slackText(i.actorName)}. Overridden: ${kinds}.`,
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}

export type SelfAssignAdminInput = { pageName: string; startAt: Date; teamAdminName: string; fromName: string; bookingUrl: string };

/** "Team admin <name> assigned a meeting to themselves: <page>, <time ET>, previously <from>." */
export function selfAssignAdminText(i: SelfAssignAdminInput): string {
  return [
    `Team admin ${slackText(i.teamAdminName)} assigned a meeting to themselves: ${slackText(i.pageName)}, ` +
      `${formatNoticeTime(i.startAt, ADMIN_POST_ZONE)}, previously ${slackText(i.fromName)}.`,
    slackLink(i.bookingUrl, "Open booking"),
  ].join("\n");
}
```

Create `src/server/booking/swap.ts` (owned by B afterwards):

```ts
import "server-only";
import type { SessionUser } from "@/server/auth/session";
import type { liveFreeBusyDetailed } from "@/server/graph/busy";
import type { HostCheck, Reassignment, SwapErrorCode, SwapSurface } from "@/lib/host-swap";

/**
 * Host swap service (spec 2.1 to 2.5). Work package B implements checkHostAvailability and
 * swapBookingHost here; the exported names, types and signatures below are the contract the web
 * dialog (work package C), the REST routes and the MCP tools use.
 *
 * - The permission check runs under the caller's row-level security (app.can_swap_booking_host);
 *   the swap itself runs in one service transaction that re-checks app.swap_host_role after its
 *   locks.
 * - Web callers wrap the call in audited(fn, user) after assertNotImpersonating(user); REST and
 *   MCP callers wrap it in inCallerContext(caller, fn).
 * - Refusals throw SwapError with a code of SWAP_ERROR_STATUS (src/lib/host-swap.ts);
 *   host_unavailable carries HostUnavailableDetails.
 */

/** Who asks, and on which surface (MCP can never force). */
export type SwapActor = { user: SessionUser; surface: SwapSurface };

export type HostCheckRequest = {
  bookingId: string;
  toUserId: string;
  /** Required when the booking has more than one active host (from_required otherwise). */
  fromUserId?: string | null;
};

export type SwapRequest = HostCheckRequest & {
  /** "Assign anyway" (web) or force: true (REST). Never on MCP. */
  force?: boolean;
  /** Required with force: 3 to 500 characters. Kept only in the admin-only booking_swap.detail entry. */
  reason?: string | null;
  /** REST and MCP: 8 to 200 characters, scoped with apiIdempotencyKey(). */
  idempotencyKey?: string | null;
};

export type SwapOptions = {
  /** Live Outlook free/busy (5-second timeout in production); tests inject a fake. */
  liveBusy?: typeof liveFreeBusyDetailed;
  now?: Date;
  /** Tests fix the swap id; otherwise a new uuid. */
  swapId?: string;
};

export class SwapError extends Error {
  constructor(
    readonly code: SwapErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SwapError";
  }
}

/** The availability check of one target (read-only; same permission as the swap). */
export async function checkHostAvailability(actor: SwapActor, req: HostCheckRequest, opts: SwapOptions = {}): Promise<HostCheck> {
  void actor;
  void req;
  void opts;
  throw new Error("checkHostAvailability is implemented by work package B");
}

/** Swaps one host. Returns the `reassignment` object of the REST answer. */
export async function swapBookingHost(actor: SwapActor, req: SwapRequest, opts: SwapOptions = {}): Promise<Reassignment> {
  void actor;
  void req;
  void opts;
  throw new Error("swapBookingHost is implemented by work package B");
}
```

Modify `src/server/salesforce/jobs.ts`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/server/salesforce/jobs.ts
+++ b/src/server/salesforce/jobs.ts
@@ -197,8 +197,11 @@ export type ChainEntry = {
   job_result: Record<string, unknown> | null;
 };
 
-/** The bookings this booking was rescheduled from, nearest first, with their lead jobs. */
-async function predecessorChain(db: Db, bookingId: string): Promise<ChainEntry[]> {
+/**
+ * The bookings this booking was rescheduled from, nearest first, with their lead jobs. Also used
+ * by the owner sync (src/server/salesforce/owner-sync.ts) for the chain's partner protection.
+ */
+export async function predecessorChain(db: Db, bookingId: string): Promise<ChainEntry[]> {
   return db<ChainEntry[]>`
     with recursive chain(id, depth) as (
       select rescheduled_from_id, 1 from app.bookings where id = ${bookingId} and rescheduled_from_id is not null
```

- [ ] **Step 4: Add the booking page slots**

Create `src/app/(app)/bookings/[id]/slot-types.ts`:

```ts
import type { SessionUser } from "@/server/auth/session";

/**
 * Props of the booking page slots (src/app/(app)/bookings/[id]/page.tsx). Each slot is a server
 * component owned by one work package; it loads what else it needs under the viewer's
 * row-level security (withSessionUser) and renders nothing when it does not apply.
 */
export type SlotBooking = {
  id: string;
  eventTypeId: string;
  status: "confirmed" | "cancelled" | "rescheduled" | "flagged";
  startAt: Date;
  endAt: Date;
  inviteeName: string;
  importSource: string | null;
  sfLeadId: string | null;
  sfLeadStatus: string | null;
};

export type BookingSlotProps = { booking: SlotBooking; user: SessionUser };
```

Create `src/app/(app)/bookings/[id]/SalesforceCard.tsx`:

```tsx
import type { ReactNode } from "react";
import { Card, CardBody, CardHeader } from "@/components/ui/Card";
import { StatusBadge } from "@/components/ui/Badge";
import { LeadLinkLines } from "./LeadLinkLines";
import { OwnerSyncPanel } from "./OwnerSyncPanel";
import { RepNoShowCheckLines } from "./RepNoShowCheckLines";
import type { BookingSlotProps } from "./slot-types";

/**
 * The admin-only Salesforce card of the booking page. Its lines come from three work packages:
 * the Lead link (E), the owner sync (F) and the rep no-show check (I).
 */
export function SalesforceCard(props: BookingSlotProps): ReactNode {
  const { booking, user } = props;
  if (user.role !== "admin") return null;
  return (
    <Card aria-labelledby="sf-h">
      <CardHeader id="sf-h" title="Salesforce lead" description="Visible to admins only" />
      <CardBody className="space-y-1 text-sm">
        <p className="flex items-center gap-2">
          Status: {booking.sfLeadStatus ? <StatusBadge status={booking.sfLeadStatus} /> : <span className="text-muted">Not requested</span>}
        </p>
        {booking.sfLeadId ? <p className="font-mono text-xs text-muted">Lead {booking.sfLeadId}</p> : null}
        <LeadLinkLines {...props} />
        <OwnerSyncPanel {...props} />
        <RepNoShowCheckLines {...props} />
      </CardBody>
    </Card>
  );
}
```

Create `src/app/(app)/bookings/[id]/ChangeHostSlot.tsx` (owned by C):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Change host" and its dialog (spec 2.7): admins and team admins of the
 * page's team, live bookings that have not started and are not imported; disabled while
 * signed in as someone.
 * Work package C implements this slot; until then it renders nothing.
 */
export function ChangeHostSlot({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Create `src/app/(app)/bookings/[id]/CancelBookingSlot.tsx` (owned by H):

```tsx
import type { ReactNode } from "react";
import { CancelBooking } from "./CancelBooking";
import type { BookingSlotProps } from "./slot-types";

/**
 * Header action "Cancel booking". Work package H adds the cancellation-after-start rule (spec
 * 6.8): after the start only admins see it, with a required reason.
 */
export function CancelBookingSlot({ booking, user }: BookingSlotProps): ReactNode {
  void user;
  const imported = booking.importSource === "calendly";
  const cancellable = !imported && (booking.status === "confirmed" || booking.status === "flagged") && booking.endAt > new Date();
  return cancellable ? <CancelBooking bookingId={booking.id} inviteeName={booking.inviteeName} /> : null;
}
```

Create `src/app/(app)/bookings/[id]/MerchantNoShowPanel.tsx` (owned by H):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Merchant no-show notice and "Mark merchant no-show" / "Undo" (spec 6.6): active hosts
 * from the start until 7 days after the end, and admins; disabled while signed in as someone.
 * Work package H implements this slot; until then it renders nothing.
 */
export function MerchantNoShowPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Create `src/app/(app)/bookings/[id]/RepNoShowPanel.tsx` (owned by I):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Rep no-show notice, "Shadow record" label, dispute line, and the admin "Clear" and
 * "Keep" actions (spec 6.5 and 6.6). Row-level security decides which rows the viewer sees.
 * Work package I implements this slot; until then it renders nothing.
 */
export function RepNoShowPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Create `src/app/(app)/bookings/[id]/LeadLinkLines.tsx` (owned by E):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the Lead link (spec 4.3): the requested
 * Lead Id, how the Lead was matched, and the reason of a skipped Lead Id match in plain words.
 * Work package E implements this slot; until then it renders nothing.
 */
export function LeadLinkLines({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Create `src/app/(app)/bookings/[id]/OwnerSyncPanel.tsx` (owned by F):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the owner sync (spec 2.7 and 3.6): last
 * outcome, "Salesforce changed the owner after the update", and "Re-sync Salesforce owner".
 * Work package F implements this slot; until then it renders nothing.
 */
export function OwnerSyncPanel({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Create `src/app/(app)/bookings/[id]/RepNoShowCheckLines.tsx` (owned by I):

```tsx
import type { ReactNode } from "react";
import type { BookingSlotProps } from "./slot-types";

/**
 * Admin-only lines of the Salesforce card about the rep no-show check (spec 6.6): last
 * outcome and reason, evidence summary and Task status.
 * Work package I implements this slot; until then it renders nothing.
 */
export function RepNoShowCheckLines({ booking, user }: BookingSlotProps): ReactNode {
  void booking;
  void user;
  return null;
}
```

Modify `src/app/(app)/bookings/[id]/page.tsx`. Apply exactly this change (it is a unified diff against 17a9cef; you can save it to a file and run `git apply`):

```diff
--- a/src/app/(app)/bookings/[id]/page.tsx
+++ b/src/app/(app)/bookings/[id]/page.tsx
@@ -15,7 +15,12 @@ import { AuditChanges } from "@/components/app/AuditChanges";
 import { actionLabel, viaLabel } from "@/lib/audit-diff";
 import { ActionButton } from "@/components/app/ActionButton";
 import { retryDeadJobAction } from "../../admin/_actions/jobs";
-import { CancelBooking } from "./CancelBooking";
+import { CancelBookingSlot } from "./CancelBookingSlot";
+import { ChangeHostSlot } from "./ChangeHostSlot";
+import { MerchantNoShowPanel } from "./MerchantNoShowPanel";
+import { RepNoShowPanel } from "./RepNoShowPanel";
+import { SalesforceCard } from "./SalesforceCard";
+import type { BookingSlotProps } from "./slot-types";
 
 export const metadata: Metadata = { title: "Booking" };
 
@@ -29,7 +34,7 @@ type Booking = {
   event_type_id: string;
   event_type_name: string;
   language: string;
-  status: string;
+  status: BookingSlotProps["booking"]["status"];
   start_at: Date;
   end_at: Date;
   invitee_name: string;
@@ -115,7 +120,21 @@ export default async function BookingDetailPage({ params }: { params: Promise<{
   };
   const zone = user.timezone;
   const imported = b.import_source === "calendly";
-  const cancellable = !imported && (b.status === "confirmed" || b.status === "flagged") && new Date(b.end_at) > new Date();
+  // Each slot belongs to one work package and loads what else it needs (slot-types.ts).
+  const slot: BookingSlotProps = {
+    booking: {
+      id: b.id,
+      eventTypeId: b.event_type_id,
+      status: b.status,
+      startAt: new Date(b.start_at),
+      endAt: new Date(b.end_at),
+      inviteeName: b.invitee_name,
+      importSource: b.import_source,
+      sfLeadId: b.sf_lead_id,
+      sfLeadStatus: b.sf_lead_status,
+    },
+    user,
+  };
 
   return (
     <>
@@ -131,7 +150,8 @@ export default async function BookingDetailPage({ params }: { params: Promise<{
                 From Calendly
               </Badge>
             ) : null}
-            {cancellable ? <CancelBooking bookingId={b.id} inviteeName={b.invitee_name} /> : null}
+            <ChangeHostSlot {...slot} />
+            <CancelBookingSlot {...slot} />
           </>
         }
       />
@@ -147,6 +167,8 @@ export default async function BookingDetailPage({ params }: { params: Promise<{
           {b.cancelled_at ? ` on ${formatDateTime(b.cancelled_at, zone)}` : ""}.{b.cancel_reason ? ` Reason: ${b.cancel_reason}` : ""}
         </Notice>
       ) : null}
+      <MerchantNoShowPanel {...slot} />
+      <RepNoShowPanel {...slot} />
 
       <div className="grid gap-6 lg:grid-cols-3">
         <Card className="lg:col-span-2" aria-labelledby="details-h">
@@ -219,17 +241,7 @@ export default async function BookingDetailPage({ params }: { params: Promise<{
             </CardBody>
           </Card>
 
-          {isAdmin ? (
-            <Card aria-labelledby="sf-h">
-              <CardHeader id="sf-h" title="Salesforce lead" description="Visible to admins only" />
-              <CardBody className="space-y-1 text-sm">
-                <p className="flex items-center gap-2">
-                  Status: {b.sf_lead_status ? <StatusBadge status={b.sf_lead_status} /> : <span className="text-muted">Not requested</span>}
-                </p>
-                {b.sf_lead_id ? <p className="font-mono text-xs text-muted">Lead {b.sf_lead_id}</p> : null}
-              </CardBody>
-            </Card>
-          ) : null}
+          <SalesforceCard {...slot} />
         </div>
 
         <Card className="lg:col-span-2" aria-labelledby="answers-h">
```

- [ ] **Step 5: Run the tests**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL npx vitest run --project unit tests/unit/launch-messaging-registration.test.ts
cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration tests/integration/slack-booking-notices.test.ts tests/integration/salesforce-leads.test.ts tests/integration/salesforce-lead-modes.test.ts
```

Expected: PASS (launch-messaging-registration 4 tests; the other files unchanged).

- [ ] **Step 6: Typecheck, lint, commit**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint` (both pass), then:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
git add "src/app/(app)/bookings/[id]/slot-types.ts" \
  "src/app/(app)/bookings/[id]/SalesforceCard.tsx" \
  "src/app/(app)/bookings/[id]/ChangeHostSlot.tsx" \
  "src/app/(app)/bookings/[id]/CancelBookingSlot.tsx" \
  "src/app/(app)/bookings/[id]/MerchantNoShowPanel.tsx" \
  "src/app/(app)/bookings/[id]/RepNoShowPanel.tsx" \
  "src/app/(app)/bookings/[id]/LeadLinkLines.tsx" \
  "src/app/(app)/bookings/[id]/OwnerSyncPanel.tsx" \
  "src/app/(app)/bookings/[id]/RepNoShowCheckLines.tsx" \
  "src/app/(app)/bookings/[id]/page.tsx" \
  src/server/slack/dm-booking-removed.ts \
  src/server/slack/dm-rep-no-show.ts \
  src/server/slack/dm-jobs.ts \
  src/server/slack/swap-admin-text.ts \
  src/server/booking/swap.ts \
  src/server/salesforce/jobs.ts \
  tests/unit/launch-messaging-registration.test.ts
git commit -F - <<'EOF'
Add booking page slots, Slack template modules and the swap service stub

The booking page renders one slot component per package (change host, cancel,
merchant and rep no-shows, and the Salesforce card lines), the Slack DM dispatcher routes
booking_removed and rep_no_show to their modules, the swap admin texts and the swap service
exist with their final signatures, and predecessorChain is exported for the owner sync.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---
## Task A14: Full verification and hand-off

**Files:** none (verification only).

**Interfaces:**
- Consumes: everything above.
- Produces: the commit on `launch-apis` from which packages B to K create their branches (00-overview.md, "Package order").

- [ ] **Step 1: Typecheck, lint, unit suite**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && pnpm typecheck && pnpm lint && env -u DATABASE_URL npx vitest run --project unit`
Expected: all pass, with 8 more files and 46 more tests than the Task A1 count (dry run: 78 files and 945 tests against 70 files and 899 tests on the baseline; the new files hold 39 tests: salesforce-id 10, launch-switches 5, lead-actions-contract 6, no-show-rules 5, host-swap-types 2, launch-reasons 3, launch-api-registration 4, launch-messaging-registration 4; the other 7 are new cases in integration-settings, audit-diff, salesforce-bulk and job-registry).

- [ ] **Step 2: Full integration suite from empty**

Run: `cd /home/user/btcbookings/.claude/worktrees/launch-apis && env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_a npx vitest run --project integration`
Expected: all files pass (dry run: 73 files and 933 tests with the files of this plan; every migration applies from zero in the global setup).

- [ ] **Step 3: Migrations twice, where re-runnable**

Run:

```bash
cd /home/user/btcbookings/.claude/worktrees/launch-apis
psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists btc_migrate_wp_a with (force)" -c "create database btc_migrate_wp_a"
for f in supabase/migrations/*.sql; do psql -X -q -v ON_ERROR_STOP=1 postgres://postgres@127.0.0.1:54329/btc_migrate_wp_a -f "$f" >/dev/null || echo "FAILED $f"; done
for f in supabase/migrations/20261209120000_sf_lead_link.sql supabase/migrations/20261209120100_host_swap.sql \
         supabase/migrations/20261209120200_cancel_after_start.sql supabase/migrations/20261209120400_webhook_no_show_events.sql \
         supabase/migrations/20261209120500_sf_jobs.sql supabase/migrations/20261209120600_api_idempotency_keys.sql \
         supabase/migrations/20261209120700_launch_settings_keys.sql; do
  psql -X -q -v ON_ERROR_STOP=1 -1 postgres://postgres@127.0.0.1:54329/btc_migrate_wp_a -f "$f" >/dev/null 2>&1 || echo "NOT RE-RUNNABLE $f"
done
psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database btc_migrate_wp_a with (force)"
```

Expected: no `FAILED` and no `NOT RE-RUNNABLE` line. (`20261209120300_no_shows.sql` creates tables and is not re-run.)

- [ ] **Step 4: Internal e2e suite (booking page and settings)**

Run the internal e2e suite with Package A's resources, as described in 00-overview.md ("Running the internal e2e suite"): `LABEL=a`, `PORT=3101`, `DB=btc_e2e_wp_a`.
Expected: the suite passes as on the baseline; in particular the booking page tests (cancel dialog; no "Salesforce lead" card for an agent) and the Admin > Settings page.

- [ ] **Step 5: Clean up and hand off**

Stop the dev server, drop `btc_e2e_wp_a` (keep `btc_test_wp_a` until the orchestrator says otherwise), and confirm `git status` is clean. Report the final commit hash of `launch-apis`: it is the base of every package branch B to K.
