# Admin "Sign in as" Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let an admin sign in as an active agent or manager for at most 60 minutes, see and change what that person can, with credential and sign-in actions blocked and every change recorded in the audit log under the admin's name.

**Architecture:** A server-side `app.impersonations` row, bound to the admin's own session and referenced by a second httpOnly cookie, makes `getSessionUser()` return the target user with `impersonator` set. Every page and action already runs through `requireUser()` and `withUser()`, so they see and change exactly what the target can under row-level security. `withUser()` accepts the `SessionUser` and sets `app.impersonator_id` for its transaction; the new column default of `app.audit_log.impersonator_user_id` stamps every entry, and `writeAudit()` also takes the value from the audit context for service-connection writes. Guardrails refuse Outlook, sign-in, API key, connected app and OAuth consent actions on the server and disable them in the UI.

**Tech Stack:** Next.js 16 App Router (server actions, route handlers, async `cookies()`), Postgres via `postgres` (porsager), Zod 4, Tailwind v4, Vitest (unit and integration projects), Playwright (internal e2e suite).

## Global Constraints

- Spec: `docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md` (commit 417612e). Owner decisions are final:
  - D1: the admin can act as the user with guardrails (everything the user can, except the blocked actions).
  - D2: only active users with role `user` (shown as "Agent") or `manager` can be signed in as. Admins and deactivated users cannot.
  - D3: silent. The user is not notified by email, Slack or in the app. The audit log is the record.
  - D4: hard time limit of 60 minutes per "sign in as". No sliding renewal.
- Migration: `supabase/migrations/20261203120000_impersonation.sql`, additive only. Every new table: `alter table ... enable row level security` plus app_user grants and policies. All tables are in the `app` schema; always write `app.table_name`.
- Cookie: `__Host-btc_impersonation` in production, `btc_impersonation` in development; httpOnly, Secure in production, SameSite=Lax, path `/`, maxAge 3600.
- Start refusals: `not_admin`, `already_impersonating`, `target_not_found`, `target_inactive`, `target_is_admin`, `self`. End reasons: `returned`, `signed_out`, `expired`, `replaced`, `invalid`.
- Audit actions: `user.impersonate_start` (actor the admin, entity `user` and the target id, `after = { targetRole, expiresAt }`, `via = 'web'`) and `user.impersonate_end` (`after = { reason, durationSeconds }`).
- Banner text: "You're signed in as {Target name} ({role label}). Changes are recorded under your name. {N} min left." plus a "Return to admin" button; `role="status"`; no focus change; warning colour from the brand tokens; no hydration differences (e2e fails on console errors).
- Blocked-control hint: "Not available while signed in as someone else." (`IMPERSONATION_BLOCKED`). Server-side refusal redirects to `/dashboard?error=impersonation_blocked` or returns that message.
- Zod for every external input. `writeAudit()` in the same transaction as the change. Internal UI is English only. Code comments and docs: plain, professional, concise.
- Next.js 16: read `node_modules/next/dist/docs/` before using an unfamiliar API. Checked for this plan: `01-app/03-api-reference/04-functions/cookies.md` (cookies can be set or deleted only in server actions and route handlers, never while rendering; a set or delete in a server action invalidates the client router cache) and `redirect.md` (call `redirect()` outside `try`; in a server action it performs a client navigation).
- Setup: run `pnpm install --frozen-lockfile --prefer-offline` first if `node_modules` is missing.
- Databases: your own only. Never use `DATABASE_URL` from the environment (it may point to production). Postgres runs on port 54329 (`scripts/local-db.sh start` if not). This plan uses:
  - integration database `btc_sign_in_as_it`: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration <files>`
  - e2e database `btc_sign_in_as_e2e` and dev server port `3217`.
  - If the workflow assigned other names or another port, use those everywhere instead.
- Do not push. Do not use MCP tools. Do not touch production, n8n, Salesforce, Slack or email.
- `pnpm typecheck` and `pnpm lint` must pass.
- Commit messages: plain professional English, no model names, ending with exactly these two lines:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
  ```

---

## Inventory (required by the spec)

Found by reading the code at commit 417612e. Every item has a task and a test.

### A. Guarded routes and actions (spec "Guardrails" 1 to 4)

| # | Guardrail | File | Route or action | Server-side refusal | UI | Task |
|---|---|---|---|---|---|---|
| 1 | Outlook disconnect | `src/app/(app)/dashboard/_actions.ts` | `disconnectOutlookAction` (calls `disconnectCalendar()` in `src/server/graph/disconnect.ts`, which updates `app.calendar_connections` on the service connection) | `requireRealUser()` | `src/app/(app)/dashboard/page.tsx`: **Disconnect Outlook** disabled | 7 |
| 1 | Outlook connect and reconnect (starts the Entra authorize flow) | `src/app/api/auth/login/route.ts` | `GET /api/auth/login` and `GET /api/auth/login?reconnect=1` (the only caller of `buildAuthorizeUrl()`) | redirect `303` to `/dashboard?error=impersonation_blocked` before any `oauth_states` row | Links to it: `src/components/app/ReconnectBanner.tsx:13` (banner on every internal page; button replaced by the hint), `src/app/(app)/dashboard/page.tsx:134` (**Reconnect Outlook** disabled), `src/app/login/page.tsx:66` (sign-in page; never shown while signed in, it redirects), `src/server/alerts/jobs.ts:31` (reconnect link in emails to reps; covered by the route guard) | 7 |
| 1, 2 | Outlook connection write and session creation | `src/app/api/auth/callback/route.ts` | `GET /api/auth/callback` (calls `completeLogin()`, which upserts `app.calendar_connections` in `src/server/auth/login.ts:148`, then `createSession()`) | redirect to `/dashboard?error=impersonation_blocked` before the state is read; no session, no token exchange | none | 7 |
| 1 | Outlook in Settings | none | Settings has no Outlook control (only `src/app/(app)/settings/integrations`); recorded so nobody looks for one | n/a | n/a | n/a |
| 3 | Create API key | `src/app/(app)/settings/_actions.ts` | `createApiKeyAction` (calls `createMyApiKey()` in `src/server/integrations/admin.ts`, which inserts through `createApiKey()` on the service connection) | `requireRealUser()`; `createMyApiKey()` also calls `assertNotImpersonating()` | `NewApiKey` form disabled with the hint | 8 |
| 3 | Revoke API key | `src/app/(app)/settings/_actions.ts` | `revokeMyTokenAction` (calls `revokeToken()` in `src/server/integrations/admin.ts`) | `requireRealUser()`; `revokeToken()` also asserts | **Revoke** replaced by a disabled button with the hint | 8 |
| 3, 4 | Disconnect a connected app (revokes the user's OAuth tokens) | `src/app/(app)/settings/_actions.ts` | `disconnectAppAction` (calls `disconnectApp()` in `src/server/integrations/admin.ts`) | `requireRealUser()`; `disconnectApp()` also asserts | **Disconnect** replaced by a disabled button with the hint | 8 |
| 4 | OAuth consent screen | `src/app/oauth/authorize/page.tsx` | `/oauth/authorize` | shows "This connection request cannot be completed" with the hint instead of the consent | same | 8 |
| 4 | OAuth code issuance tied to the session user | `src/app/oauth/authorize/actions.ts` | `decideAuthorization` (calls `createAuthCode()` and writes `oauth.authorize` with `writeAudit(service(), ...)`) | `assertNotImpersonating()`; returns `{ error }`, no code, no entry | n/a | 8 |
| 4 | Not session-based, unaffected (spec) | `src/app/api/oauth/register/route.ts`, `src/app/api/oauth/token/route.ts`, `src/app/api/oauth/revoke/route.ts`, `src/app/.well-known/*`, `src/app/api/mcp/route.ts`, `src/app/api/v1/**` (bearer tokens; `loadActiveUser()` always sets `impersonator: null`) | | none | | 3 |
| 5 | Nested start | `src/server/auth/impersonation.ts` | `startImpersonation()` and `startImpersonationAction` | `already_impersonating` | button only on Admin > Users, which an impersonating admin cannot open | 3, 5 |
| 6, 7 | Admin pages and actions, including deactivation and role changes | `src/app/(app)/admin/(admin-only)/layout.tsx` and every `requireAdmin()` call in `src/app/(app)/admin/**` (pages, `_actions/*.ts`) | | `requireAdmin()` checks the effective user, who is never an admin; admin modules also check `app.is_admin()` under RLS | Admin link absent (target's navigation) | 3 |

Admin-only actions that the managers' audit page and time-off page share: `src/app/(app)/admin/_actions/time-off.ts` calls `requireAdmin()`; `src/app/(app)/admin/audit/page.tsx` and `src/app/(app)/admin/time-off/page.tsx` are read-only for managers.

### B. Web writes through `service()` or `serviceTx()` instead of `withUser`

Session-based code under `src/app`, and the `src/server` functions it calls, that writes on the service connection:

| File | Write | Reachable while signed in as someone? | Impersonator handling | Task |
|---|---|---|---|---|
| `src/app/api/auth/login/route.ts` | insert and delete `app.oauth_states` | refused | n/a | 7 |
| `src/app/api/auth/callback/route.ts` | delete `app.oauth_states`; `completeLogin()` (`serviceTx`: users, `calendar_connections`, audit, jobs); `createSession()` | refused | n/a | 7 |
| `src/app/api/auth/logout/route.ts` | `destroySession()`: delete `app.sessions` | yes; while signed in as someone it ends the impersonation instead and keeps the session | end entry written as the admin | 6 |
| `src/app/oauth/authorize/actions.ts` | `createAuthCode()` inserts `app.oauth_codes`; `writeAudit(service(), oauth.authorize)` | refused | n/a | 8 |
| `src/app/(app)/dashboard/_actions.ts` → `src/server/graph/disconnect.ts` | `disconnectCalendar()`: `serviceTx` update `calendar_connections` + `calendar.disconnect` entry | refused | n/a | 7 |
| `src/app/(app)/settings/_actions.ts` → `src/server/integrations/admin.ts` → `src/server/oauth/server.ts` | `createApiKey()` inserts `app.api_tokens` | refused | n/a | 8 |
| `src/app/(app)/bookings/_actions.ts` → `src/server/booking/host-actions.ts` | `cancelBookingAsHost()` step 2 (`service().begin`): `booking_hosts.active = false`, `graph_event_delete` and `email_send` jobs, reminder cancellation, Slack notice jobs. No audit entry; the `booking.cancel` entry is written in step 1 under `withUser(actor)` | yes | stamped through `withUser(actor)`; the action also passes `user` to `audited()` so any future service-side entry is stamped | 4 |
| `src/server/auth/session.ts` | `getSessionUser()`: `update app.sessions set last_seen_at` | yes | no audit entry | n/a |
| `src/server/auth/impersonation.ts` (new) | insert and update `app.impersonations`; start and end entries | yes | entries are the admin's own (no stamp) | 3, 6 |
| `src/app/api/cron/maintenance/route.ts` | not session-based; closes expired impersonations | n/a | entries are the admin's own | 6 |

Service-connection reads only (no change): `src/app/(app)/teams/[id]/page.tsx:122` (members' Outlook status), `src/app/(app)/teams/page.tsx:30` (member counts), `src/app/page.tsx:25` (public home page), `src/server/sync/admin.ts:236`. Admin-only modules that write on the service connection (`src/server/slack/admin.ts`, `src/server/slack/usergroup-admin.ts`, `src/server/webhooks/admin.ts`, `src/server/settings/integrations.ts`, `src/server/import/calendly/run.ts`) cannot be reached while signed in as someone, because their actions call `requireAdmin()`.

### C. `withUser(` calls under `src/app` (all 44 change to pass the user object; Task 4)

| File | Lines | Current first argument |
|---|---|---|
| `src/app/(app)/admin/time-off/page.tsx` | 30 | `viewer.id` |
| `src/app/(app)/admin/(admin-only)/teams/[id]/sync/page.tsx` | 29 | `user.id` |
| `src/app/(app)/admin/(admin-only)/teams/[id]/slack/page.tsx` | 73, 93 | `userId` (helper `loadPreview`), `user.id` |
| `src/app/(app)/admin/(admin-only)/users/page.tsx` | 25 | `user.id` |
| `src/app/(app)/admin/(admin-only)/page.tsx` | 40 | `user.id` |
| `src/app/(app)/admin/(admin-only)/salesforce/jobs/page.tsx` | 45, 53 | `user.id` |
| `src/app/(app)/admin/(admin-only)/salesforce/bulk/page.tsx` | 20 | `user.id` |
| `src/app/(app)/admin/(admin-only)/salesforce/lead-routing/page.tsx` | 54 | `user.id` |
| `src/app/(app)/admin/(admin-only)/errors/page.tsx` | 46 | `user.id` |
| `src/app/(app)/admin/(admin-only)/errors/_actions.ts` | 24 | `user.id` |
| `src/app/(app)/admin/(admin-only)/event-types/[id]/salesforce/page.tsx` | 51 | `user.id` |
| `src/app/(app)/admin/(admin-only)/sync/page.tsx` | 22 | `user.id` |
| `src/app/(app)/admin/_actions/users.ts` | 30, 102 | `user.id` |
| `src/app/(app)/admin/_actions/salesforce.ts` | 86 | `userId` (helper `questionSources`) |
| `src/app/(app)/admin/_actions/time-off.ts` | 20, 32 | `admin.id` |
| `src/app/(app)/teams/[id]/page.tsx` | 68 | `user.id` |
| `src/app/(app)/teams/page.tsx` | 19 | `user.id` |
| `src/app/(app)/teams/_actions.ts` | 115, 155, 191, 213 | `user.id` |
| `src/app/(app)/event-types/new/page.tsx` | 16 | `user.id` |
| `src/app/(app)/event-types/[id]/page.tsx` | 30 | `user.id` |
| `src/app/(app)/event-types/[id]/variants/page.tsx` | 120 | `user.id` |
| `src/app/(app)/event-types/page.tsx` | 78 | `user.id` |
| `src/app/(app)/event-types/_actions.ts` | 202, 257, 364, 391, 442 | `user.id` |
| `src/app/(app)/bookings/[id]/page.tsx` | 68 | `user.id` |
| `src/app/(app)/bookings/page.tsx` | 53 | `user.id` |
| `src/app/(app)/dashboard/page.tsx` | 34 | `user.id` |
| `src/app/(app)/availability/page.tsx` | 36 | `user.id` |
| `src/app/(app)/availability/_actions.ts` | 43, 77, 108, 164, 220, 232 | `user.id` |

### D. `withUser(` calls under `src/server`

| File | Change | Why |
|---|---|---|
| `src/server/sync/admin.ts` (10 calls) | `withUser(actor, ...)`; `Actor` gains `impersonator?` | team admins pause, unpause, add and remove members through it |
| `src/server/teams/branding.ts` (4 calls) | `withUser(actor, ...)`; `BrandingActor` gains `impersonator?` | team admins edit partner branding |
| `src/server/booking/host-actions.ts` (1 call) | `cancelBookingAsHost(actor: DbActor, ...)` | host cancel from the web |
| `src/server/integrations/admin.ts` | `assertNotImpersonating()` in `createMyApiKey`, `revokeToken`, `disconnectApp` | defense in depth for guardrail 3 |
| `src/server/auth/admin.ts`, `src/server/salesforce/admin.ts`, `src/server/settings/admin.ts`, `src/server/settings/checks.ts`, `src/server/home/admin.ts`, `src/server/slack/admin.ts`, `src/server/slack/usergroup-admin.ts`, `src/server/import/calendly/cutover.ts`, `src/server/webhooks/admin.ts`, `src/server/alerts/retry.ts`, admin functions in `src/server/integrations/admin.ts` | none | admin-only: unreachable while signed in as someone |
| `src/server/api/context.ts` | none | REST and MCP callers are never signed in as someone |
| `src/server/audit-log.ts:152`, `myIntegrations()` in `src/server/integrations/admin.ts` | none | reads only |
| `src/server/email/jobs.ts:182` | none | background job |

## Decisions recorded where the spec leaves room

1. **Column default in the migration.** The spec's SQL block adds `impersonator_user_id` without a default, but its Audit section requires the default `nullif(current_setting('app.impersonator_id', true), '')::uuid`. The migration includes the default. Checked on Postgres 16: an `app_user` insert inside a transaction that ran `set_config('app.impersonator_id', <id>, true)` is stamped, the next transaction on the same connection is not, and the 61-minute check constraint rejects a longer row.
2. **`writeAudit()` writes the column explicitly** as `coalesce(<context value>, <transaction setting>)`, so the audit context (spec: `AuditContext.impersonatorUserId`) and `withUser()` both work in one statement. The column default still stamps any other insert.
3. **`impersonator` carries `expiresAt`** (`{ id, name, expiresAt }`), so the layout renders the minutes left without a second query.
4. **Expired rows whose cookie the browser already dropped.** The cookie's maxAge (3600) equals the row's lifetime, so a browser usually drops the cookie before any request sees the expired row. `closeExpiredImpersonations()` ends such rows as `expired` with one end entry each: in the daily maintenance cron, at sign-out of the admin's own session, and before a new start. Without it these rows would end only by cascade, with no end entry.
5. **`replaced` rows also get an end entry**, so every start has an end in the audit log. `invalid` rows get none (spec).
6. **Sign-in routes refuse** (spec allows "ends first, or refuses"): `/api/auth/login` and `/api/auth/callback` redirect to `/dashboard?error=impersonation_blocked` while a valid impersonation exists.
7. **Disconnecting a connected app is blocked** with the API keys. It revokes the user's OAuth tokens (rows in `app.api_tokens`, the same table as API keys), which is credential management like guardrails 3 and 4.
8. **Booking history never shows the impersonator** (D3), for any viewer, including REST `GET /bookings/{id}` and MCP `get_booking`. Admins and managers see it in Admin > Audit log; REST `GET /audit` and MCP `list_audit_log` add `impersonator` and `impersonatorUserId`.
9. **Membership events** (team page log) keep the target as their actor. The matching audit entry carries the stamp.
10. **Static test is stricter than the spec**: it also rejects identifiers ending in `Id` and string literals, so `withUser(userId, ...)` in `src/app` cannot lose the stamp either.
11. **No new e2e seed data.** The internal seed already holds an admin (Mike Perticone) and an agent with a healthy Outlook connection (Ana Lopez).
12. **No client-side minutes refresh.** The spec makes it optional; the server-rendered count avoids any hydration risk.

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `supabase/migrations/20261203120000_impersonation.sql` | create | `app.impersonations` with RLS; `app.audit_log.impersonator_user_id` with its default |
| `src/server/db/client.ts` | modify | `DbActor`, `actorId()`, `withUser(actor, fn)` sets `app.impersonator_id` |
| `src/server/audit.ts` | modify | `AuditContext.impersonatorUserId`; `writeAudit()` writes the stamp |
| `src/server/ui/admin.ts` | modify | `audited(fn, actor?)` passes the impersonator into the audit context |
| `src/lib/impersonation.ts` | create | Pure rules: 60 minutes, hint text, refusal predicate, banner text, minutes left |
| `src/server/auth/cookies.ts` | create | Session and impersonation cookie names |
| `src/server/auth/impersonation.ts` | create | `startImpersonation`, `currentImpersonation`, `endImpersonation`, `closeExpiredImpersonations` |
| `src/server/auth/session.ts` | modify | `SessionUser.impersonator`, effective user, `assertNotImpersonating`, `requireRealUser`, `destroySession` closes expired rows |
| `src/app/(app)/_actions/impersonation.ts` | create | `startImpersonationAction`, `returnToAdminAction` |
| `src/components/app/ImpersonationBanner.tsx` | create | Banner with Return to admin |
| `src/components/app/BlockedControl.tsx` | create | Disabled control with the hint |
| `src/app/(app)/layout.tsx` | modify | Banner; ReconnectBanner blocked |
| `src/app/(app)/admin/(admin-only)/users/page.tsx` | modify | "Sign in as" button |
| `src/app/api/auth/{login,callback,logout}/route.ts` | modify | Refuse sign-in while impersonating; logout ends impersonation |
| `src/app/api/cron/maintenance/route.ts` | modify | Close expired impersonations |
| `src/app/(app)/dashboard/{_actions.ts,page.tsx}`, `src/components/app/ReconnectBanner.tsx` | modify | Outlook guardrails and the blocked notice |
| `src/app/(app)/settings/{_actions.ts,integrations/page.tsx,integrations/NewApiKey.tsx}`, `src/server/integrations/admin.ts` | modify | API key and connected app guardrails |
| `src/app/oauth/authorize/{page.tsx,actions.ts}` | modify | OAuth consent guardrail |
| `src/server/sync/admin.ts`, `src/server/teams/branding.ts`, `src/server/booking/host-actions.ts`, `src/app/(app)/{bookings,teams}/_actions.ts`, `src/app/(app)/teams/[id]/branding/_actions.ts`, the 28 files in Inventory C | modify | Pass the actor so entries are stamped |
| `src/lib/audit-diff.ts`, `src/server/audit-log.ts`, `src/server/api/services/directory.ts` | modify | "Admin Name as User Name"; API fields |
| `tests/integration/impersonation.test.ts` | create | Integration tests for every behavior and guardrail |
| `tests/unit/impersonation.test.ts`, `tests/unit/with-user-actor.test.ts` | create | Predicate, banner text, static `withUser` check |
| `tests/unit/audit-diff.test.ts` | modify | `actorLabel` with an impersonator |
| six integration test files with `SessionUser` literals | modify | add `impersonator: null` |
| `tests/e2e/internal.spec.ts` | modify | Sign in as flow |
| `docs/internal-ui.md`, `docs/audit-log.md`, `docs/runbook.md`, `docs/PLAN.md`, `docs/api-and-mcp.md`, `README.md` | modify | Documentation |

---

### Task 1: Audit stamp at the database level

**Files:**
- Create: `supabase/migrations/20261203120000_impersonation.sql`
- Modify: `src/server/db/client.ts` (module comment lines 5-14, `withUser` lines 60-67)
- Modify: `src/server/audit.ts:28` (`AuditContext`), `src/server/audit.ts:42-54` (`writeAudit`)
- Modify: `src/server/ui/admin.ts:12-19` (`audited`)
- Test: `tests/integration/impersonation.test.ts` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `export type DbActor = string | { id: string; impersonator?: { id: string } | null }` and `export function actorId(actor: DbActor): string` from `@/server/db/client`.
  - `export async function withUser<T>(actor: DbActor, fn: (tx: Tx) => Promise<T>): Promise<T>` (a string keeps today's behavior).
  - `export type AuditContext = { ipHash: string | null; via?: AuditVia; impersonatorUserId?: string | null }` from `@/server/audit`.
  - `export async function audited<T>(fn: () => Promise<T>, actor?: { impersonator?: { id: string } | null }): Promise<T>` from `@/server/ui/admin`.
  - Test file header with `jar` (cookie jar mock), `stamps(action)`.

- [ ] **Step 1: Write the failing test**

Create `tests/integration/impersonation.test.ts`:

```ts
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { connectTestDb, makeUser, truncateAll } from "../helpers/db";
import { withUser, type Sql } from "@/server/db/client";

/**
 * Admin "Sign in as" (docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md) against
 * the test database. The real session, impersonation, action and audit code runs; only the
 * request is stood in: a cookie jar and request headers behind next/headers, and redirect()
 * throws "redirect:<url>".
 */

const jar = vi.hoisted(() => ({
  values: new Map<string, string>(),
  set: [] as { name: string; value: string; options: Record<string, unknown> }[],
  deleted: [] as string[],
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "user-agent": "vitest-browser", "x-forwarded-for": "203.0.113.9" }),
  cookies: async () => ({
    get: (name: string) => (jar.values.has(name) ? { name, value: jar.values.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown> = {}) => {
      jar.values.set(name, value);
      jar.set.push({ name, value, options });
    },
    delete: (name: string) => {
      jar.values.delete(name);
      jar.deleted.push(name);
    },
  }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect:${url}`);
  },
}));

const { writeAudit, withAuditContext } = await import("@/server/audit");

let sql: Sql;
beforeAll(() => {
  sql = connectTestDb();
});
afterAll(async () => {
  await sql.end();
});
beforeEach(async () => {
  await truncateAll(sql);
  jar.values.clear();
  jar.set.length = 0;
  jar.deleted.length = 0;
});

/** Actor and stamp of every entry with this action, oldest first. */
async function stamps(action: string) {
  return sql<{ actor_user_id: string | null; impersonator_user_id: string | null }[]>`
    select actor_user_id, impersonator_user_id from app.audit_log where action = ${action} order by created_at
  `;
}

describe("audit stamp at the database level", () => {
  it("stamps every entry written in a withUser transaction whose actor has an impersonator", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withUser({ id: agent.id, impersonator: { id: admin.id } }, async (tx) => {
      await writeAudit(tx, { actorUserId: agent.id, action: "test.write_audit", entityType: "test" });
      // An insert that does not name the column gets the column default.
      await tx`insert into app.audit_log (actor_user_id, action, entity_type, via) values (${agent.id}, 'test.raw', 'test', 'web')`;
    });
    expect(await stamps("test.write_audit")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
    expect(await stamps("test.raw")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
  });

  it("leaves entries unstamped for a user id, an actor without an impersonator and later transactions", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withUser({ id: agent.id, impersonator: { id: admin.id } }, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.first", entityType: "test" }));
    await withUser(agent.id, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.plain", entityType: "test" }));
    await withUser({ id: agent.id, impersonator: null }, (tx) => writeAudit(tx, { actorUserId: agent.id, action: "test.plain", entityType: "test" }));
    await writeAudit(sql, { actorUserId: null, action: "test.plain", entityType: "test" });
    expect((await stamps("test.plain")).map((r) => r.impersonator_user_id)).toEqual([null, null, null]);
  });

  it("stamps entries written on the service connection from the audit context", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await withAuditContext({ ipHash: null, impersonatorUserId: admin.id }, () =>
      writeAudit(sql, { actorUserId: agent.id, action: "test.context", entityType: "test" }),
    );
    expect(await stamps("test.context")).toEqual([{ actor_user_id: agent.id, impersonator_user_id: admin.id }]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL, 3 failed. Errors mention `column "impersonator_user_id" does not exist` or an invalid uuid from `request.jwt.claims` (the object actor is not handled yet).

- [ ] **Step 3: Write the migration**

Create `supabase/migrations/20261203120000_impersonation.sql`:

```sql
-- Admin "Sign in as" (docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md).
--
-- 1. app.impersonations: one row per "sign in as". The id is the SHA-256 hex of the random
--    token in the impersonation cookie. A row is bound to the admin's own session and is
--    valid for at most 60 minutes. Written only by the service connection
--    (src/server/auth/impersonation.ts); admins may read it.
-- 2. app.audit_log.impersonator_user_id: the admin who was signed in as the actor. withUser()
--    sets app.impersonator_id for its transaction, so every entry written in it is stamped by
--    the column default. writeAudit() also sets it from the audit context for entries written
--    on the service connection.

create table app.impersonations (
  id text primary key,
  admin_user_id uuid not null references app.users (id) on delete cascade,
  admin_session_id text not null references app.sessions (id) on delete cascade,
  target_user_id uuid not null references app.users (id) on delete cascade,
  started_at timestamptz not null default now(),
  expires_at timestamptz not null,
  ended_at timestamptz,
  end_reason text check (end_reason in ('returned', 'signed_out', 'expired', 'replaced', 'invalid')),
  ip_hash text,
  user_agent text,
  check (admin_user_id <> target_user_id),
  check (expires_at <= started_at + interval '60 minutes')
);
create index impersonations_admin_idx on app.impersonations (admin_user_id, started_at desc);
create index impersonations_target_idx on app.impersonations (target_user_id, started_at desc);
alter table app.impersonations enable row level security;
-- Admins may read the history; app_user never writes.
grant select on app.impersonations to app_user;
create policy impersonations_admin_select on app.impersonations for select to app_user using (app.is_admin());

alter table app.audit_log
  add column impersonator_user_id uuid
    default nullif(current_setting('app.impersonator_id', true), '')::uuid
    references app.users (id) on delete set null;
```

- [ ] **Step 4: Change `withUser` to accept an actor**

In `src/server/db/client.ts`, replace the module comment:

```ts
/**
 * Database access.
 *
 * - `withUser(userId, fn)` runs `fn` in a transaction as the RLS-restricted `app_user`
 *   role with the user's id in `request.jwt.claims`. Use it for every request made on
 *   behalf of a signed-in employee.
 * - `service()` returns the owner connection, which bypasses RLS. Only modules under
 *   src/server that act for no signed-in user (webhooks, cron jobs, the public booking
 *   engine, sign-in itself) may use it.
 */
```

with:

```ts
/**
 * Database access.
 *
 * - `withUser(actor, fn)` runs `fn` in a transaction as the RLS-restricted `app_user` role
 *   with the user's id in `request.jwt.claims`. Use it for every request made on behalf of a
 *   signed-in employee. Web code passes the `SessionUser` itself: when an admin is signed in
 *   as the user ("Sign in as"), every audit entry written in the transaction then records
 *   the admin in `app.audit_log.impersonator_user_id`.
 * - `service()` returns the owner connection, which bypasses RLS. Only modules under
 *   src/server that act for no signed-in user (webhooks, cron jobs, the public booking
 *   engine, sign-in itself) may use it.
 */
```

Replace:

```ts
export async function withUser<T>(userId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ sub: userId, role: "app_user" });
  return (await service().begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true)`;
    await tx`set local role app_user`;
    return fn(tx);
  })) as T;
}
```

with:

```ts
/**
 * Who a database call acts for: a user id, or a signed-in user. `impersonator` is the admin
 * who is signed in as that user, if any.
 */
export type DbActor = string | { id: string; impersonator?: { id: string } | null };

/** The user id of an actor. */
export function actorId(actor: DbActor): string {
  return typeof actor === "string" ? actor : actor.id;
}

export async function withUser<T>(actor: DbActor, fn: (tx: Tx) => Promise<T>): Promise<T> {
  const claims = JSON.stringify({ sub: actorId(actor), role: "app_user" });
  // Read by the column default of app.audit_log.impersonator_user_id; empty means nobody.
  const impersonatorId = typeof actor === "string" ? "" : (actor.impersonator?.id ?? "");
  return (await service().begin(async (tx) => {
    await tx`select set_config('request.jwt.claims', ${claims}, true), set_config('app.impersonator_id', ${impersonatorId}, true)`;
    await tx`set local role app_user`;
    return fn(tx);
  })) as T;
}
```

- [ ] **Step 5: Write the stamp in `writeAudit()`**

In `src/server/audit.ts`, replace:

```ts
type AuditContext = { ipHash: string | null; via?: AuditVia };
```

with:

```ts
/**
 * Request metadata recorded on every entry written inside withAuditContext(). Set
 * `impersonatorUserId` when an admin is signed in as the actor, so that entries written on the
 * service connection record the admin too (withUser() records them on its own).
 */
export type AuditContext = { ipHash: string | null; via?: AuditVia; impersonatorUserId?: string | null };
```

Replace the body of `writeAudit`:

```ts
export async function writeAudit(db: Db, e: AuditEntry): Promise<void> {
  const store = context.getStore();
  const ipHash = e.ipHash ?? store?.ipHash ?? null;
  const via = e.via ?? store?.via ?? (e.actorUserId ? "web" : "system");
  const before = e.before === undefined || e.before === null ? null : redactSecrets(e.before);
  const after = e.after === undefined || e.after === null ? null : redactSecrets(e.after);
  await db`
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, before, after, ip_hash, via)
    values (${e.actorUserId}, ${e.action}, ${e.entityType}, ${e.entityId ?? null},
            ${before === null ? null : db.json(before as never)},
            ${after === null ? null : db.json(after as never)},
            ${ipHash}, ${via})
  `;
}
```

with:

```ts
export async function writeAudit(db: Db, e: AuditEntry): Promise<void> {
  const store = context.getStore();
  const ipHash = e.ipHash ?? store?.ipHash ?? null;
  const via = e.via ?? store?.via ?? (e.actorUserId ? "web" : "system");
  const before = e.before === undefined || e.before === null ? null : redactSecrets(e.before);
  const after = e.after === undefined || e.after === null ? null : redactSecrets(e.after);
  // An admin signed in as the actor: from the audit context (service-connection writes) or
  // from app.impersonator_id, which withUser() sets for its transaction.
  const impersonator = store?.impersonatorUserId ?? null;
  await db`
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, before, after, ip_hash, via, impersonator_user_id)
    values (${e.actorUserId}, ${e.action}, ${e.entityType}, ${e.entityId ?? null},
            ${before === null ? null : db.json(before as never)},
            ${after === null ? null : db.json(after as never)},
            ${ipHash}, ${via},
            coalesce(${impersonator}::uuid, nullif(current_setting('app.impersonator_id', true), '')::uuid))
  `;
}
```

- [ ] **Step 6: Let `audited()` carry the impersonator**

In `src/server/ui/admin.ts`, replace:

```ts
/**
 * Runs a call into a back-end admin module with the request's ip hash attached to every
 * audit entry it writes. The modules authorize and audit; actions only parse form input,
 * delegate here and turn known errors into form messages.
 */
export async function audited<T>(fn: () => Promise<T>): Promise<T> {
  return withAuditContext({ ipHash: await requestIpHash() }, fn);
}
```

with:

```ts
/**
 * Runs a call into a back-end module with the request's ip hash attached to every audit entry
 * it writes. The modules authorize and audit; actions only parse form input, delegate here and
 * turn known errors into form messages. Pass the signed-in user as `actor` so that entries
 * written on the service connection also record an admin who is signed in as them
 * (withUser() records that on its own).
 */
export async function audited<T>(fn: () => Promise<T>, actor?: { impersonator?: { id: string } | null }): Promise<T> {
  return withAuditContext({ ipHash: await requestIpHash(), impersonatorUserId: actor?.impersonator?.id ?? null }, fn);
}
```

- [ ] **Step 7: Run the test to verify it passes**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: PASS, `Tests  3 passed (3)`.

- [ ] **Step 8: Run the audit and RLS suites**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/audit-history.test.ts tests/integration/audit-settings.test.ts tests/integration/rls.test.ts`
Expected: PASS, 0 failed (`rls.test.ts` confirms `app.impersonations` has row-level security).

- [ ] **Step 9: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 10: Commit**

```bash
git add supabase/migrations/20261203120000_impersonation.sql src/server/db/client.ts src/server/audit.ts src/server/ui/admin.ts tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Record the admin signed in as a user on every audit entry

Add app.impersonations and app.audit_log.impersonator_user_id. withUser() accepts the
signed-in user and sets app.impersonator_id for its transaction, which the column default
records; writeAudit() also takes the admin from the audit context for service writes.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 2: Pure rules for "Sign in as"

**Files:**
- Create: `src/lib/impersonation.ts`
- Test: `tests/unit/impersonation.test.ts` (create)

**Interfaces:**
- Consumes: `ROLE_LABEL`, `type Role` from `@/lib/permissions`.
- Produces (all from `@/lib/impersonation`):
  - `IMPERSONATION_MINUTES = 60`
  - `IMPERSONATION_BLOCKED = "Not available while signed in as someone else."`
  - `type StartRefusal = "not_admin" | "already_impersonating" | "target_not_found" | "target_inactive" | "target_is_admin" | "self"`
  - `START_REFUSAL_MESSAGE: Record<StartRefusal, string>`
  - `canBeImpersonated(target: { role: Role; isActive: boolean }): boolean`
  - `impersonationRefusal(starter: { id: string; role: Role; impersonator: unknown }, target: { id: string; role: Role; isActive: boolean } | null): StartRefusal | null`
  - `minutesLeft(expiresAt: Date, now: Date): number`
  - `impersonationBannerText(target: { name: string; role: Role }, minutes: number): string`

- [ ] **Step 1: Write the failing test**

Create `tests/unit/impersonation.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { canBeImpersonated, impersonationBannerText, impersonationRefusal, minutesLeft } from "@/lib/impersonation";

const admin = { id: "a", role: "admin" as const, impersonator: null };
const target = (over: Partial<{ id: string; role: "user" | "manager" | "admin"; isActive: boolean }> = {}) => ({
  id: "t",
  role: "user" as "user" | "manager" | "admin",
  isActive: true,
  ...over,
});

describe("impersonationRefusal", () => {
  it("allows an admin to sign in as an active agent or manager", () => {
    expect(impersonationRefusal(admin, target())).toBeNull();
    expect(impersonationRefusal(admin, target({ role: "manager" }))).toBeNull();
  });

  it("refuses a nested start, non-admins, unknown users, oneself, admins and deactivated users", () => {
    expect(impersonationRefusal({ ...admin, impersonator: { id: "x" } }, target())).toBe("already_impersonating");
    expect(impersonationRefusal({ ...admin, role: "manager" }, target())).toBe("not_admin");
    expect(impersonationRefusal({ ...admin, role: "user" }, target())).toBe("not_admin");
    expect(impersonationRefusal(admin, null)).toBe("target_not_found");
    expect(impersonationRefusal(admin, target({ id: "a", role: "admin" }))).toBe("self");
    expect(impersonationRefusal(admin, target({ role: "admin" }))).toBe("target_is_admin");
    expect(impersonationRefusal(admin, target({ role: "admin", isActive: false }))).toBe("target_is_admin");
    expect(impersonationRefusal(admin, target({ isActive: false }))).toBe("target_inactive");
    expect(impersonationRefusal(admin, target({ role: "manager", isActive: false }))).toBe("target_inactive");
  });

  it("agrees with canBeImpersonated for every role and state", () => {
    for (const role of ["user", "manager", "admin"] as const) {
      for (const isActive of [true, false]) {
        expect(impersonationRefusal(admin, target({ role, isActive })) === null).toBe(canBeImpersonated({ role, isActive }));
      }
    }
  });
});

describe("minutesLeft", () => {
  const now = new Date("2026-12-03T15:00:00Z");
  it("rounds up to whole minutes and never goes below zero", () => {
    expect(minutesLeft(new Date("2026-12-03T16:00:00Z"), now)).toBe(60);
    expect(minutesLeft(new Date("2026-12-03T15:59:59.500Z"), now)).toBe(60);
    expect(minutesLeft(new Date("2026-12-03T15:00:30Z"), now)).toBe(1);
    expect(minutesLeft(new Date("2026-12-03T15:00:00Z"), now)).toBe(0);
    expect(minutesLeft(new Date("2026-12-03T14:00:00Z"), now)).toBe(0);
  });
});

describe("impersonationBannerText", () => {
  it("names the person, their role label and the minutes left", () => {
    expect(impersonationBannerText({ name: "Ana Lopez", role: "user" }, 42)).toBe(
      "You're signed in as Ana Lopez (Agent). Changes are recorded under your name. 42 min left.",
    );
    expect(impersonationBannerText({ name: "Max Manager", role: "manager" }, 1)).toBe(
      "You're signed in as Max Manager (Manager). Changes are recorded under your name. 1 min left.",
    );
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm test:unit tests/unit/impersonation.test.ts`
Expected: FAIL with `Failed to resolve import "@/lib/impersonation"`.

- [ ] **Step 3: Write the module**

Create `src/lib/impersonation.ts`:

```ts
import { ROLE_LABEL, type Role } from "@/lib/permissions";

/**
 * Admin "Sign in as": rules shared by the server and the UI. See
 * docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md.
 */

/** Hard limit of one "Sign in as". There is no renewal. */
export const IMPERSONATION_MINUTES = 60;

/** Shown wherever an action is not available while an admin is signed in as someone else. */
export const IMPERSONATION_BLOCKED = "Not available while signed in as someone else.";

/** Why a "Sign in as" was refused. */
export type StartRefusal = "not_admin" | "already_impersonating" | "target_not_found" | "target_inactive" | "target_is_admin" | "self";

export const START_REFUSAL_MESSAGE: Record<StartRefusal, string> = {
  not_admin: "Only admins can sign in as someone else.",
  already_impersonating: "Return to admin before signing in as someone else.",
  target_not_found: "User not found.",
  target_inactive: "Deactivated users cannot be signed in as.",
  target_is_admin: "Admins cannot be signed in as.",
  self: "You cannot sign in as yourself.",
};

/** True for the users an admin may sign in as: active agents and managers. */
export function canBeImpersonated(target: { role: Role; isActive: boolean }): boolean {
  return target.isActive && (target.role === "user" || target.role === "manager");
}

/**
 * Why `starter` may not sign in as `target`, or null when allowed. `starter.impersonator` is
 * set when the request is already signed in as someone else.
 */
export function impersonationRefusal(
  starter: { id: string; role: Role; impersonator: unknown },
  target: { id: string; role: Role; isActive: boolean } | null,
): StartRefusal | null {
  if (starter.impersonator) return "already_impersonating";
  if (starter.role !== "admin") return "not_admin";
  if (!target) return "target_not_found";
  if (target.id === starter.id) return "self";
  if (target.role === "admin") return "target_is_admin";
  if (!target.isActive) return "target_inactive";
  return null;
}

/** Whole minutes left before `expiresAt`, rounded up, never negative. */
export function minutesLeft(expiresAt: Date, now: Date): number {
  return Math.max(0, Math.ceil((expiresAt.getTime() - now.getTime()) / 60_000));
}

/** The banner text shown on every internal page while an admin is signed in as someone else. */
export function impersonationBannerText(target: { name: string; role: Role }, minutes: number): string {
  return `You're signed in as ${target.name} (${ROLE_LABEL[target.role]}). Changes are recorded under your name. ${minutes} min left.`;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm test:unit tests/unit/impersonation.test.ts`
Expected: PASS, `Tests  5 passed (5)`.

- [ ] **Step 5: Commit**

```bash
git add src/lib/impersonation.ts tests/unit/impersonation.test.ts
git commit -F - <<'EOF'
Add the eligibility and banner rules for Sign in as

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 3: Impersonation records and the effective user

**Files:**
- Create: `src/server/auth/cookies.ts`
- Create: `src/server/auth/impersonation.ts`
- Modify: `src/server/auth/session.ts` (replace the whole file)
- Modify (`SessionUser` literals gain `impersonator: null`): `tests/integration/home-routing.test.ts:58,541`, `tests/integration/integration-settings.test.ts:45`, `tests/integration/sms-readiness.test.ts:106,110`, `tests/integration/audit-settings.test.ts:47`, `tests/integration/webhooks.test.ts:57`, `tests/integration/salesforce-partner-extras.test.ts:74`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `withUser`, `DbActor` (Task 1); `IMPERSONATION_MINUTES`, `IMPERSONATION_BLOCKED`, `impersonationRefusal`, `StartRefusal` (Task 2).
- Produces:
  - `@/server/auth/cookies`: `sessionCookieName(): string`, `impersonationCookieName(): string`.
  - `@/server/auth/impersonation`:
    - `startImpersonation(admin: { id: string; role: Role; impersonator: unknown }, targetUserId: string): Promise<StartResult>` where `StartResult = { ok: true; targetUserId: string; expiresAt: Date } | { ok: false; reason: StartRefusal }`
    - `currentImpersonation(): Promise<ActiveImpersonation | null>` where `ActiveImpersonation = { id: string; adminUserId: string; adminName: string; targetUserId: string; expiresAt: Date }`
    - `endImpersonation(reason: "returned" | "signed_out"): Promise<boolean>`
    - `closeExpiredImpersonations(tx: Tx, opts?: { adminSessionId?: string }): Promise<number>`
  - `@/server/auth/session`: `SessionUser.impersonator: { id: string; name: string; expiresAt: Date } | null`; `class ImpersonationBlockedError`; `assertNotImpersonating(user: Pick<SessionUser, "impersonator">): void`; `requireRealUser(): Promise<SessionUser>`; existing exports unchanged except `SESSION_COOKIE`, which moves to `@/server/auth/cookies`.
  - Test helpers: `SESSION`, `IMPERSONATION`, `IDLE`, `form()`, `signIn()`, `impersonate()`, `rows()`, `auditOf()`, `eventTypeFor()`, `bookingFor()`.

- [ ] **Step 1: Add the test helpers**

In `tests/integration/impersonation.test.ts`, below `import { withUser, type Sql } from "@/server/db/client";` add:

```ts
import { sha256Hex } from "@/server/crypto/random";
import type { ActionState } from "@/lib/form-state";
```

Below `const { writeAudit, withAuditContext } = await import("@/server/audit");` add:

```ts
const { startImpersonation, currentImpersonation, endImpersonation } = await import("@/server/auth/impersonation");
const { getSessionUser, requireAdmin } = await import("@/server/auth/session");
const { setRoleAction } = await import("@/app/(app)/admin/_actions/users");

/** Development cookie names (tests do not run with NODE_ENV=production). */
const SESSION = "btc_session";
const IMPERSONATION = "btc_impersonation";
const IDLE: ActionState = { status: "idle" };
```

Below the `stamps()` function add:

```ts
function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return fd;
}

/** Signs the user in for the session code: a session row and its cookie. Returns the raw token. */
async function signIn(userId: string): Promise<string> {
  const token = `session-${userId}-${Math.random().toString(36).slice(2)}`;
  await sql`insert into app.sessions (id, user_id, expires_at) values (${sha256Hex(token)}, ${userId}, now() + interval '1 day')`;
  jar.values.set(SESSION, token);
  return token;
}

/** Signs the admin in and starts signing them in as the target. Returns the admin's session token. */
async function impersonate(adminId: string, targetId: string): Promise<string> {
  const token = await signIn(adminId);
  const res = await startImpersonation((await getSessionUser())!, targetId);
  expect(res.ok).toBe(true);
  return token;
}

/** app.impersonations, oldest first. */
async function rows() {
  return sql<{ admin_user_id: string; target_user_id: string; end_reason: string | null; ended: boolean }[]>`
    select admin_user_id, target_user_id, end_reason, ended_at is not null as ended from app.impersonations order by started_at
  `;
}

/** Entries with this action, oldest first. */
async function auditOf(action: string) {
  return sql<{ actor_user_id: string | null; entity_id: string | null; after: Record<string, unknown> | null; via: string | null; impersonator_user_id: string | null }[]>`
    select actor_user_id, entity_id, after, via, impersonator_user_id from app.audit_log where action = ${action} order by created_at
  `;
}

/** A personal event type owned by the user. */
async function eventTypeFor(ownerId: string): Promise<string> {
  const [et] = await sql<{ id: string }[]>`
    insert into app.event_types (owner_user_id, slug, name) values (${ownerId}, ${`e-${Math.random().toString(36).slice(2, 8)}`}, 'Intro') returning id
  `;
  return et.id;
}

/** A confirmed booking three days ahead on the event type, hosted by the user. */
async function bookingFor(hostId: string, eventTypeId: string): Promise<string> {
  const [b] = await sql<{ id: string }[]>`
    insert into app.bookings (event_type_id, status, start_at, end_at, invitee_name, invitee_email, invitee_timezone, location_type, manage_token_hash)
    values (${eventTypeId}, 'confirmed', now() + interval '3 days', now() + interval '3 days 30 minutes',
            'Ivy Invitee', 'ivy@example.com', 'UTC', 'teams', ${`h-${Math.random()}`})
    returning id
  `;
  await sql`insert into app.booking_hosts (booking_id, user_id, blocked_range)
            values (${b.id}, ${hostId}, tstzrange(now() + interval '3 days', now() + interval '3 days 30 minutes'))`;
  return b.id;
}
```

- [ ] **Step 2: Write the failing tests**

Append to `tests/integration/impersonation.test.ts`:

```ts
describe("starting", () => {
  it("signs an admin in as an agent: a 60-minute row bound to the admin's session, an httpOnly cookie and an audit entry", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const session = await signIn(admin.id);
    const res = await startImpersonation((await getSessionUser())!, agent.id);
    if (!res.ok) throw new Error(res.reason);
    expect(res.targetUserId).toBe(agent.id);

    const cookie = jar.set.find((c) => c.name === IMPERSONATION)!;
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie.options).toEqual({ httpOnly: true, secure: false, sameSite: "lax", path: "/", maxAge: 3600 });
    // The admin's own session cookie is untouched.
    expect(jar.values.get(SESSION)).toBe(session);

    const [row] = await sql<{ id: string; admin_user_id: string; admin_session_id: string; target_user_id: string; minutes: number; ip_hash: string; user_agent: string }[]>`
      select id, admin_user_id, admin_session_id, target_user_id,
             extract(epoch from expires_at - started_at)::int / 60 as minutes, ip_hash, user_agent
      from app.impersonations
    `;
    expect(row).toMatchObject({
      id: sha256Hex(cookie.value),
      admin_user_id: admin.id,
      admin_session_id: sha256Hex(session),
      target_user_id: agent.id,
      minutes: 60,
      user_agent: "vitest-browser",
    });
    expect(row.ip_hash).toMatch(/^[0-9a-f]{32}$/);

    const [entry] = await auditOf("user.impersonate_start");
    expect(entry).toMatchObject({ actor_user_id: admin.id, entity_id: agent.id, via: "web", impersonator_user_id: null, after: { targetRole: "user" } });
    expect(entry.after!.expiresAt).toBe(res.expiresAt.toISOString());
  });

  it("allows a manager as the target", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    await impersonate(admin.id, manager.id);
    expect((await auditOf("user.impersonate_start"))[0].after).toMatchObject({ targetRole: "manager" });
  });

  it("refuses admins, deactivated users, oneself, unknown ids, non-admins, a request without its session and a nested start", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const otherAdmin = await makeUser(sql, { role: "admin" });
    const manager = await makeUser(sql, { role: "manager" });
    const agent = await makeUser(sql);
    const gone = await makeUser(sql);
    await sql`update app.users set is_active = false where id = ${gone.id}`;

    await signIn(admin.id);
    const me = (await getSessionUser())!;
    expect(await startImpersonation(me, otherAdmin.id)).toEqual({ ok: false, reason: "target_is_admin" });
    expect(await startImpersonation(me, gone.id)).toEqual({ ok: false, reason: "target_inactive" });
    expect(await startImpersonation(me, admin.id)).toEqual({ ok: false, reason: "self" });
    expect(await startImpersonation(me, "00000000-0000-4000-8000-000000000000")).toEqual({ ok: false, reason: "target_not_found" });
    expect(await startImpersonation(me, "not-a-uuid")).toEqual({ ok: false, reason: "target_not_found" });

    // The role is checked on the request's own session, not only on the object passed in.
    jar.values.delete(SESSION);
    expect(await startImpersonation(me, agent.id)).toEqual({ ok: false, reason: "not_admin" });

    await signIn(manager.id);
    expect(await startImpersonation((await getSessionUser())!, agent.id)).toEqual({ ok: false, reason: "not_admin" });
    expect(await rows()).toEqual([]);
    expect(jar.set.filter((c) => c.name === IMPERSONATION)).toEqual([]);

    // Nested: while signed in as the agent, another start is refused.
    await impersonate(admin.id, agent.id);
    const asAgent = (await getSessionUser())!;
    expect(asAgent.impersonator?.id).toBe(admin.id);
    expect(await startImpersonation(asAgent, manager.id)).toEqual({ ok: false, reason: "already_impersonating" });
    expect(await rows()).toHaveLength(1);
  });

  it("ends an open impersonation of the same session as 'replaced', with an end entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const first = await makeUser(sql);
    const second = await makeUser(sql);
    await impersonate(admin.id, first.id);
    // The browser lost the cookie, so the request is the admin again.
    jar.values.delete(IMPERSONATION);
    const me = (await getSessionUser())!;
    expect(me.impersonator).toBeNull();
    expect((await startImpersonation(me, second.id)).ok).toBe(true);
    expect(await rows()).toEqual([
      { admin_user_id: admin.id, target_user_id: first.id, end_reason: "replaced", ended: true },
      { admin_user_id: admin.id, target_user_id: second.id, end_reason: null, ended: false },
    ]);
    expect((await auditOf("user.impersonate_end")).map((e) => [e.entity_id, e.after!.reason])).toEqual([[first.id, "replaced"]]);
  });
});

describe("effective user", () => {
  it("returns the person with the impersonator set; row-level security shows only their rows", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const other = await makeUser(sql, { name: "Olga Other" });
    const mine = await eventTypeFor(agent.id);
    const theirs = await eventTypeFor(other.id);
    const myBooking = await bookingFor(agent.id, mine);
    await bookingFor(other.id, theirs);
    await impersonate(admin.id, agent.id);

    const user = (await getSessionUser())!;
    expect(user).toMatchObject({ id: agent.id, name: "Al Agent", role: "user", impersonator: { id: admin.id, name: "Ada Admin" } });
    expect(user.impersonator!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 59 * 60_000);

    const seen = await withUser(user, async (tx) => ({
      eventTypes: (await tx<{ id: string }[]>`select id from app.event_types`).map((r) => r.id),
      bookings: (await tx<{ id: string }[]>`select id from app.bookings`).map((r) => r.id),
    }));
    expect(seen).toEqual({ eventTypes: [mine], bookings: [myBooking] });
  });

  it("refuses admin pages and actions, because the effective user is never an admin", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(requireAdmin()).rejects.toThrow("redirect:/dashboard?error=forbidden");
    await expect(setRoleAction(IDLE, form({ userId: agent.id, role: "admin" }))).rejects.toThrow("redirect:/dashboard?error=forbidden");
    const [row] = await sql<{ role: string }[]>`select role from app.users where id = ${agent.id}`;
    expect(row.role).toBe("user");
  });
});

describe("ending", () => {
  it("ignores an expired row, ends it once as 'expired' and makes the request the admin again", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await rows()).toEqual([{ admin_user_id: admin.id, target_user_id: agent.id, end_reason: "expired", ended: true }]);
    expect(await auditOf("user.impersonate_end")).toEqual([
      { actor_user_id: admin.id, entity_id: agent.id, after: { reason: "expired", durationSeconds: 3600 }, via: "web", impersonator_user_id: null },
    ]);
  });

  const changes: [string, (ids: { admin: string; agent: string }) => Promise<unknown>][] = [
    ["the person is deactivated", (ids) => sql`update app.users set is_active = false where id = ${ids.agent}`],
    ["the person becomes an admin", (ids) => sql`update app.users set role = 'admin' where id = ${ids.agent}`],
    ["the admin is demoted", (ids) => sql`update app.users set role = 'manager' where id = ${ids.admin}`],
  ];
  for (const [when, change] of changes) {
    it(`ignores the row and ends it as 'invalid', without an entry, when ${when}`, async () => {
      const admin = await makeUser(sql, { role: "admin" });
      const agent = await makeUser(sql);
      await impersonate(admin.id, agent.id);
      await change({ admin: admin.id, agent: agent.id });
      expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
      expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
      expect(await auditOf("user.impersonate_end")).toEqual([]);
    });
  }

  it("ignores the row when the admin is deactivated; the admin's own session fails too", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.users set is_active = false where id = ${admin.id}`;
    expect(await getSessionUser()).toBeNull();
    expect(await currentImpersonation()).toBeNull();
    expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
  });

  it("ignores a copied impersonation cookie presented with another session", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const other = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    // Another browser: its own session cookie and the copied impersonation cookie.
    await signIn(other.id);
    expect(await getSessionUser()).toMatchObject({ id: other.id, impersonator: null });
    expect((await rows())[0]).toMatchObject({ end_reason: "invalid", ended: true });
  });

  it("endImpersonation ends the row as 'returned', writes the end entry, deletes the cookie and is idempotent", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    expect(await endImpersonation("returned")).toBe(true);
    expect(jar.deleted).toContain(IMPERSONATION);
    expect(jar.values.has(IMPERSONATION)).toBe(false);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect(await endImpersonation("returned")).toBe(false);
    const ends = await auditOf("user.impersonate_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ actor_user_id: admin.id, entity_id: agent.id, via: "web", after: { reason: "returned" } });
    expect(ends[0].after!.durationSeconds).toEqual(expect.any(Number));
    expect((await rows())[0]).toMatchObject({ end_reason: "returned", ended: true });
  });
});
```

- [ ] **Step 3: Run the tests to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL; the file does not load: `Failed to load url @/server/auth/impersonation` (or `Cannot find module`).

- [ ] **Step 4: Add the cookie names**

Create `src/server/auth/cookies.ts`:

```ts
import "server-only";

/**
 * Cookie names. __Host- cookies require Secure, which browsers reject on plain
 * http://localhost, so development uses the same names without the prefix.
 */
export const SESSION_COOKIE = "__Host-btc_session";
export const IMPERSONATION_COOKIE = "__Host-btc_impersonation";

function production(): boolean {
  return process.env.NODE_ENV === "production";
}

export function sessionCookieName(): string {
  return production() ? SESSION_COOKIE : "btc_session";
}

export function impersonationCookieName(): string {
  return production() ? IMPERSONATION_COOKIE : "btc_impersonation";
}
```

- [ ] **Step 5: Write the impersonation module**

Create `src/server/auth/impersonation.ts`:

```ts
import "server-only";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import { service, serviceTx, type Tx } from "@/server/db/client";
import { writeAudit } from "@/server/audit";
import { randomToken, sha256Hex } from "@/server/crypto/random";
import { hashIp } from "@/server/http/ip";
import { impersonationCookieName, sessionCookieName } from "@/server/auth/cookies";
import { IMPERSONATION_MINUTES, impersonationRefusal, type StartRefusal } from "@/lib/impersonation";
import type { Role } from "@/lib/permissions";

/**
 * Admin "Sign in as". A row in app.impersonations, bound to the admin's own session, makes
 * getSessionUser() return the target user for up to 60 minutes. The admin's session cookie and
 * session row are never changed. The impersonation cookie holds a random token whose SHA-256
 * hex is the row id. Every write uses the service connection; start and end are audited as the
 * admin. The user is not notified (spec D3).
 */

export type StartResult = { ok: true; targetUserId: string; expiresAt: Date } | { ok: false; reason: StartRefusal };

export type ActiveImpersonation = { id: string; adminUserId: string; adminName: string; targetUserId: string; expiresAt: Date };

type EndReason = "returned" | "signed_out" | "expired" | "replaced";

type EndedRow = { admin_user_id: string; target_user_id: string; duration_seconds: number };

/** A raw token from a cookie, or null when it is missing or implausibly long. */
function readToken(value: string | undefined): string | null {
  return value && value.length <= 100 ? value : null;
}

async function auditEnd(tx: Tx, row: EndedRow, reason: EndReason): Promise<void> {
  await writeAudit(tx, {
    actorUserId: row.admin_user_id,
    action: "user.impersonate_end",
    entityType: "user",
    entityId: row.target_user_id,
    after: { reason, durationSeconds: row.duration_seconds },
    via: "web",
  });
}

/**
 * Starts signing `admin` in as `targetUserId` for 60 minutes. The request must carry the
 * admin's own valid session; the target must be an active agent or manager other than the
 * admin. In one transaction it closes expired rows of the session, ends any other open row of
 * the session ('replaced'), inserts the new row and writes user.impersonate_start. Then it sets
 * the impersonation cookie. Call only from a server action or route handler.
 */
export async function startImpersonation(admin: { id: string; role: Role; impersonator: unknown }, targetUserId: string): Promise<StartResult> {
  const sql = service();
  const [found] = z.string().uuid().safeParse(targetUserId).success
    ? await sql<{ id: string; role: Role; is_active: boolean }[]>`select id, role, is_active from app.users where id = ${targetUserId}`
    : [];
  const target = found ? { id: found.id, role: found.role, isActive: found.is_active } : null;
  const refusal = impersonationRefusal(admin, target);
  if (refusal || !target) return { ok: false, reason: refusal ?? "target_not_found" };

  const jar = await cookies();
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  const sessionId = sessionToken ? sha256Hex(sessionToken) : null;
  const [session] = sessionId
    ? await sql`select 1 from app.sessions where id = ${sessionId} and user_id = ${admin.id} and expires_at > now()`
    : [];
  if (!session || !sessionId) return { ok: false, reason: "not_admin" };

  const h = await headers();
  const ipHash = hashIp(h);
  const userAgent = (h.get("user-agent") ?? "").slice(0, 300);
  const token = randomToken(32);
  const expiresAt = await serviceTx(async (tx) => {
    await closeExpiredImpersonations(tx, { adminSessionId: sessionId });
    const replaced = await tx<EndedRow[]>`
      update app.impersonations set ended_at = now(), end_reason = 'replaced'
      where admin_session_id = ${sessionId} and ended_at is null
      returning admin_user_id, target_user_id,
                extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
    `;
    for (const r of replaced) await auditEnd(tx, r, "replaced");
    const [row] = await tx<{ expires_at: Date }[]>`
      insert into app.impersonations (id, admin_user_id, admin_session_id, target_user_id, expires_at, ip_hash, user_agent)
      values (${sha256Hex(token)}, ${admin.id}, ${sessionId}, ${target.id},
              now() + make_interval(mins => ${IMPERSONATION_MINUTES}), ${ipHash}, ${userAgent})
      returning expires_at
    `;
    await writeAudit(tx, {
      actorUserId: admin.id,
      action: "user.impersonate_start",
      entityType: "user",
      entityId: target.id,
      after: { targetRole: target.role, expiresAt: row.expires_at.toISOString() },
      ipHash,
      via: "web",
    });
    return row.expires_at;
  });

  jar.set(impersonationCookieName(), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: IMPERSONATION_MINUTES * 60,
  });
  return { ok: true, targetUserId: target.id, expiresAt };
}

/**
 * The impersonation this request is signed in with, or null. A row counts only while it is
 * open and unexpired, its session is this request's own valid session, the admin is still an
 * active admin and the target still an active agent or manager. An expired row is ended once
 * ('expired', with a user.impersonate_end entry); any other invalid row is ended as 'invalid'
 * without an entry. Never sets cookies, because it runs in server components: a stale cookie is
 * ignored until endImpersonation() or the next start replaces it.
 */
export async function currentImpersonation(): Promise<ActiveImpersonation | null> {
  const jar = await cookies();
  const token = readToken(jar.get(impersonationCookieName())?.value);
  if (!token) return null;
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  const sql = service();
  const [row] = await sql<
    {
      id: string;
      admin_user_id: string;
      admin_name: string;
      admin_session_id: string;
      target_user_id: string;
      expires_at: Date;
      expired: boolean;
      admin_ok: boolean;
      target_ok: boolean;
      session_ok: boolean;
    }[]
  >`
    select i.id, i.admin_user_id, a.name as admin_name, i.admin_session_id, i.target_user_id, i.expires_at,
           i.expires_at <= now() as expired,
           (a.is_active and a.role = 'admin') as admin_ok,
           (t.is_active and t.role in ('user', 'manager')) as target_ok,
           exists (
             select 1 from app.sessions s
             where s.id = i.admin_session_id and s.user_id = i.admin_user_id and s.expires_at > now()
           ) as session_ok
    from app.impersonations i
    join app.users a on a.id = i.admin_user_id
    join app.users t on t.id = i.target_user_id
    where i.id = ${sha256Hex(token)} and i.ended_at is null
  `;
  if (!row) return null;
  if (row.expired) {
    await endById(row.id, "expired");
    return null;
  }
  const sameSession = sessionToken !== null && sha256Hex(sessionToken) === row.admin_session_id;
  if (!sameSession || !row.session_ok || !row.admin_ok || !row.target_ok) {
    await sql`update app.impersonations set ended_at = now(), end_reason = 'invalid' where id = ${row.id} and ended_at is null`;
    return null;
  }
  return { id: row.id, adminUserId: row.admin_user_id, adminName: row.admin_name, targetUserId: row.target_user_id, expiresAt: row.expires_at };
}

/**
 * Ends the request's impersonation ('returned' from the banner, 'signed_out' from sign-out),
 * writes user.impersonate_end and deletes the cookie. Only the session that started it can end
 * it. Idempotent: returns false when nothing was open. Call only from a server action or route
 * handler.
 */
export async function endImpersonation(reason: "returned" | "signed_out"): Promise<boolean> {
  const jar = await cookies();
  const token = readToken(jar.get(impersonationCookieName())?.value);
  const sessionToken = readToken(jar.get(sessionCookieName())?.value);
  jar.delete(impersonationCookieName());
  if (!token || !sessionToken) return false;
  return endById(sha256Hex(token), reason, sha256Hex(sessionToken));
}

/**
 * Ends every open impersonation past its expiry ('expired', one user.impersonate_end each).
 * The cookie expires with the row, so a browser usually drops it before any request sees the
 * expired row; this closes those rows. Called by the daily maintenance cron, by sign-out and
 * before a new start. `adminSessionId` limits it to one session.
 */
export async function closeExpiredImpersonations(tx: Tx, opts: { adminSessionId?: string } = {}): Promise<number> {
  const ended = await tx<EndedRow[]>`
    update app.impersonations set ended_at = now(), end_reason = 'expired'
    where ended_at is null and expires_at <= now()
      ${opts.adminSessionId ? tx`and admin_session_id = ${opts.adminSessionId}` : tx``}
    returning admin_user_id, target_user_id,
              extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
  `;
  for (const r of ended) await auditEnd(tx, r, "expired");
  return ended.length;
}

/** Ends one open row with `reason` and writes user.impersonate_end. False when nothing was open. */
async function endById(id: string, reason: EndReason, adminSessionId?: string): Promise<boolean> {
  return serviceTx(async (tx) => {
    const [row] = await tx<EndedRow[]>`
      update app.impersonations set ended_at = now(), end_reason = ${reason}
      where id = ${id} and ended_at is null
        ${adminSessionId ? tx`and admin_session_id = ${adminSessionId}` : tx``}
      returning admin_user_id, target_user_id,
                extract(epoch from least(now(), expires_at) - started_at)::int as duration_seconds
    `;
    if (!row) return false;
    await auditEnd(tx, row, reason);
    return true;
  });
}
```

- [ ] **Step 6: Return the effective user from the session module**

Replace the whole of `src/server/auth/session.ts` with:

```ts
import "server-only";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { service, type Db } from "@/server/db/client";
import { randomToken, sha256Hex } from "@/server/crypto/random";
import { hashIp } from "@/server/http/ip";
import { can, type Capability, type Role } from "@/lib/permissions";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { loginUrl, REQUEST_PATH_HEADER } from "@/server/auth/request-path";
import { sessionCookieName } from "@/server/auth/cookies";
import { currentImpersonation } from "@/server/auth/impersonation";

export const SESSION_TTL_DAYS = 14;

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  slug: string;
  role: Role;
  timezone: string;
  languages: string[];
  photoUrl: string | null;
  calendarStatus: "healthy" | "broken" | "disconnected" | null;
  /**
   * The admin who is signed in as this user ("Sign in as") and when that ends. Null otherwise,
   * and always null for API and MCP token users.
   */
  impersonator: { id: string; name: string; expiresAt: Date } | null;
};

type UserRow = Omit<SessionUser, "photoUrl" | "calendarStatus" | "impersonator"> & {
  photo_url: string | null;
  calendar_status: SessionUser["calendarStatus"];
};

function toSessionUser(row: UserRow): SessionUser {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    slug: row.slug,
    role: row.role,
    timezone: row.timezone,
    languages: row.languages,
    photoUrl: row.photo_url,
    calendarStatus: row.calendar_status,
    impersonator: null,
  };
}

export async function createSession(db: Db, userId: string): Promise<string> {
  const token = randomToken(32);
  const h = await headers();
  await db`
    insert into app.sessions (id, user_id, expires_at, user_agent, ip_hash)
    values (${sha256Hex(token)}, ${userId}, now() + make_interval(days => ${SESSION_TTL_DAYS}),
            ${(h.get("user-agent") ?? "").slice(0, 300)}, ${hashIp(h)})
  `;
  const jar = await cookies();
  jar.set(sessionCookieName(), token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_TTL_DAYS * 86400,
  });
  return token;
}

export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (token) await service()`delete from app.sessions where id = ${sha256Hex(token)}`;
  jar.delete(sessionCookieName());
}

/**
 * Returns the signed-in user, or null. Sessions slide: last_seen_at updates at most every 5
 * minutes. While an admin is signed in as someone else (currentImpersonation()), returns that
 * user with `impersonator` set, so pages and actions see and change what that user can.
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (!token || token.length > 100) return null;
  const sql = service();
  const rows = await sql<(UserRow & { last_seen_at: Date })[]>`
    select u.id, u.email, u.name, u.slug, u.role, u.timezone, u.languages, u.photo_url,
           cc.status as calendar_status, s.last_seen_at
    from app.sessions s
    join app.users u on u.id = s.user_id and u.is_active
    left join app.calendar_connections cc on cc.user_id = u.id
    where s.id = ${sha256Hex(token)} and s.expires_at > now()
  `;
  const row = rows[0];
  if (!row) return null;
  if (Date.now() - new Date(row.last_seen_at).getTime() > 5 * 60_000) {
    await sql`update app.sessions set last_seen_at = now() where id = ${sha256Hex(token)}`;
  }
  const own = toSessionUser(row);
  const active = await currentImpersonation();
  if (!active || active.adminUserId !== own.id) return own;
  const target = await loadActiveUser(sql, active.targetUserId);
  if (!target) return own;
  return { ...target, impersonator: { id: own.id, name: own.name, expiresAt: active.expiresAt } };
}

/**
 * Returns the signed-in user, or redirects to sign-in. The sign-in link returns to the page
 * being requested (recorded by src/proxy.ts, checked by safeReturnTo), so deep links such as
 * reminder links to a booking survive sign-in.
 */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect(loginUrl((await headers()).get(REQUEST_PATH_HEADER)));
  return user;
}

/** Loads an active user by id in the SessionUser shape (used for API and MCP tokens). */
export async function loadActiveUser(db: Db, userId: string): Promise<SessionUser | null> {
  const [row] = await db<UserRow[]>`
    select u.id, u.email, u.name, u.slug, u.role, u.timezone, u.languages, u.photo_url, cc.status as calendar_status
    from app.users u
    left join app.calendar_connections cc on cc.user_id = u.id
    where u.id = ${userId} and u.is_active
  `;
  return row ? toSessionUser(row) : null;
}

/** Thrown by assertNotImpersonating(). The message is the hint the UI shows. */
export class ImpersonationBlockedError extends Error {
  constructor() {
    super(IMPERSONATION_BLOCKED);
    this.name = "ImpersonationBlockedError";
  }
}

/**
 * Refuses an action that is blocked while an admin is signed in as someone else: Outlook,
 * sign-in, API keys, connected apps and OAuth consent.
 */
export function assertNotImpersonating(user: Pick<SessionUser, "impersonator">): void {
  if (user.impersonator) throw new ImpersonationBlockedError();
}

/**
 * requireUser() for actions that are blocked while an admin is signed in as someone else. Such
 * a request is sent to /dashboard?error=impersonation_blocked.
 */
export async function requireRealUser(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.impersonator) redirect("/dashboard?error=impersonation_blocked");
  return user;
}

/** Requires a signed-in user whose role grants the capability. Signed-out visitors return here after sign-in. */
export async function requireCapability(capability: Capability): Promise<SessionUser> {
  const user = await requireUser();
  if (!can(user.role, capability)) redirect("/dashboard?error=forbidden");
  return user;
}

export async function requireAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.role !== "admin") redirect("/dashboard?error=forbidden");
  return user;
}
```

- [ ] **Step 7: Add `impersonator: null` to the `SessionUser` literals in other tests**

Run:

```bash
sed -i -E 's/calendarStatus: (null|"healthy") \}/calendarStatus: \1, impersonator: null }/g' \
  tests/integration/home-routing.test.ts tests/integration/integration-settings.test.ts \
  tests/integration/sms-readiness.test.ts tests/integration/audit-settings.test.ts \
  tests/integration/webhooks.test.ts tests/integration/salesforce-partner-extras.test.ts
grep -rn "calendarStatus:" tests | grep -vc "impersonator: null"
```

Expected: the last command prints `0` (every literal now has `impersonator: null`; 8 literals in 6 files changed).

- [ ] **Step 8: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: PASS, `Tests  16 passed (16)`.

- [ ] **Step 9: Run the suites that use the session code**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/auth-routes.test.ts tests/integration/offboarding.test.ts tests/integration/home-routing.test.ts tests/integration/sms-readiness.test.ts tests/integration/audit-settings.test.ts tests/integration/api-mcp.test.ts tests/integration/mcp-batch.test.ts`
Expected: PASS, 0 failed.

- [ ] **Step 10: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 11: Commit**

```bash
git add src/server/auth/cookies.ts src/server/auth/impersonation.ts src/server/auth/session.ts tests/integration
git commit -F - <<'EOF'
Return the signed-in-as user from the session for up to 60 minutes

startImpersonation() binds an app.impersonations row to the admin's own session and sets a
second httpOnly cookie. getSessionUser() returns the target with impersonator set while the
row is valid; expired rows end once with an audit entry and invalid rows are ignored.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 4: Web code passes the signed-in user to `withUser`

**Files:**
- Test: `tests/unit/with-user-actor.test.ts` (create)
- Modify: the 28 files listed in Inventory C (44 calls)
- Modify: `src/app/(app)/admin/(admin-only)/teams/[id]/slack/page.tsx:5,68-73,123`
- Modify: `src/app/(app)/admin/_actions/salesforce.ts:5,85-86,180`
- Modify: `src/server/sync/admin.ts:19` and its 10 `withUser(actor.id, ...)` calls
- Modify: `src/server/teams/branding.ts:22` and its 4 `withUser(actor.id, ...)` calls
- Modify: `src/server/booking/host-actions.ts:1-2,28-29,50-56`
- Modify: `src/app/(app)/bookings/_actions.ts:21`, `src/app/(app)/teams/_actions.ts:46,64,85`, `src/app/(app)/teams/[id]/branding/_actions.ts:50,67,80`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `withUser(actor: DbActor, ...)`, `actorId()`, `DbActor` (Task 1); `audited(fn, actor)` (Task 1); `SessionUser.impersonator` (Task 3); test helpers (Task 3).
- Produces:
  - `cancelBookingAsHost(actor: DbActor, bookingId: string, reason: string | null): Promise<HostCancelResult>` (string ids still accepted).
  - `Actor` in `@/server/sync/admin`: `{ id: string; role: "user" | "admin" | "manager"; impersonator?: { id: string } | null }`.
  - `BrandingActor` in `@/server/teams/branding`: `{ id: string; impersonator?: { id: string } | null }`.

- [ ] **Step 1: Write the failing static test**

Create `tests/unit/with-user-actor.test.ts`:

```ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Web code passes the signed-in user to withUser(), never a bare id, so that an admin who is
 * signed in as the user ("Sign in as") is recorded on every audit entry the request writes.
 */
const APP_DIR = join(__dirname, "../../src/app");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** The first argument of every withUser( call in `source`. */
function withUserFirstArguments(source: string): string[] {
  return [...source.matchAll(/\bwithUser\(\s*([^,()]+?)\s*,/g)].map((m) => m[1]);
}

/** A bare id: a property ending in .id, a variable named like userId, or a string literal. */
const BARE_ID = /(\.id|Id)$|^["'`]/;

describe("withUser() in src/app", () => {
  it("recognizes the forms it rejects", () => {
    expect(withUserFirstArguments("await withUser(user.id, (tx) => x); withUser(\n  userId,\n  fn)")).toEqual(["user.id", "userId"]);
    expect(["user.id", "viewer.id", "userId", "'abc'"].filter((a) => BARE_ID.test(a))).toHaveLength(4);
    expect(["user", "viewer", "admin", "actor"].filter((a) => BARE_ID.test(a))).toEqual([]);
  });

  it("is never called with a bare user id", () => {
    const offending: string[] = [];
    for (const file of sourceFiles(APP_DIR)) {
      for (const arg of withUserFirstArguments(readFileSync(file, "utf8"))) {
        if (BARE_ID.test(arg)) offending.push(`${relative(APP_DIR, file)}: withUser(${arg}, ...)`);
      }
    }
    expect(offending).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm test:unit tests/unit/with-user-actor.test.ts`
Expected: FAIL in "is never called with a bare user id"; the diff lists 44 entries such as `(app)/dashboard/page.tsx: withUser(user.id, ...)`.

- [ ] **Step 3: Pass the user object at the 42 `.id` call sites**

Run:

```bash
grep -rlE 'withUser\((user|viewer|admin)\.id,' src/app | xargs sed -i -E 's/withUser\((user|viewer|admin)\.id,/withUser(\1,/g'
grep -rnE 'withUser\((user|viewer|admin)\.id,' src/app | wc -l
```

Expected: `0`.

- [ ] **Step 4: Fix the two helpers that take a user id**

In `src/app/(app)/admin/(admin-only)/teams/[id]/slack/page.tsx`, replace:

```ts
import { requireAdmin } from "@/server/auth/session";
```

with:

```ts
import { requireAdmin, type SessionUser } from "@/server/auth/session";
```

Replace:

```ts
async function loadPreview(userId: string, channelConfigId: string): Promise<Preview> {
  try {
    const result = await previewChannel(userId, channelConfigId);
```

with:

```ts
async function loadPreview(user: SessionUser, channelConfigId: string): Promise<Preview> {
  try {
    const result = await previewChannel(user.id, channelConfigId);
```

Replace:

```ts
      ? await withUser(userId, (tx) => tx<{ id: string; name: string }[]>`
```

with:

```ts
      ? await withUser(user, (tx) => tx<{ id: string; name: string }[]>`
```

Replace:

```ts
  const previewData = preview ? await loadPreview(user.id, preview.id) : null;
```

with:

```ts
  const previewData = preview ? await loadPreview(user, preview.id) : null;
```

In `src/app/(app)/admin/_actions/salesforce.ts`, replace:

```ts
import { requireAdmin } from "@/server/auth/session";
```

with:

```ts
import { requireAdmin, type SessionUser } from "@/server/auth/session";
```

Replace:

```ts
async function questionSources(userId: string, eventTypeId: string, parentId: string | null): Promise<Set<string>> {
  return withUser(userId, async (tx) => {
```

with:

```ts
async function questionSources(user: SessionUser, eventTypeId: string, parentId: string | null): Promise<Set<string>> {
  return withUser(user, async (tx) => {
```

Replace:

```ts
    const qKeys = await questionSources(user.id, eventTypeId, view.parentEventTypeId);
```

with:

```ts
    const qKeys = await questionSources(user, eventTypeId, view.parentEventTypeId);
```

- [ ] **Step 5: Run the static test to verify it passes**

Run: `pnpm test:unit tests/unit/with-user-actor.test.ts`
Expected: PASS, `Tests  2 passed (2)`.

- [ ] **Step 6: Write the failing integration tests for web writes**

In `tests/integration/impersonation.test.ts`, add at the top of the import block:

```ts
import { DateTime } from "luxon";
```

Below `const { setRoleAction } = await import("@/app/(app)/admin/_actions/users");` add:

```ts
const { createSpanishVariantAction } = await import("@/app/(app)/event-types/_actions");
const { cancelBookingAction } = await import("@/app/(app)/bookings/_actions");
const { addTimeOffAction } = await import("@/app/(app)/availability/_actions");
const { setMemberStatusAction } = await import("@/app/(app)/teams/_actions");
```

Append:

```ts
describe("web writes while signed in as someone else", () => {
  it("record the admin on event type, booking cancel, time off and roster entries", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const teammate = await makeUser(sql);
    const et = await eventTypeFor(agent.id);
    const booking = await bookingFor(agent.id, et);
    const [team] = await sql<{ id: string }[]>`
      insert into app.teams (name, slug, membership_source) values ('Desk', ${`desk-${Math.random().toString(36).slice(2, 8)}`}, 'manual') returning id
    `;
    await sql`insert into app.team_admins (team_id, user_id) values (${team.id}, ${agent.id})`;
    const [member] = await sql<{ id: string }[]>`
      insert into app.team_members (team_id, user_id, email, status, source) values (${team.id}, ${teammate.id}, ${teammate.email}, 'active', 'manual') returning id
    `;
    await impersonate(admin.id, agent.id);

    await expect(createSpanishVariantAction(et)).rejects.toThrow(`redirect:/event-types/${et}/variants?created=1`);
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking, reason: "Client called" }))).toMatchObject({ status: "success" });
    const day = DateTime.now().setZone("America/New_York").plus({ days: 20 }).toISODate()!;
    expect(await addTimeOffAction(IDLE, form({ allDay: "on", startDate: day, endDate: day }))).toMatchObject({ status: "success" });
    expect(await setMemberStatusAction(team.id, IDLE, form({ memberId: member.id, status: "paused" }))).toMatchObject({ status: "success" });

    const entries = await sql<{ action: string; actor_user_id: string; impersonator_user_id: string | null }[]>`
      select action, actor_user_id, impersonator_user_id from app.audit_log
      where action in ('event_type.create_variant', 'booking.cancel', 'time_off.create', 'team_member.status_override')
      order by action
    `;
    expect(entries).toEqual([
      { action: "booking.cancel", actor_user_id: agent.id, impersonator_user_id: admin.id },
      { action: "event_type.create_variant", actor_user_id: agent.id, impersonator_user_id: admin.id },
      { action: "team_member.status_override", actor_user_id: agent.id, impersonator_user_id: admin.id },
      { action: "time_off.create", actor_user_id: agent.id, impersonator_user_id: admin.id },
    ]);
  });

  it("do not stamp the same writes made by the user themselves", async () => {
    const agent = await makeUser(sql);
    const et = await eventTypeFor(agent.id);
    const booking = await bookingFor(agent.id, et);
    await signIn(agent.id);
    await expect(createSpanishVariantAction(et)).rejects.toThrow("redirect:");
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking }))).toMatchObject({ status: "success" });
    const entries = await sql<{ impersonator_user_id: string | null }[]>`
      select impersonator_user_id from app.audit_log where action in ('event_type.create_variant', 'booking.cancel')
    `;
    expect(entries).toEqual([{ impersonator_user_id: null }, { impersonator_user_id: null }]);
  });
});
```

- [ ] **Step 7: Run them to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL in "record the admin on event type, booking cancel, time off and roster entries": `booking.cancel` and `team_member.status_override` have `impersonator_user_id: null` (they still pass ids to `withUser` in `src/server`). The other entries already pass after Step 3.

- [ ] **Step 8: Pass the actor through the back-end modules**

In `src/server/sync/admin.ts`, replace:

```ts
export type Actor = { id: string; role: "user" | "admin" | "manager" };
```

with:

```ts
/** The caller. `impersonator` is the admin signed in as them, recorded on audit entries by withUser(). */
export type Actor = { id: string; role: "user" | "admin" | "manager"; impersonator?: { id: string } | null };
```

In `src/server/teams/branding.ts`, replace:

```ts
export type BrandingActor = { id: string };
```

with:

```ts
/** The caller. `impersonator` is the admin signed in as them, recorded on audit entries by withUser(). */
export type BrandingActor = { id: string; impersonator?: { id: string } | null };
```

Then run:

```bash
sed -i 's/withUser(actor\.id,/withUser(actor,/g' src/server/sync/admin.ts src/server/teams/branding.ts
grep -c "withUser(actor," src/server/sync/admin.ts src/server/teams/branding.ts
```

Expected: `src/server/sync/admin.ts:10` and `src/server/teams/branding.ts:4`.

In `src/server/booking/host-actions.ts`, replace:

```ts
import { service, withUser } from "@/server/db/client";
```

with:

```ts
import { actorId, service, withUser, type DbActor } from "@/server/db/client";
```

Replace:

```ts
export async function cancelBookingAsHost(actorUserId: string, bookingId: string, reason: string | null): Promise<HostCancelResult> {
  const step1 = await withUser(actorUserId, async (tx) => {
```

with:

```ts
export async function cancelBookingAsHost(actor: DbActor, bookingId: string, reason: string | null): Promise<HostCancelResult> {
  const actorUserId = actorId(actor);
  // Pass the signed-in user from the web so that an admin signed in as them is recorded.
  const step1 = await withUser(actor, async (tx) => {
```

In `src/app/(app)/bookings/_actions.ts`, replace:

```ts
  const res = await audited(() => cancelBookingAsHost(user.id, parsed.data.bookingId, parsed.data.reason ?? null));
```

with:

```ts
  const res = await audited(() => cancelBookingAsHost(user, parsed.data.bookingId, parsed.data.reason ?? null), user);
```

In `src/app/(app)/teams/_actions.ts`, replace each of the three calls:

```ts
    res = await audited(() => addManualMember(user, teamId, email));
```

```ts
    res = await audited(() => manualMemberOverride(user, memberId, status, note, { teamId, checkOnboarding: true }));
```

```ts
    await audited(() => removeManualMember(user, memberId, { teamId }));
```

with:

```ts
    res = await audited(() => addManualMember(user, teamId, email), user);
```

```ts
    res = await audited(() => manualMemberOverride(user, memberId, status, note, { teamId, checkOnboarding: true }), user);
```

```ts
    await audited(() => removeManualMember(user, memberId, { teamId }), user);
```

In `src/app/(app)/teams/[id]/branding/_actions.ts`, replace each of the three calls:

```ts
    res = await audited(() => savePageSettings(user, teamId, input));
```

```ts
    await audited(() => uploadTeamLogo(user, teamId, bytes, file.type));
```

```ts
    res = await audited(() => removeTeamLogo(user, teamId));
```

with:

```ts
    res = await audited(() => savePageSettings(user, teamId, input), user);
```

```ts
    await audited(() => uploadTeamLogo(user, teamId, bytes, file.type), user);
```

```ts
    res = await audited(() => removeTeamLogo(user, teamId), user);
```

- [ ] **Step 9: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: PASS, `Tests  18 passed (18)`.

- [ ] **Step 10: Run the suites of the changed modules**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/host-actions.test.ts tests/integration/audit-history.test.ts tests/integration/team-branding.test.ts tests/integration/queue-sync.test.ts tests/integration/time-off.test.ts tests/integration/api-mcp.test.ts tests/integration/admin-integration.test.ts`
Expected: PASS, 0 failed.

- [ ] **Step 11: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 12: Commit**

```bash
git add src/app src/server/sync/admin.ts src/server/teams/branding.ts src/server/booking/host-actions.ts tests/unit/with-user-actor.test.ts tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Pass the signed-in user to withUser in all web code

Every page and action under src/app, and the roster, branding and host cancel modules, now
give withUser the user object, so changes made while an admin is signed in as someone are
recorded under the admin. A unit test rejects bare ids in src/app.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 5: Sign in as button, banner and Return to admin

**Files:**
- Create: `src/app/(app)/_actions/impersonation.ts`
- Create: `src/components/app/ImpersonationBanner.tsx`
- Modify: `src/app/(app)/layout.tsx` (whole file)
- Modify: `src/app/(app)/admin/(admin-only)/users/page.tsx:14,41,150-154`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `startImpersonation`, `endImpersonation` (Task 3); `requireUser` (Task 3); `START_REFUSAL_MESSAGE`, `canBeImpersonated`, `impersonationBannerText`, `minutesLeft` (Task 2).
- Produces:
  - `startImpersonationAction(_prev: ActionState, fd: FormData): Promise<ActionState>` (form field `userId`; redirects to `/dashboard`).
  - `returnToAdminAction(): Promise<void>` (redirects to `/admin/users`).
  - `ImpersonationBanner({ text, returnAction }: { text: string; returnAction: () => Promise<void> })`.

- [ ] **Step 1: Write the failing tests**

In `tests/integration/impersonation.test.ts`, below the `setMemberStatusAction` import add:

```ts
const { startImpersonationAction, returnToAdminAction } = await import("@/app/(app)/_actions/impersonation");
```

Append:

```ts
describe("Sign in as and Return to admin", () => {
  it("start opens the dashboard as the person; return ends it and opens Admin > Users", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    await expect(startImpersonationAction(IDLE, form({ userId: agent.id }))).rejects.toThrow(/^redirect:\/dashboard$/);
    expect((await getSessionUser())!.id).toBe(agent.id);
    await expect(returnToAdminAction()).rejects.toThrow(/^redirect:\/admin\/users$/);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
    expect((await rows())[0]).toMatchObject({ end_reason: "returned", ended: true });
  });

  it("reports refusals as form errors", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const other = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await signIn(admin.id);
    expect(await startImpersonationAction(IDLE, form({ userId: other.id }))).toMatchObject({ status: "error", message: "Admins cannot be signed in as." });
    expect(await startImpersonationAction(IDLE, form({ userId: "x" }))).toMatchObject({ status: "error", message: "Invalid request." });
    await impersonate(admin.id, agent.id);
    expect(await startImpersonationAction(IDLE, form({ userId: other.id }))).toMatchObject({
      status: "error",
      message: "Return to admin before signing in as someone else.",
    });
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL; the file does not load: `Failed to load url @/app/(app)/_actions/impersonation`.

- [ ] **Step 3: Write the actions**

Create `src/app/(app)/_actions/impersonation.ts`:

```ts
"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { z } from "zod";
import { requireUser } from "@/server/auth/session";
import { endImpersonation, startImpersonation } from "@/server/auth/impersonation";
import { START_REFUSAL_MESSAGE } from "@/lib/impersonation";
import type { ActionState } from "@/lib/form-state";
import { fail, str } from "@/server/ui/form";

const startSchema = z.object({ userId: z.string().uuid() });

/**
 * Admin > Users "Sign in as": starts a 60-minute impersonation of an active agent or manager
 * and opens their dashboard. startImpersonation() checks the admin role on the request's own
 * session (requireAdmin() cannot: it sees the effective user) and audits the start.
 */
export async function startImpersonationAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireUser();
  const parsed = startSchema.safeParse({ userId: str(fd, "userId") });
  if (!parsed.success) return fail("Invalid request.");
  const res = await startImpersonation(user, parsed.data.userId);
  if (!res.ok) return fail(START_REFUSAL_MESSAGE[res.reason]);
  revalidatePath("/", "layout");
  redirect("/dashboard");
}

/** The banner's "Return to admin": ends the impersonation (audited) and opens Admin > Users. */
export async function returnToAdminAction(): Promise<void> {
  await endImpersonation("returned");
  revalidatePath("/", "layout");
  redirect("/admin/users");
}
```

- [ ] **Step 4: Write the banner**

Create `src/components/app/ImpersonationBanner.tsx`:

```tsx
/**
 * Shown at the top of every internal page while an admin is signed in as someone else
 * ("Sign in as"). A server component: the text, including the minutes left, is rendered on the
 * server, so nothing can differ at hydration. It is a status region and does not take focus.
 */
export function ImpersonationBanner({ text, returnAction }: { text: string; returnAction: () => Promise<void> }) {
  return (
    <div role="status" className="border-b border-warning bg-warning text-white">
      <div className="mx-auto flex max-w-7xl flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <p className="text-sm font-semibold">{text}</p>
        <form action={returnAction}>
          <button
            type="submit"
            className="inline-flex h-9 shrink-0 items-center justify-center rounded-lg bg-white px-4 text-sm font-semibold text-warning hover:bg-surface-alt focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            Return to admin
          </button>
        </form>
      </div>
    </div>
  );
}
```

- [ ] **Step 5: Show the banner in the app layout**

Replace the whole of `src/app/(app)/layout.tsx` with:

```tsx
import { Suspense } from "react";
import { requireUser } from "@/server/auth/session";
import { AppNav } from "@/components/app/AppNav";
import { ImpersonationBanner } from "@/components/app/ImpersonationBanner";
import { ReconnectBanner } from "@/components/app/ReconnectBanner";
import { ToastProvider } from "@/components/ui/Toast";
import { impersonationBannerText, minutesLeft } from "@/lib/impersonation";
import { returnToAdminAction } from "./_actions/impersonation";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser();
  const needsReconnect = user.calendarStatus !== "healthy";
  // While an admin is signed in as this user, every page says so and offers the way back.
  const banner = user.impersonator ? impersonationBannerText(user, minutesLeft(user.impersonator.expiresAt, new Date())) : null;
  return (
    <ToastProvider>
      <div className="flex min-h-screen flex-1 flex-col">
        {banner ? <ImpersonationBanner text={banner} returnAction={returnToAdminAction} /> : null}
        <AppNav user={{ name: user.name, email: user.email, slug: user.slug, role: user.role, photoUrl: user.photoUrl }} />
        {needsReconnect ? (
          <Suspense fallback={null}>
            <ReconnectBanner status={user.calendarStatus} />
          </Suspense>
        ) : null}
        <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6 sm:py-8 lg:px-8">
          {children}
        </main>
        <footer className="border-t border-border bg-surface py-4 text-center text-xs text-muted">BTC Scheduling · Internal use only</footer>
      </div>
    </ToastProvider>
  );
}
```

- [ ] **Step 6: Add the button to Admin > Users**

In `src/app/(app)/admin/(admin-only)/users/page.tsx`, replace:

```tsx
import { ROLE_LABEL } from "@/lib/permissions";
```

with:

```tsx
import { ROLE_LABEL, type Role } from "@/lib/permissions";
import { canBeImpersonated } from "@/lib/impersonation";
import { startImpersonationAction } from "@/app/(app)/_actions/impersonation";
```

Replace:

```tsx
      <PageHeader title="Users" description="Everyone who has signed in or was added. Agents see their own bookings, managers read everything, admins manage everything. Role changes are audited; at least one admin must remain. Deactivate people who leave: it signs them out and revokes their API keys and connected apps at once." />
```

with:

```tsx
      <PageHeader title="Users" description="Everyone who has signed in or was added. Agents see their own bookings, managers read everything, admins manage everything. Role changes are audited; at least one admin must remain. Deactivate people who leave: it signs them out and revokes their API keys and connected apps at once. Sign in as opens the app as an active agent or manager for up to 60 minutes; your changes are recorded under your name." />
```

Replace:

```tsx
                  <TD>
                    {u.is_active ? (
                      <ButtonLink href={`/admin/time-off?user=${u.id}`} size="sm" variant="ghost" className="mb-1">
```

with:

```tsx
                  <TD>
                    {u.id !== user.id && canBeImpersonated({ role: u.role as Role, isActive: u.is_active }) ? (
                      <ActionButton action={startImpersonationAction} hidden={{ userId: u.id }} size="sm" variant="subtle" pendingLabel="Signing in…" className="mb-1">
                        Sign in as
                        <span className="sr-only"> {u.name}</span>
                      </ActionButton>
                    ) : null}
                    {u.is_active ? (
                      <ButtonLink href={`/admin/time-off?user=${u.id}`} size="sm" variant="ghost" className="mb-1">
```

- [ ] **Step 7: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: PASS, `Tests  20 passed (20)`.

- [ ] **Step 8: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 9: Commit**

```bash
git add "src/app/(app)/_actions/impersonation.ts" src/components/app/ImpersonationBanner.tsx "src/app/(app)/layout.tsx" "src/app/(app)/admin/(admin-only)/users/page.tsx" tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Add Sign in as to Admin > Users with a banner and Return to admin

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 6: Sign-out and closing expired rows

**Files:**
- Modify: `src/app/api/auth/logout/route.ts` (whole file)
- Modify: `src/server/auth/session.ts` (`destroySession` and imports)
- Modify: `src/app/api/cron/maintenance/route.ts:1-15`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `currentImpersonation`, `endImpersonation`, `closeExpiredImpersonations` (Task 3).
- Produces: `POST /api/auth/logout` ends an impersonation (`signed_out`) and redirects to `/admin/users` (303); otherwise unchanged. `destroySession()` closes expired rows of the session first and deletes both cookies.

- [ ] **Step 1: Write the failing tests**

In `tests/integration/impersonation.test.ts`, below the `startImpersonationAction` import add:

```ts
const { POST: logoutPOST } = await import("@/app/api/auth/logout/route");
const { GET: maintenanceGET } = await import("@/app/api/cron/maintenance/route");
```

Append:

```ts
describe("sign-out", () => {
  it("while signed in as someone, ends the impersonation and keeps the admin signed in", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    const res = await logoutPOST();
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("http://localhost:3000/admin/users");
    expect(await sql`select 1 from app.sessions where id = ${sha256Hex(token)}`).toHaveLength(1);
    expect(jar.values.get(SESSION)).toBe(token);
    expect(jar.values.has(IMPERSONATION)).toBe(false);
    expect((await rows())[0]).toMatchObject({ end_reason: "signed_out", ended: true });
    expect((await auditOf("user.impersonate_end")).map((e) => e.after!.reason)).toEqual(["signed_out"]);
    expect(await getSessionUser()).toMatchObject({ id: admin.id, impersonator: null });
  });

  it("as the admin themselves, records an expired impersonation's end, then deletes the session and both cookies", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    jar.values.delete(IMPERSONATION); // the browser dropped the expired cookie
    const res = await logoutPOST();
    expect(res.headers.get("location")).toBe("http://localhost:3000/login?signedOut=1");
    expect(await sql`select 1 from app.sessions where id = ${sha256Hex(token)}`).toHaveLength(0);
    expect(jar.deleted).toEqual(expect.arrayContaining([SESSION, IMPERSONATION]));
    // The row went with the session; its end was recorded first.
    expect(await rows()).toEqual([]);
    expect((await auditOf("user.impersonate_end")).map((e) => e.after)).toEqual([{ reason: "expired", durationSeconds: 3600 }]);
  });
});

describe("maintenance", () => {
  it("closes expired impersonations once, with an end entry each", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await sql`update app.impersonations set started_at = now() - interval '61 minutes', expires_at = now() - interval '1 minute'`;
    const cron = () => maintenanceGET(new Request("http://localhost:3000/api/cron/maintenance", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
    expect((await cron()).status).toBe(200);
    expect((await cron()).status).toBe(200);
    expect((await rows())[0]).toMatchObject({ end_reason: "expired", ended: true });
    expect(await auditOf("user.impersonate_end")).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL, 3 failed: the first redirects to `/login?signedOut=1` and deletes the session; the second finds no `user.impersonate_end` entry and `btc_impersonation` not deleted; the third finds the row still open.

- [ ] **Step 3: End the impersonation on sign-out**

Replace the whole of `src/app/api/auth/logout/route.ts` with:

```ts
import { NextResponse } from "next/server";
import { destroySession } from "@/server/auth/session";
import { currentImpersonation, endImpersonation } from "@/server/auth/impersonation";
import { env } from "@/server/env";

export const dynamic = "force-dynamic";

/**
 * Signs out. While an admin is signed in as someone else, "Sign out" means "stop being this
 * user": the impersonation ends (signed_out) and the admin, still signed in, returns to
 * Admin > Users.
 */
export async function POST() {
  if (await currentImpersonation()) {
    await endImpersonation("signed_out");
    return NextResponse.redirect(`${env().APP_BASE_URL}/admin/users`, { status: 303 });
  }
  await destroySession();
  return NextResponse.redirect(`${env().APP_BASE_URL}/login?signedOut=1`, { status: 303 });
}
```

In `src/server/auth/session.ts`, replace:

```ts
import { service, type Db } from "@/server/db/client";
```

with:

```ts
import { service, serviceTx, type Db } from "@/server/db/client";
```

Replace:

```ts
import { sessionCookieName } from "@/server/auth/cookies";
import { currentImpersonation } from "@/server/auth/impersonation";
```

with:

```ts
import { impersonationCookieName, sessionCookieName } from "@/server/auth/cookies";
import { closeExpiredImpersonations, currentImpersonation } from "@/server/auth/impersonation";
```

Replace:

```ts
export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (token) await service()`delete from app.sessions where id = ${sha256Hex(token)}`;
  jar.delete(sessionCookieName());
}
```

with:

```ts
/**
 * Signs the browser out: records the end of the session's expired impersonations, deletes the
 * session row (its impersonation rows cascade) and deletes both cookies.
 */
export async function destroySession(): Promise<void> {
  const jar = await cookies();
  const token = jar.get(sessionCookieName())?.value;
  if (token) {
    const id = sha256Hex(token);
    await serviceTx(async (tx) => {
      await closeExpiredImpersonations(tx, { adminSessionId: id });
      await tx`delete from app.sessions where id = ${id}`;
    });
  }
  jar.delete(sessionCookieName());
  jar.delete(impersonationCookieName());
}
```

- [ ] **Step 4: Close expired rows in the maintenance cron**

In `src/app/api/cron/maintenance/route.ts`, replace:

```ts
import { service } from "@/server/db/client";
import { purgeRateLimits } from "@/server/http/rate-limit";
import { purgeErrorLog } from "@/server/errors/admin";

export const dynamic = "force-dynamic";

/** Daily cleanup of expired sessions, OAuth state and tokens, nonces, rate-limit windows, old job attempts, succeeded jobs (90 days; delta syncs 7 days), old error log entries, the 30-day API request log and finished webhook deliveries older than 30 days. */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const sql = service();
  await sql`delete from app.sessions where expires_at < now()`;
```

with:

```ts
import { service, serviceTx } from "@/server/db/client";
import { purgeRateLimits } from "@/server/http/rate-limit";
import { purgeErrorLog } from "@/server/errors/admin";
import { closeExpiredImpersonations } from "@/server/auth/impersonation";

export const dynamic = "force-dynamic";

/** Daily cleanup: records the end of expired "Sign in as" sessions, then purges expired sessions, OAuth state and tokens, nonces, rate-limit windows, old job attempts, succeeded jobs (90 days; delta syncs 7 days), old error log entries, the 30-day API request log and finished webhook deliveries older than 30 days. */
export async function GET(req: Request) {
  const denied = assertCron(req);
  if (denied) return denied;
  const sql = service();
  // Before sessions are purged, because their impersonation rows are deleted with them.
  await serviceTx((tx) => closeExpiredImpersonations(tx));
  await sql`delete from app.sessions where expires_at < now()`;
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts tests/integration/job-worker.test.ts`
Expected: PASS, 0 failed (`impersonation.test.ts`: `Tests  23 passed (23)`).

- [ ] **Step 6: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 7: Commit**

```bash
git add src/app/api/auth/logout/route.ts src/server/auth/session.ts src/app/api/cron/maintenance/route.ts tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
End Sign in as on sign-out and close expired sessions in maintenance

Signing out while signed in as someone ends the impersonation and keeps the admin signed in.
Expired rows whose cookie the browser already dropped are closed with an end entry by
sign-out and the daily maintenance cron.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 7: Guardrails for Outlook and the sign-in routes

**Files:**
- Create: `src/components/app/BlockedControl.tsx`
- Modify: `src/app/(app)/dashboard/_actions.ts` (whole file)
- Modify: `src/app/(app)/dashboard/page.tsx:14-15,64-73,131-148`
- Modify: `src/components/app/ReconnectBanner.tsx` (whole file)
- Modify: `src/app/(app)/layout.tsx` (`ReconnectBanner` call)
- Modify: `src/app/api/auth/login/route.ts:1-8,28-29`
- Modify: `src/app/api/auth/callback/route.ts:1-11,19-20`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `requireRealUser`, `currentImpersonation` (Task 3); `IMPERSONATION_BLOCKED` (Task 2).
- Produces: `BlockedControl({ label, size?, variant? }: { label: string; size?: ButtonSize; variant?: ButtonVariant })`; `ReconnectBanner` prop `blocked?: boolean`; dashboard notice for `?error=impersonation_blocked`.

- [ ] **Step 1: Write the failing tests**

In `tests/integration/impersonation.test.ts`, below the `maintenanceGET` import add:

```ts
const { disconnectOutlookAction } = await import("@/app/(app)/dashboard/_actions");
const { GET: loginGET } = await import("@/app/api/auth/login/route");
const { GET: callbackGET } = await import("@/app/api/auth/callback/route");
```

Append:

```ts
describe("guardrails: Outlook and sign-in", () => {
  it("refuses to disconnect the person's Outlook", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(disconnectOutlookAction()).rejects.toThrow("redirect:/dashboard?error=impersonation_blocked");
    const [cc] = await sql<{ status: string }[]>`select status from app.calendar_connections where user_id = ${agent.id}`;
    expect(cc.status).toBe("healthy");
    expect(await auditOf("calendar.disconnect")).toEqual([]);
  });

  it("refuses to start a Microsoft sign-in or an Outlook reconnect", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    for (const query of ["", "?reconnect=1&returnTo=%2Fdashboard"]) {
      const res = await loginGET(new Request(`http://localhost:3000/api/auth/login${query}`));
      expect(res.status).toBe(303);
      expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard?error=impersonation_blocked");
    }
    expect(await sql`select 1 from app.oauth_states`).toHaveLength(0);
  });

  it("refuses to complete a sign-in: no new session and the admin's cookie is kept", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const token = await impersonate(admin.id, agent.id);
    const res = await callbackGET(new Request("http://localhost:3000/api/auth/callback?code=c&state=s"));
    expect(res.headers.get("location")).toBe("http://localhost:3000/dashboard?error=impersonation_blocked");
    expect(await sql`select id from app.sessions`).toEqual([{ id: sha256Hex(token) }]);
    expect(jar.values.get(SESSION)).toBe(token);
  });

  it("still lets the admin start a sign-in as themselves", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    await signIn(admin.id);
    const res = await loginGET(new Request("http://localhost:3000/api/auth/login?reconnect=1"));
    expect(res.status).toBe(307);
    expect(await sql`select 1 from app.oauth_states`).toHaveLength(1);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL, 3 failed: the disconnect succeeds (no redirect), the login route returns 307 to Microsoft, and the callback redirects to `/login?error=state_expired`. The fourth passes.

- [ ] **Step 3: Add the blocked control**

Create `src/components/app/BlockedControl.tsx`:

```tsx
import { Button, type ButtonSize, type ButtonVariant } from "@/components/ui/Button";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * A control that is not available while an admin is signed in as someone else (Outlook, API
 * keys, connected apps): shown disabled, with the reason. The server refuses the action too.
 */
export function BlockedControl({ label, size = "sm", variant = "ghost" }: { label: string; size?: ButtonSize; variant?: ButtonVariant }) {
  return (
    <span className="inline-flex flex-col items-start gap-1">
      <Button size={size} variant={variant} disabled>
        {label}
      </Button>
      <span className="text-xs text-muted">{IMPERSONATION_BLOCKED}</span>
    </span>
  );
}
```

- [ ] **Step 4: Refuse the Outlook disconnect on the server**

Replace the whole of `src/app/(app)/dashboard/_actions.ts` with:

```ts
"use server";

import { revalidatePath } from "next/cache";
import { requireRealUser } from "@/server/auth/session";
import { disconnectCalendar } from "@/server/graph/disconnect";
import type { ActionState } from "@/lib/form-state";
import { fail, ok } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";

/**
 * Disconnects the signed-in user's own Outlook calendar (never another user's). Not available
 * while an admin is signed in as the user (requireRealUser).
 */
export async function disconnectOutlookAction(): Promise<ActionState> {
  const user = await requireRealUser();
  const res = await audited(() => disconnectCalendar(user.id));
  if (!res.disconnected) return fail("No Outlook connection to disconnect.");
  revalidatePath("/", "layout");
  return ok("Outlook disconnected. Round-robin skips you until you reconnect.");
}
```

- [ ] **Step 5: Refuse the sign-in routes**

In `src/app/api/auth/login/route.ts`, replace:

```ts
import { EnvConfigError } from "@/server/env";
```

with:

```ts
import { EnvConfigError } from "@/server/env";
import { currentImpersonation } from "@/server/auth/impersonation";
```

Replace:

```ts
async function startSignIn(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
```

with:

```ts
async function startSignIn(req: Request): Promise<NextResponse> {
  // An admin signed in as someone else cannot start a Microsoft sign-in or an Outlook
  // reconnect: the callback would create a new session and change an Outlook connection.
  if (await currentImpersonation()) {
    return NextResponse.redirect(new URL("/dashboard?error=impersonation_blocked", req.url), 303);
  }
  const url = new URL(req.url);
```

In `src/app/api/auth/callback/route.ts`, replace:

```ts
import { oauthBindingCookieName } from "@/server/auth/oauth-binding";
import { cookies } from "next/headers";
```

with:

```ts
import { oauthBindingCookieName } from "@/server/auth/oauth-binding";
import { currentImpersonation } from "@/server/auth/impersonation";
import { cookies } from "next/headers";
```

Replace:

```ts
export async function GET(req: Request) {
  const url = new URL(req.url);
```

with:

```ts
export async function GET(req: Request) {
  // No sign-in completes while an admin is signed in as someone else (see /api/auth/login).
  if (await currentImpersonation()) {
    (await cookies()).delete(oauthBindingCookieName());
    return NextResponse.redirect(`${env().APP_BASE_URL}/dashboard?error=impersonation_blocked`);
  }
  const url = new URL(req.url);
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts tests/integration/auth-routes.test.ts tests/integration/admin-integration.test.ts`
Expected: PASS, 0 failed (`impersonation.test.ts`: `Tests  27 passed (27)`).

- [ ] **Step 7: Disable the Outlook controls in the UI**

In `src/app/(app)/dashboard/page.tsx`, replace:

```tsx
import { ConfirmAction } from "@/components/app/ConfirmAction";
import { disconnectOutlookAction } from "./_actions";
```

with:

```tsx
import { ConfirmAction } from "@/components/app/ConfirmAction";
import { BlockedControl } from "@/components/app/BlockedControl";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { disconnectOutlookAction } from "./_actions";
```

Replace:

```tsx
  const publicPath = `/${user.slug}`;
```

with:

```tsx
  // Outlook belongs to the person: an admin signed in as them cannot connect or disconnect it.
  const blocked = Boolean(user.impersonator);
  const publicPath = `/${user.slug}`;
```

Replace:

```tsx
      {sp.error === "forbidden" ? (
        <Notice tone="warning" title="You do not have access to that page" className="mb-6">
          The page you tried to open is limited to administrators.
        </Notice>
      ) : null}
```

with:

```tsx
      {sp.error === "forbidden" ? (
        <Notice tone="warning" title="You do not have access to that page" className="mb-6">
          The page you tried to open is limited to administrators.
        </Notice>
      ) : null}
      {sp.error === "impersonation_blocked" ? (
        <Notice tone="warning" title={IMPERSONATION_BLOCKED} className="mb-6">
          Outlook connections, API keys and connected apps can only be changed by the person themselves. Return to admin to work as yourself.
        </Notice>
      ) : null}
```

Replace:

```tsx
              {data.calendar?.status !== "healthy" ? (
                <a href={`/api/auth/login?reconnect=1&returnTo=${encodeURIComponent("/dashboard")}`} className="inline-flex font-semibold text-primary underline">
                  Reconnect Outlook
                </a>
              ) : (
                <div className="pt-1">
                  <ConfirmAction
                    action={disconnectOutlookAction}
                    trigger="Disconnect Outlook"
                    triggerSize="sm"
                    triggerVariant="ghost"
                    title="Disconnect your Outlook calendar?"
                    description="BTC Scheduling stops reading your busy times and writing new bookings to Outlook, and deletes its stored access. Round-robin skips you and your booking pages cannot be booked reliably until you reconnect. Existing Outlook events are not changed."
                    confirmLabel="Disconnect"
                  />
                </div>
              )}
```

with:

```tsx
              {data.calendar?.status !== "healthy" ? (
                blocked ? (
                  <BlockedControl label="Reconnect Outlook" />
                ) : (
                  <a href={`/api/auth/login?reconnect=1&returnTo=${encodeURIComponent("/dashboard")}`} className="inline-flex font-semibold text-primary underline">
                    Reconnect Outlook
                  </a>
                )
              ) : (
                <div className="pt-1">
                  {blocked ? (
                    <BlockedControl label="Disconnect Outlook" />
                  ) : (
                    <ConfirmAction
                      action={disconnectOutlookAction}
                      trigger="Disconnect Outlook"
                      triggerSize="sm"
                      triggerVariant="ghost"
                      title="Disconnect your Outlook calendar?"
                      description="BTC Scheduling stops reading your busy times and writing new bookings to Outlook, and deletes its stored access. Round-robin skips you and your booking pages cannot be booked reliably until you reconnect. Existing Outlook events are not changed."
                      confirmLabel="Disconnect"
                    />
                  )}
                </div>
              )}
```

Replace the whole of `src/components/app/ReconnectBanner.tsx` with:

```tsx
"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";

/**
 * Shown on every internal page when the user's Outlook connection is broken, disconnected
 * or missing. Reconnecting re-runs the Microsoft consent flow and returns to this page. While
 * an admin is signed in as the user (`blocked`), the banner still reports the problem but
 * offers no reconnect: only the person can connect their own Outlook.
 */
export function ReconnectBanner({ status, blocked = false }: { status: "broken" | "disconnected" | "healthy" | null; blocked?: boolean }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const current = pathname + (search.size ? `?${search.toString()}` : "");
  const href = `/api/auth/login?reconnect=1&returnTo=${encodeURIComponent(current)}`;
  const heading =
    status === "broken"
      ? "Your Outlook connection needs attention"
      : status === "disconnected"
        ? "Your Outlook calendar is disconnected"
        : "Your Outlook calendar is not connected";

  return (
    <div role="alert" className="border-b border-warning/40 bg-[#fff7ed]">
      <div className="mx-auto flex max-w-7xl flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <div className="flex items-start gap-3">
          <span aria-hidden="true" className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-full bg-warning text-sm font-bold text-white">
            !
          </span>
          <div className="text-sm">
            <p className="font-semibold text-[#7c2d12]">{heading}</p>
            <p className="text-ink">
              New bookings cannot be written to your calendar, and round-robin teams skip you until you reconnect.
            </p>
          </div>
        </div>
        {blocked ? (
          <p className="shrink-0 text-sm text-muted">{IMPERSONATION_BLOCKED}</p>
        ) : (
          <a
            href={href}
            className="inline-flex h-10 shrink-0 items-center justify-center rounded-lg bg-warning px-4 text-sm font-semibold text-white hover:bg-[#92400e]"
          >
            Reconnect Outlook
          </a>
        )}
      </div>
    </div>
  );
}
```

In `src/app/(app)/layout.tsx`, replace:

```tsx
            <ReconnectBanner status={user.calendarStatus} />
```

with:

```tsx
            <ReconnectBanner status={user.calendarStatus} blocked={Boolean(user.impersonator)} />
```

- [ ] **Step 8: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 9: Commit**

```bash
git add src/components/app/BlockedControl.tsx src/components/app/ReconnectBanner.tsx "src/app/(app)/dashboard" "src/app/(app)/layout.tsx" src/app/api/auth/login/route.ts src/app/api/auth/callback/route.ts tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Block Outlook and sign-in changes while signed in as someone

The Outlook disconnect action and the sign-in routes refuse while an admin is signed in as
someone; the dashboard and the reconnect banner show the controls disabled with the reason.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 8: Guardrails for API keys, connected apps and OAuth consent

**Files:**
- Modify: `src/app/(app)/settings/_actions.ts` (whole file)
- Modify: `src/server/integrations/admin.ts:5,76-110`
- Modify: `src/app/(app)/settings/integrations/page.tsx:2-14,26-27,77-79,94,114-116`
- Modify: `src/app/(app)/settings/integrations/NewApiKey.tsx` (whole file)
- Modify: `src/app/oauth/authorize/page.tsx:5-7,38-44`
- Modify: `src/app/oauth/authorize/actions.ts:3,17-18`
- Test: `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: `requireRealUser`, `assertNotImpersonating`, `ImpersonationBlockedError` (Task 3); `BlockedControl` (Task 7); `IMPERSONATION_BLOCKED` (Task 2).
- Produces: `NewApiKey({ blocked }: { blocked?: boolean })`.

- [ ] **Step 1: Write the failing tests**

In `tests/integration/impersonation.test.ts`, below the `callbackGET` import add:

```ts
const { createApiKeyAction, revokeMyTokenAction, disconnectAppAction } = await import("@/app/(app)/settings/_actions");
const { decideAuthorization } = await import("@/app/oauth/authorize/actions");
const { createApiKey } = await import("@/server/oauth/server");
const { createMyApiKey, revokeToken, disconnectApp } = await import("@/server/integrations/admin");
```

Append:

```ts
describe("guardrails: API keys, connected apps and OAuth consent", () => {
  const blocked = "redirect:/dashboard?error=impersonation_blocked";
  const message = "Not available while signed in as someone else.";

  it("refuses to create an API key for the person", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    await expect(createApiKeyAction({ status: "idle" }, form({ name: "Mine now", expires: "30" }))).rejects.toThrow(blocked);
    // The back-end function refuses too.
    await expect(createMyApiKey((await getSessionUser())!, "Mine now", 30)).rejects.toThrow(message);
    expect(await sql`select 1 from app.api_tokens where user_id = ${agent.id}`).toHaveLength(0);
  });

  it("refuses to revoke the person's API key", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    const existing = await createApiKey(agent.id, "n8n", { expiresInDays: 90 });
    await impersonate(admin.id, agent.id);
    await expect(revokeMyTokenAction(IDLE, form({ tokenId: existing.id }))).rejects.toThrow(blocked);
    await expect(revokeToken((await getSessionUser())!, existing.id)).rejects.toThrow(message);
    const [key] = await sql<{ revoked: boolean }[]>`select revoked_at is not null as revoked from app.api_tokens where id = ${existing.id}`;
    expect(key.revoked).toBe(false);
  });

  it("refuses to disconnect the person's connected apps", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await sql`insert into app.oauth_clients (client_id, name, redirect_uris, registered_via)
              values ('claude', 'Claude', ${["https://claude.ai/api/mcp/auth_callback"]}, 'admin')`;
    await sql`insert into app.api_tokens (user_id, kind, token_hash, prefix, client_id, family_id, expires_at)
              values (${agent.id}, 'oauth_refresh', ${`rt-${agent.id}`}, 'btc_rt_x', 'claude', gen_random_uuid(), now() + interval '30 days')`;
    await impersonate(admin.id, agent.id);
    await expect(disconnectAppAction(IDLE, form({ clientId: "claude" }))).rejects.toThrow(blocked);
    await expect(disconnectApp((await getSessionUser())!, "claude")).rejects.toThrow(message);
    const [token] = await sql<{ revoked: boolean }[]>`select revoked_at is not null as revoked from app.api_tokens where user_id = ${agent.id}`;
    expect(token.revoked).toBe(false);
  });

  it("refuses OAuth consent: no authorization code and no entry", async () => {
    const admin = await makeUser(sql, { role: "admin" });
    const agent = await makeUser(sql);
    await impersonate(admin.id, agent.id);
    expect(await decideAuthorization("response_type=code&client_id=claude", "allow")).toEqual({ error: "Not available while signed in as someone else." });
    expect(await sql`select 1 from app.oauth_codes`).toHaveLength(0);
    expect(await auditOf("oauth.authorize")).toEqual([]);
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL, 4 failed: the three settings actions return a state instead of redirecting (a key is created, the key is revoked, the app is disconnected), and `decideAuthorization` returns an `error` about the invalid request (unknown client) instead of the blocked message.

- [ ] **Step 3: Refuse on the server**

Replace the whole of `src/app/(app)/settings/_actions.ts` with:

```ts
"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireRealUser } from "@/server/auth/session";
import { createMyApiKey, disconnectApp, IntegrationError, revokeToken } from "@/server/integrations/admin";
import type { ActionState } from "@/lib/form-state";
import { fail, ok, str } from "@/server/ui/form";
import { audited } from "@/server/ui/admin";
import { OAuthError } from "@/server/oauth/server";

/*
 * API keys and connected apps are the person's own credentials. None of these actions is
 * available while an admin is signed in as the person (requireRealUser).
 */

export type NewKeyState = { status: "idle" | "success" | "error"; message?: string; key?: string; ts?: number };

// New keys expire within a year. Keys created before this limit keep their expiry.
const keySchema = z.object({
  name: z.string().trim().min(1, "Name the key.").max(100),
  expires: z.enum(["30", "90", "365"], { error: "Choose when the key expires (at most 1 year)." }),
});

/** Creates an API key that expires in at most 365 days and returns it once. It is never shown again. */
export async function createApiKeyAction(_prev: NewKeyState, fd: FormData): Promise<NewKeyState> {
  const user = await requireRealUser();
  const parsed = keySchema.safeParse({ name: str(fd, "name"), expires: str(fd, "expires") || "90" });
  if (!parsed.success) return { status: "error", message: parsed.error.issues[0]?.message ?? "Invalid request.", ts: Date.now() };
  try {
    const { key } = await audited(() => createMyApiKey(user, parsed.data.name, Number(parsed.data.expires)));
    revalidatePath("/settings/integrations");
    return { status: "success", message: "Copy this key now. It will not be shown again.", key, ts: Date.now() };
  } catch (err) {
    if (err instanceof IntegrationError || err instanceof OAuthError) return { status: "error", message: err.message, ts: Date.now() };
    throw err;
  }
}

export async function revokeMyTokenAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireRealUser();
  const id = str(fd, "tokenId");
  if (!z.string().uuid().safeParse(id).success) return fail("Unknown key.");
  const done = await audited(() => revokeToken(user, id));
  revalidatePath("/settings/integrations");
  revalidatePath("/admin/integrations");
  return done ? ok("Revoked.") : fail("That key was already revoked.");
}

export async function disconnectAppAction(_prev: ActionState, fd: FormData): Promise<ActionState> {
  const user = await requireRealUser();
  const clientId = str(fd, "clientId");
  if (!clientId || clientId.length > 100) return fail("Unknown app.");
  const n = await audited(() => disconnectApp(user, clientId));
  revalidatePath("/settings/integrations");
  return n ? ok("Disconnected.") : fail("That app was not connected.");
}
```

In `src/server/integrations/admin.ts`, replace:

```ts
import type { SessionUser } from "@/server/auth/session";
```

with:

```ts
import { assertNotImpersonating, type SessionUser } from "@/server/auth/session";
```

Replace:

```ts
export async function createMyApiKey(user: SessionUser, name: string, expiresInDays: number): Promise<{ key: string; prefix: string }> {
  const label = name.trim().slice(0, 100);
```

with:

```ts
export async function createMyApiKey(user: SessionUser, name: string, expiresInDays: number): Promise<{ key: string; prefix: string }> {
  assertNotImpersonating(user);
  const label = name.trim().slice(0, 100);
```

Replace:

```ts
/** Revokes one of the user's API keys, or any token when the user is an admin. */
export async function revokeToken(user: SessionUser, tokenId: string): Promise<boolean> {
  return withUser(user.id, async (tx) => {
```

with:

```ts
/** Revokes one of the user's API keys, or any token when the user is an admin. */
export async function revokeToken(user: SessionUser, tokenId: string): Promise<boolean> {
  assertNotImpersonating(user);
  return withUser(user.id, async (tx) => {
```

Replace:

```ts
/** Disconnects an app for the user: every token it holds for them stops working. */
export async function disconnectApp(user: SessionUser, clientId: string): Promise<number> {
  return withUser(user.id, async (tx) => {
```

with:

```ts
/** Disconnects an app for the user: every token it holds for them stops working. */
export async function disconnectApp(user: SessionUser, clientId: string): Promise<number> {
  assertNotImpersonating(user);
  return withUser(user.id, async (tx) => {
```

In `src/app/oauth/authorize/actions.ts`, replace:

```ts
import { getSessionUser } from "@/server/auth/session";
```

with:

```ts
import { assertNotImpersonating, getSessionUser, ImpersonationBlockedError } from "@/server/auth/session";
```

Replace:

```ts
  const user = await getSessionUser();
  if (!user) return { error: "Your session has expired. Sign in and try again." };
```

with:

```ts
  const user = await getSessionUser();
  if (!user) return { error: "Your session has expired. Sign in and try again." };
  // An admin signed in as someone cannot connect an app to that person's account.
  try {
    assertNotImpersonating(user);
  } catch (err) {
    if (err instanceof ImpersonationBlockedError) return { error: err.message };
    throw err;
  }
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts tests/integration/offboarding.test.ts tests/integration/admin-integration.test.ts tests/integration/api-mcp.test.ts`
Expected: PASS, 0 failed (`impersonation.test.ts`: `Tests  31 passed (31)`).

- [ ] **Step 5: Disable the controls in the UI**

In `src/app/(app)/settings/integrations/page.tsx`, replace:

```tsx
import { ActionButton } from "@/components/app/ActionButton";
```

with:

```tsx
import { ActionButton } from "@/components/app/ActionButton";
import { BlockedControl } from "@/components/app/BlockedControl";
```

Replace:

```tsx
  const zone = user.timezone;
```

with:

```tsx
  const zone = user.timezone;
  // API keys and connected apps are the person's own: an admin signed in as them cannot change them.
  const blocked = Boolean(user.impersonator);
```

Replace:

```tsx
                        <ActionButton action={disconnectAppAction} hidden={{ clientId: a.client_id }} size="sm" variant="secondary" pendingLabel="Working…">
                          Disconnect
                        </ActionButton>
```

with:

```tsx
                        {blocked ? (
                          <BlockedControl label="Disconnect" variant="secondary" />
                        ) : (
                          <ActionButton action={disconnectAppAction} hidden={{ clientId: a.client_id }} size="sm" variant="secondary" pendingLabel="Working…">
                            Disconnect
                          </ActionButton>
                        )}
```

Replace:

```tsx
            <NewApiKey />
```

with:

```tsx
            <NewApiKey blocked={blocked} />
```

Replace:

```tsx
                        <ActionButton action={revokeMyTokenAction} hidden={{ tokenId: k.id }} size="sm" variant="secondary" pendingLabel="Working…">
                          Revoke
                        </ActionButton>
```

with:

```tsx
                        {blocked ? (
                          <BlockedControl label="Revoke" variant="secondary" />
                        ) : (
                          <ActionButton action={revokeMyTokenAction} hidden={{ tokenId: k.id }} size="sm" variant="secondary" pendingLabel="Working…">
                            Revoke
                          </ActionButton>
                        )}
```

Replace the whole of `src/app/(app)/settings/integrations/NewApiKey.tsx` with:

```tsx
"use client";

import { useActionState, useState } from "react";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
import { createApiKeyAction, type NewKeyState } from "../../settings/_actions";

const IDLE: NewKeyState = { status: "idle" };

/** Creates an API key. `blocked` disables the form while an admin is signed in as the user. */
export function NewApiKey({ blocked = false }: { blocked?: boolean }) {
  const [state, action, pending] = useActionState(createApiKeyAction, IDLE);
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-4">
      <form action={action} className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="flex-1 text-sm">
          <span className="block font-semibold text-ink">Key name</span>
          <input
            name="name"
            required
            maxLength={100}
            disabled={blocked}
            placeholder="For example: n8n workflows"
            className="mt-1 h-10 w-full rounded-lg border border-border px-3 disabled:opacity-60"
          />
        </label>
        <label className="text-sm">
          <span className="block font-semibold text-ink">Expires</span>
          <select name="expires" defaultValue="90" disabled={blocked} className="mt-1 h-10 rounded-lg border border-border px-3 disabled:opacity-60">
            <option value="30">In 30 days</option>
            <option value="90">In 90 days</option>
            <option value="365">In 1 year</option>
          </select>
        </label>
        <button
          type="submit"
          disabled={pending || blocked}
          className="h-10 rounded-lg bg-primary px-4 text-sm font-semibold text-white hover:bg-primary-hover disabled:opacity-60"
        >
          {pending ? "Creating…" : "Create API key"}
        </button>
      </form>
      {blocked ? <p className="text-xs text-muted">{IMPERSONATION_BLOCKED}</p> : null}
      {state.status === "error" ? (
        <p role="alert" className="text-sm text-danger">
          {state.message}
        </p>
      ) : null}
      {state.status === "success" && state.key ? (
        <div role="status" className="rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
          <p className="font-semibold text-ink">{state.message}</p>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row sm:items-center">
            <code className="block flex-1 overflow-x-auto rounded bg-surface-alt px-3 py-2 font-mono text-xs">{state.key}</code>
            <button
              type="button"
              onClick={() => navigator.clipboard.writeText(state.key!).then(() => setCopied(true))}
              className="h-9 rounded-lg border border-border px-3 text-sm font-semibold hover:bg-surface-alt"
            >
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
```

In `src/app/oauth/authorize/page.tsx`, replace:

```tsx
import { can, ROLE_LABEL } from "@/lib/permissions";
```

with:

```tsx
import { can, ROLE_LABEL } from "@/lib/permissions";
import { IMPERSONATION_BLOCKED } from "@/lib/impersonation";
```

Replace:

```tsx
  let request: Awaited<ReturnType<typeof validateAuthorizeRequest>> | null = null;
  let problem: string | null = null;
  try {
    request = await validateAuthorizeRequest(params);
  } catch (err) {
    problem = err instanceof OAuthError ? err.description : "The authorization request is invalid.";
  }
```

with:

```tsx
  let request: Awaited<ReturnType<typeof validateAuthorizeRequest>> | null = null;
  let problem: string | null = null;
  if (user.impersonator) {
    // An admin signed in as someone cannot connect an app to that person's account.
    problem = IMPERSONATION_BLOCKED;
  } else {
    try {
      request = await validateAuthorizeRequest(params);
    } catch (err) {
      problem = err instanceof OAuthError ? err.description : "The authorization request is invalid.";
    }
  }
```

- [ ] **Step 6: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 7: Commit**

```bash
git add "src/app/(app)/settings" src/server/integrations/admin.ts src/app/oauth/authorize tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Block API key, connected app and OAuth consent changes while signed in as someone

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 9: Show who acted as whom

**Files:**
- Modify: `src/lib/audit-diff.ts:128-132` (`actorLabel`)
- Modify: `src/server/audit-log.ts` (`AuditEntryView`, `loadAuditPage` query and mapping)
- Modify: `src/server/api/services/directory.ts` (`listAudit`)
- Test: `tests/unit/audit-diff.test.ts`, `tests/integration/impersonation.test.ts`

**Interfaces:**
- Consumes: the stamped column (Task 1); `cancelBookingAction` import and helpers in the test file (Task 4).
- Produces:
  - `actorLabel(actorName: string | null, via: string | null, impersonatorName?: string | null): string` returns `"<impersonator> as <actor>"` when both names are set.
  - `AuditEntryView` gains `impersonatorUserId: string | null` and `impersonator: string | null`.
  - `listAudit()` entries gain `impersonator: string | null` and `impersonatorUserId: string | null`.

- [ ] **Step 1: Write the failing tests**

In `tests/unit/audit-diff.test.ts`, append:

```ts
describe("actorLabel for changes made while an admin was signed in as someone", () => {
  it("shows the admin as the user", () => {
    expect(actorLabel("Al Agent", "web", "Ada Admin")).toBe("Ada Admin as Al Agent");
    expect(actorLabel("Al Agent", "web", null)).toBe("Al Agent");
    expect(actorLabel(null, "public", "Ada Admin")).toBe("Invitee");
  });
});
```

In `tests/integration/impersonation.test.ts`, below the `createMyApiKey` import add:

```ts
const { loadAuditPage, loadBookingHistory } = await import("@/server/audit-log");
const { listAudit } = await import("@/server/api/services/directory");
```

Append:

```ts
describe("showing who acted as whom", () => {
  it("Admin > Audit log and the audit API name the admin; the person's booking history does not", async () => {
    const admin = await makeUser(sql, { role: "admin", name: "Ada Admin" });
    const agent = await makeUser(sql, { name: "Al Agent" });
    const manager = await makeUser(sql, { role: "manager", name: "Max Manager" });
    const booking = await bookingFor(agent.id, await eventTypeFor(agent.id));
    await impersonate(admin.id, agent.id);
    expect(await cancelBookingAction(IDLE, form({ bookingId: booking }))).toMatchObject({ status: "success" });

    for (const viewer of [{ id: admin.id, role: "admin" as const }, { id: manager.id, role: "manager" as const }]) {
      const page = await loadAuditPage(viewer, { action: "booking.cancel" });
      expect(page.entries.map((e) => [e.actorLabel, e.impersonator, e.impersonatorUserId])).toEqual([["Ada Admin as Al Agent", "Ada Admin", admin.id]]);
    }

    const managerUser = {
      id: manager.id,
      email: manager.email,
      name: "Max Manager",
      slug: "max-manager",
      role: "manager" as const,
      timezone: "UTC",
      languages: ["en"],
      photoUrl: null,
      calendarStatus: null,
      impersonator: null,
    };
    const viaApi = await listAudit({ user: managerUser, via: "api", tokenId: null, clientId: null }, { action: "booking.cancel" });
    expect(viaApi.map((e) => [e.actor, e.impersonator, e.impersonatorUserId])).toEqual([["Al Agent", "Ada Admin", admin.id]]);

    // Silent (D3): the person's own history shows the change as theirs.
    const history = await withUser(agent.id, (tx) => loadBookingHistory(tx, booking));
    expect(history.find((h) => h.action === "booking.cancel")).toMatchObject({ actor: "Al Agent", actorLabel: "Al Agent" });
  });
});
```

- [ ] **Step 2: Run them to verify they fail**

Run: `pnpm test:unit tests/unit/audit-diff.test.ts`
Expected: FAIL in the new test: `expected 'Al Agent' to be 'Ada Admin as Al Agent'`.

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts`
Expected: FAIL, 1 failed: `actorLabel` is `"Al Agent"` and `impersonator` is undefined.

- [ ] **Step 3: Label the actor**

In `src/lib/audit-diff.ts`, replace:

```ts
/** Who made a change: the user's name, "Invitee" for public booking pages, otherwise "System". */
export function actorLabel(actorName: string | null, via: string | null): string {
  if (actorName) return actorName;
  return via === "public" ? "Invitee" : "System";
}
```

with:

```ts
/**
 * Who made a change: the user's name, "Invitee" for public booking pages, otherwise "System".
 * A change an admin made while signed in as the user reads "Admin Name as User Name".
 */
export function actorLabel(actorName: string | null, via: string | null, impersonatorName?: string | null): string {
  if (actorName) return impersonatorName ? `${impersonatorName} as ${actorName}` : actorName;
  return via === "public" ? "Invitee" : "System";
}
```

- [ ] **Step 4: Load the impersonator in the audit viewer**

In `src/server/audit-log.ts`, replace:

```ts
export type AuditEntryView = {
  id: string;
  at: Date;
  actorUserId: string | null;
  actor: string | null;
  actorLabel: string;
```

with:

```ts
export type AuditEntryView = {
  id: string;
  at: Date;
  actorUserId: string | null;
  actor: string | null;
  /** The admin who was signed in as the actor ("Sign in as"), if any. */
  impersonatorUserId: string | null;
  impersonator: string | null;
  /** The actor's name, or "Admin Name as User Name" when an admin was signed in as them. */
  actorLabel: string;
```

Replace:

```ts
        actor_user_id: string | null;
        actor_name: string | null;
        action: string;
```

with:

```ts
        actor_user_id: string | null;
        actor_name: string | null;
        impersonator_user_id: string | null;
        impersonator_name: string | null;
        action: string;
```

Replace:

```ts
             a.actor_user_id, u.name as actor_name, a.action, a.entity_type, a.entity_id, a.via, a.before, a.after
      from app.audit_log a
      left join app.users u on u.id = a.actor_user_id
      where true
```

with:

```ts
             a.actor_user_id, u.name as actor_name, a.impersonator_user_id, iu.name as impersonator_name,
             a.action, a.entity_type, a.entity_id, a.via, a.before, a.after
      from app.audit_log a
      left join app.users u on u.id = a.actor_user_id
      left join app.users iu on iu.id = a.impersonator_user_id
      where true
```

Replace:

```ts
        actorUserId: r.actor_user_id,
        actor: r.actor_name,
        actorLabel: actorLabel(r.actor_name, r.via),
        action: r.action,
        entityType: r.entity_type,
```

with:

```ts
        actorUserId: r.actor_user_id,
        actor: r.actor_name,
        impersonatorUserId: r.impersonator_user_id,
        impersonator: r.impersonator_name,
        actorLabel: actorLabel(r.actor_name, r.via, r.impersonator_name),
        action: r.action,
        entityType: r.entity_type,
```

(`loadBookingHistory()` is not changed: booking history shows the person only, spec D3.)

- [ ] **Step 5: Return the impersonator from the audit API**

In `src/server/api/services/directory.ts`, in `listAudit`, replace the first four lines of the query:

```ts
  const rows = await asCaller(caller, (tx) => tx<{ id: string; created_at: Date; action: string; entity_type: string; entity_id: string | null; actor: string | null; actor_user_id: string | null; via: string | null; before: unknown; after: unknown }[]>`
    select a.id, a.created_at, a.action, a.entity_type, a.entity_id, u.name as actor, a.actor_user_id, a.via, a.before, a.after
    from app.audit_log a left join app.users u on u.id = a.actor_user_id
    where true
```

with:

```ts
  const rows = await asCaller(caller, (tx) => tx<{ id: string; created_at: Date; action: string; entity_type: string; entity_id: string | null; actor: string | null; actor_user_id: string | null; impersonator: string | null; impersonator_user_id: string | null; via: string | null; before: unknown; after: unknown }[]>`
    select a.id, a.created_at, a.action, a.entity_type, a.entity_id, u.name as actor, a.actor_user_id,
           iu.name as impersonator, a.impersonator_user_id, a.via, a.before, a.after
    from app.audit_log a
    left join app.users u on u.id = a.actor_user_id
    left join app.users iu on iu.id = a.impersonator_user_id
    where true
```

and replace:

```ts
    actor: r.actor,
    actorUserId: r.actor_user_id,
    via: r.via,
```

with:

```ts
    actor: r.actor,
    actorUserId: r.actor_user_id,
    /** The admin who was signed in as the actor ("Sign in as"), if any. */
    impersonator: r.impersonator,
    impersonatorUserId: r.impersonator_user_id,
    via: r.via,
```

- [ ] **Step 6: Run the tests to verify they pass**

Run: `pnpm test:unit tests/unit/audit-diff.test.ts`
Expected: PASS, 0 failed.

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/impersonation.test.ts tests/integration/audit-history.test.ts tests/integration/api-mcp.test.ts`
Expected: PASS, 0 failed (`impersonation.test.ts`: `Tests  32 passed (32)`).

- [ ] **Step 7: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 8: Commit**

```bash
git add src/lib/audit-diff.ts src/server/audit-log.ts src/server/api/services/directory.ts tests/unit/audit-diff.test.ts tests/integration/impersonation.test.ts
git commit -F - <<'EOF'
Show "Admin as User" in the audit log for changes made while signed in as someone

Admin > Audit log labels the actor "Admin Name as User Name"; the REST and MCP audit
endpoints return impersonator and impersonatorUserId. Booking history is unchanged, so the
person's own views stay silent.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 10: Internal e2e flow

**Files:**
- Modify: `tests/e2e/internal.spec.ts` (new `test.describe` between the `admin` and `not found` blocks)
- No seed change: `tests/e2e/internal-seed.sql` already has Mike Perticone (admin, `admin-smoke-token`) and Ana Lopez (agent, healthy Outlook).

**Interfaces:**
- Consumes: everything from Tasks 1 to 9; `signIn`, `go`, `visit`, `SHOTS`, `ADMIN` in the spec file.
- Produces: e2e coverage of the spec's E2E section.

- [ ] **Step 1: Write the test**

In `tests/e2e/internal.spec.ts`, insert before `test.describe("not found", () => {`:

```ts
test.describe("admin signed in as an agent", () => {
  test.beforeEach(async ({ page }) => signIn(page, ADMIN!));

  test("signs in as Ana: banner, her dashboard, blocked controls, an audited change, return", async ({ page }) => {
    await go(page, "/admin/users");
    await page.getByRole("button", { name: "Sign in as Ana Lopez" }).click();
    await page.waitForURL(/\/dashboard$/);
    await page.waitForLoadState("networkidle");

    const banner = page.getByRole("status").filter({ hasText: "You're signed in as Ana Lopez (Agent)." });
    await expect(banner).toContainText("Changes are recorded under your name.");
    await expect(banner).toContainText(/\d+ min left\./);
    // Ana's navigation and account: no Admin link.
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Admin" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Ana Lopez/ })).toBeVisible();
    await visit(page, "/dashboard", "impersonation-dashboard");

    // Outlook and API keys stay with Ana.
    await expect(page.getByRole("button", { name: "Disconnect Outlook" })).toBeDisabled();
    await expect(page.getByText("Not available while signed in as someone else.").first()).toBeVisible();
    await go(page, "/settings/integrations");
    await expect(page.getByRole("button", { name: "Create API key" })).toBeDisabled();

    // An allowed change is saved for Ana.
    await go(page, "/availability");
    const date = new Date(Date.now() + 21 * 86400_000).toISOString().slice(0, 10);
    await page.locator('input[name="date"]').fill(date);
    await page.getByRole("button", { name: "Add override" }).click();
    await expect(page.getByText("Marked unavailable for that date.")).toBeVisible();

    await page.getByRole("button", { name: "Return to admin" }).click();
    await page.waitForURL(/\/admin\/users$/);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("status").filter({ hasText: "You're signed in as" })).toHaveCount(0);

    // The change is recorded under the admin's name.
    await go(page, "/admin/audit?action=availability.override_set");
    await expect(page.getByRole("table", { name: "Audit log entries" }).getByText("Mike Perticone as Ana Lopez").first()).toBeVisible();
    await page.screenshot({ path: path.join(SHOTS, "impersonation-audit.png"), fullPage: true });
  });
});
```

- [ ] **Step 2: Seed the e2e database and start the app**

Run:

```bash
scripts/e2e-internal-db.sh btc_sign_in_as_e2e
```

Expected output: `postgres://postgres@127.0.0.1:54329/btc_sign_in_as_e2e`.

Start the dev server in the background (environment as in `docs/internal-ui.md`, "End-to-end smoke tests"; placeholder secrets only):

```bash
APP_BASE_URL=http://localhost:3217 DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_e2e \
  ENTRA_TENANT_ID=00000000-0000-4000-8000-000000000001 ENTRA_CLIENT_ID=00000000-0000-4000-8000-000000000002 \
  ENTRA_CLIENT_SECRET=test TOKEN_ENCRYPTION_KEYS="k1:$(node -e 'console.log(Buffer.alloc(32,7).toString("base64"))')" \
  TOKEN_ENCRYPTION_ACTIVE_KID=k1 IP_HASH_SALT=e2e-ip-hash-salt-000000 CRON_SECRET=e2e-cron-secret-000000 \
  pnpm dev -p 3217 > /tmp/btc-sign-in-as-dev.log 2>&1 &
echo $! > /tmp/btc-sign-in-as-dev.pid
```

Wait until `curl -s -o /dev/null -w '%{http_code}' http://localhost:3217/login` prints `200`.

- [ ] **Step 3: Run the internal e2e suite**

Run:

```bash
E2E_BASE_URL=http://localhost:3217 E2E_APP_BASE_URL=http://localhost:3217 \
  E2E_USER_TOKEN=user-smoke-token E2E_ADMIN_TOKEN=admin-smoke-token E2E_SHOT_DIR=/tmp/btc-sign-in-as-shots \
  pnpm test:e2e:internal
```

When Playwright's bundled Chromium is not installed, also set `CHROMIUM_PATH` to a preinstalled Chromium or Chrome binary, for example `CHROMIUM_PATH="$(command -v chromium || command -v google-chrome)"` (see `playwright.internal.config.ts`).
Expected: all tests pass, including `admin signed in as an agent › signs in as Ana: ...`, with no console errors (the fixture fails a test on any).

- [ ] **Step 4: Stop the dev server**

Run: `kill "$(cat /tmp/btc-sign-in-as-dev.pid)" && rm /tmp/btc-sign-in-as-dev.pid`
Expected: no output; `curl -s http://localhost:3217/login` then fails to connect.

- [ ] **Step 5: Commit**

```bash
git add tests/e2e/internal.spec.ts
git commit -F - <<'EOF'
Cover Sign in as in the internal e2e suite

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

### Task 11: Documentation

**Files:**
- Modify: `docs/internal-ui.md`, `docs/audit-log.md`, `docs/runbook.md`, `docs/PLAN.md`, `docs/api-and-mcp.md`, `README.md`

**Interfaces:**
- Consumes: the behavior of Tasks 1 to 10.
- Produces: documentation only.

- [ ] **Step 1: `docs/internal-ui.md`**

Replace:

```markdown
users (deactivate and reactivate; sign-ins waiting for confirmation, see `docs/calendly-import.md`)
```

with:

```markdown
users (deactivate and reactivate; Sign in as, see [Sign in as](#sign-in-as-admins); sign-ins waiting for confirmation, see `docs/calendly-import.md`)
```

Insert this section before `## Salesforce admin pages`:

````markdown
## Sign in as (admins)

**Admin > Users > Sign in as** opens the app as an active agent or manager for up to 60 minutes, to support them. The button is shown on the rows of active agents and managers other than the admin; admins and deactivated users cannot be signed in as. There is no confirmation and no renewal.

- `startImpersonationAction` (`src/app/(app)/_actions/impersonation.ts`) calls `startImpersonation()` (`src/server/auth/impersonation.ts`). It checks the admin role on the request's own session, ends any open impersonation of that session (`replaced`), inserts an `app.impersonations` row that expires 60 minutes later, writes `user.impersonate_start` and sets the httpOnly cookie `__Host-btc_impersonation` (`btc_impersonation` in development). The admin's own session cookie and row are not changed. It then opens `/dashboard`.
- `getSessionUser()` returns the person, with `impersonator: { id, name, expiresAt }`, while `currentImpersonation()` finds a valid row: open, unexpired, bound to this request's session, the admin still an active admin and the person still an active agent or manager. Pages and actions therefore see and change exactly what the person can, under row-level security, with their navigation. An expired row is ended once (`expired`, audited); any other invalid row is ended as `invalid` and ignored, and the request is the admin again. Sign-out and the daily maintenance cron close expired rows whose cookie the browser had already dropped.
- **Banner.** Every internal page shows "You're signed in as {name} ({role}). Changes are recorded under your name. {N} min left." (`ImpersonationBanner`, rendered on the server) with **Return to admin** (`returnToAdminAction`: ends the impersonation as `returned` and opens Admin > Users).
- **Sign out** while signed in as someone ends the impersonation (`signed_out`) and opens Admin > Users; the admin stays signed in.
- **Silent.** The person is not notified by email, Slack or in the app. Their own views, including booking history, show the change as theirs. Admins and managers see "Admin Name as User Name" in Admin > Audit log.
- **Audit stamp.** Web code passes the `SessionUser` to `withUser()`, which sets `app.impersonator_id` for the transaction; the column default of `app.audit_log.impersonator_user_id` records it on every entry. `audited(fn, user)` also puts it in the audit context for entries written on the service connection. `tests/unit/with-user-actor.test.ts` fails when a file under `src/app` passes an id to `withUser()`.
- **Blocked while signed in as someone.** Refused on the server and disabled in the UI with "Not available while signed in as someone else.":

  | What | Server | UI |
  |---|---|---|
  | Disconnect Outlook | `disconnectOutlookAction` (`requireRealUser()`) | Dashboard calendar card |
  | Connect or reconnect Outlook, any Microsoft sign-in | `/api/auth/login` and `/api/auth/callback` redirect to `/dashboard?error=impersonation_blocked` | Dashboard calendar card, reconnect banner |
  | Create or revoke API keys | `createApiKeyAction`, `revokeMyTokenAction` (`requireRealUser()`); `createMyApiKey()`, `revokeToken()` (`assertNotImpersonating()`) | Settings > Integrations |
  | Disconnect a connected app | `disconnectAppAction`; `disconnectApp()` | Settings > Integrations |
  | Approve an app (OAuth consent) | `decideAuthorization` (`assertNotImpersonating()`) | `/oauth/authorize` shows the reason |
  | Another Sign in as | `startImpersonation()` (`already_impersonating`) | Admin > Users is not reachable |
  | Every admin page and action | `requireAdmin()` sees the person, who is never an admin | No Admin link |

- **Side effects** of allowed changes run as usual and are attributed to the person: invitee emails, Outlook updates through their connection, Salesforce jobs and Slack messages.
````

In the "End-to-end smoke tests" section, replace:

```markdown
The interaction tests change data (they remove a member, approve an alert, create a team and disconnect the admin's Outlook), so recreate the database before each run.
```

with:

```markdown
The interaction tests change data (they remove a member, approve an alert, create a team, disconnect the admin's Outlook and, signed in as Ana, add a date override), so recreate the database before each run. The "admin signed in as an agent" test signs in as Ana from Admin > Users, checks the banner and the disabled Outlook and API key controls, returns to admin and finds "Mike Perticone as Ana Lopez" in the audit log.
```

- [ ] **Step 2: `docs/audit-log.md`**

Replace:

```markdown
| `ip_hash` | Salted hash of the client IP for web changes; raw IPs are never stored |
```

with:

```markdown
| `ip_hash` | Salted hash of the client IP for web changes; raw IPs are never stored |
| `impersonator_user_id` | The admin who was signed in as the actor (**Admin > Users > Sign in as**); null otherwise. Set by the column default from `app.impersonator_id`, which `withUser()` sets for its transaction, or by `writeAudit()` from the audit context (`impersonatorUserId`) for service-connection writes |
```

Replace:

```markdown
| Calendly go-live | `import.calendly.go_live` | `import`, `team` or `user` | Scope, page ids taken live, `skippedNotConnected` (Take everything live) and `liveWithoutCalendar` (rep or team pages taken live without a connected host) |
```

with:

```markdown
| Calendly go-live | `import.calendly.go_live` | `import`, `team` or `user` | Scope, page ids taken live, `skippedNotConnected` (Take everything live) and `liveWithoutCalendar` (rep or team pages taken live without a connected host) |
| Sign in as (Admin > Users) | `user.impersonate_start`, `user.impersonate_end` | `user` (the person signed in as) | Actor: the admin, `web`. Start: `targetRole`, `expiresAt`. End: `reason` (`returned`, `signed_out`, `expired`, `replaced`) and `durationSeconds`. A row ended as `invalid` (the admin or the person lost their role or was deactivated, or the cookie came with another session) gets no end entry |
```

Replace:

```markdown
Pages hold 50 entries, newest first, ordered by `(created_at, id)`.
```

with:

```markdown
Entries made while an admin was signed in as someone show "Admin Name as User Name" in the **Who** column; filter on `user.impersonate` to list the starts and ends. The booking history timeline shows the person only (spec D3). Pages hold 50 entries, newest first, ordered by `(created_at, id)`.
```

Replace:

```markdown
The REST `GET /api/v1/audit` and MCP `list_audit_log` endpoints return the same entries with a `changes` diff.
```

with:

```markdown
The REST `GET /api/v1/audit` and MCP `list_audit_log` endpoints return the same entries with a `changes` diff, and `impersonator` and `impersonatorUserId` when an admin was signed in as the actor.
```

Replace:

```markdown
Tests: `tests/integration/audit-history.test.ts` (one entry per lifecycle path, RLS, viewer filters and pagination), `tests/integration/audit-settings.test.ts` (field diffs), `tests/unit/audit-diff.test.ts`.
```

with:

```markdown
Tests: `tests/integration/audit-history.test.ts` (one entry per lifecycle path, RLS, viewer filters and pagination), `tests/integration/audit-settings.test.ts` (field diffs), `tests/integration/impersonation.test.ts` (Sign in as stamps and labels), `tests/unit/audit-diff.test.ts`.
```

- [ ] **Step 3: `docs/runbook.md`**

Replace:

````markdown
Requires migration `20261202130000_user_offboarding.sql`.

---

## Rollback
````

with:

````markdown
Requires migration `20261202130000_user_offboarding.sql`.

## Sign in as (support)

To see what an agent or manager sees and make changes for them, use **Admin > Users > Sign in as** on their row. It lasts at most 60 minutes and cannot be renewed; start again if needed. The banner at the top of every page shows who you are signed in as and the minutes left. **Return to admin** (or **Sign out**) ends it and returns to Admin > Users; you stay signed in.

- Only active agents and managers can be signed in as; never admins, deactivated users or yourself.
- The person is not notified. Their own views, including booking history, show the change as theirs.
- Not available while signed in as someone: connecting, reconnecting or disconnecting their Outlook, creating or revoking their API keys, disconnecting their connected apps, approving an app, and every admin page. Ask the person to do these themselves.
- Everything else has its normal effects, attributed to the person: invitee emails, Outlook updates through their connection, Salesforce jobs and Slack messages.

**Who acted as whom.** Admin > Audit log shows "Admin Name as Agent Name" in the Who column for every change made while signed in as someone; filter Action on `user.impersonate` for the starts and ends. In SQL:

```sql
select a.created_at, imp.name as admin, act.name as signed_in_as, a.action, a.entity_type, a.entity_id
from app.audit_log a
join app.users imp on imp.id = a.impersonator_user_id
left join app.users act on act.id = a.actor_user_id
order by a.created_at desc
limit 100;
```

Open sessions: `select * from app.impersonations where ended_at is null and expires_at > now();`. To end one at once, for example when a laptop is lost, run `update app.impersonations set ended_at = now(), end_reason = 'invalid' where id = '<id>';` The admin's next request is the admin again. Deactivating the admin also ends it.

Requires migration `20261203120000_impersonation.sql`.

---

## Rollback
````

- [ ] **Step 4: `docs/PLAN.md`**

Replace:

```markdown
| `sessions` | `id` (opaque token hash), `user_id`, `expires_at`, `user_agent`, `ip_hash` | Server-side sessions. Revocable. |
```

with:

```markdown
| `sessions` | `id` (opaque token hash), `user_id`, `expires_at`, `user_agent`, `ip_hash` | Server-side sessions. Revocable. |
| `impersonations` | `id` (cookie token hash), `admin_user_id`, `admin_session_id`, `target_user_id`, `started_at`, `expires_at`, `ended_at`, `end_reason` | Admin "Sign in as" (section 6.1). At most 60 minutes, bound to the admin's session. |
```

Replace:

```markdown
- Content Security Policy, HSTS, and `server-only` imports on every secret-bearing module so they cannot be bundled for the client.

## 7. Phases
```

with:

```markdown
- Content Security Policy, HSTS, and `server-only` imports on every secret-bearing module so they cannot be bundled for the client.

### 6.1 Admin "Sign in as" (2026-12-03)

Admins can sign in as an active agent or manager for at most 60 minutes to support them (spec `docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md`). A server-side `app.impersonations` row bound to the admin's own session, referenced by a second httpOnly cookie, makes `getSessionUser()` return the person, so RLS and every page apply unchanged. Outlook, sign-in, API keys, connected apps, OAuth consent and admin pages are blocked. The person is not notified; every audit entry records the admin in `audit_log.impersonator_user_id`, and Admin > Audit log shows "Admin as User".

## 7. Phases
```

- [ ] **Step 5: `docs/api-and-mcp.md`**

The `- **Access changes.**` bullet ends with the sentence below, which occurs once in the file. Replace:

```markdown
Disabling a client revokes its connections.
```

with:

```markdown
Disabling a client revokes its connections.
- **Sign in as.** API keys and OAuth tokens always act as their owner. An admin signed in as someone in the web app cannot create or revoke that person's keys, disconnect their apps or approve an app for them. Audit entries from `GET /audit` and `list_audit_log` include `impersonator` and `impersonatorUserId` when an admin was signed in as the actor.
```

- [ ] **Step 6: `README.md`**

Replace:

```markdown
| `/api/cron/maintenance` | daily 04:17 UTC | Purge expired sessions,
```

with:

```markdown
| `/api/cron/maintenance` | daily 04:17 UTC | Record the end of expired Sign in as sessions, purge expired sessions,
```

In the Operations section, replace (the sentence occurs once in the file):

```markdown
**Reactivate** restores the account, not the keys. Requires migration `20261202130000_user_offboarding.sql`.
```

with:

```markdown
**Reactivate** restores the account, not the keys. Requires migration `20261202130000_user_offboarding.sql`.
- **Sign in as.** **Admin > Users > Sign in as** opens the app as an active agent or manager for up to 60 minutes, for support. Their Outlook, API keys, connected apps and admin pages are blocked; the person is not notified; every change is recorded in the audit log as "Admin Name as User Name". Requires migration `20261203120000_impersonation.sql`. See [`docs/runbook.md`](docs/runbook.md) ("Sign in as (support)").
```

In the Audit log section, replace:

```markdown
managers and admins see everything at **Admin > Audit log** (`/admin/audit`), which managers can open read-only.
```

with:

```markdown
managers and admins see everything at **Admin > Audit log** (`/admin/audit`), which managers can open read-only. Changes an admin makes while signed in as someone (**Admin > Users > Sign in as**) read "Admin Name as User Name".
```

- [ ] **Step 7: Check the documentation for slang and broken anchors**

Run: `grep -n "Sign in as" docs/internal-ui.md docs/audit-log.md docs/runbook.md docs/PLAN.md docs/api-and-mcp.md README.md | wc -l`
Expected: at least `12`.

Run: `grep -n "#sign-in-as-admins" docs/internal-ui.md`
Expected: one link line; the heading `## Sign in as (admins)` produces that anchor.

- [ ] **Step 8: Commit**

```bash
git add docs/internal-ui.md docs/audit-log.md docs/runbook.md docs/PLAN.md docs/api-and-mcp.md README.md
git commit -F - <<'EOF'
Document Sign in as for admins, support and the audit log

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

- [ ] **Step 9: Prepare the Jira and Confluence text (after deploy)**

The spec puts the Confluence Admin guide and Jira after deploy, and this workflow must not use MCP tools, so do not post anything. Put this text in the final report for the owner to enter manually:

Jira (new ticket or comment, professional tone):

```
Summary: Admin "Sign in as" (impersonation with guardrails)
Status: Implemented and tested on the feature branch; not deployed.
Changes: Admin > Users > Sign in as opens the app as an active agent or manager for at most 60 minutes. Banner with Return to admin. Outlook, sign-in, API keys, connected apps, OAuth consent and admin pages are blocked. The user is not notified. Audit log records the admin on every change (audit_log.impersonator_user_id) and shows "Admin as User"; new actions user.impersonate_start and user.impersonate_end.
Systems and files: migration supabase/migrations/20261203120000_impersonation.sql (app.impersonations, audit_log.impersonator_user_id); src/server/auth/{impersonation,cookies,session}.ts; src/server/db/client.ts; src/server/audit.ts; src/app/(app)/_actions/impersonation.ts; auth routes; dashboard, settings and OAuth guardrails; Admin > Users; audit viewer and API.
Testing: tests/integration/impersonation.test.ts (32 tests), tests/unit/impersonation.test.ts, tests/unit/with-user-actor.test.ts, internal e2e "admin signed in as an agent"; full unit, integration and e2e suites, typecheck and lint pass.
Deploy: apply the migration before the code deploys (additive).
```

Confluence Admin guide (new section "Sign in as"): use the text of the `docs/runbook.md` section "Sign in as (support)" without the SQL block.

---

### Task 12: Full verification

**Files:** none changed.

**Interfaces:**
- Consumes: the whole branch.
- Produces: evidence that the suites pass.

- [ ] **Step 1: Typecheck and lint**

Run: `pnpm typecheck && pnpm lint`
Expected: both exit 0 with no errors.

- [ ] **Step 2: Unit tests**

Run: `pnpm test:unit`
Expected: PASS, 0 failed.

- [ ] **Step 3: Integration tests**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration`
Expected: PASS, 0 failed (every file, including `impersonation.test.ts` with 32 tests).

- [ ] **Step 4: Internal e2e on a fresh database**

Repeat Task 10, Steps 2 to 4 (recreate `btc_sign_in_as_e2e`, start `pnpm dev -p 3217`, run `pnpm test:e2e:internal`, stop the server).
Expected: all tests pass with no console errors.

- [ ] **Step 5: Regression check of the unchanged surfaces**

Run: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_sign_in_as_it pnpm test:integration tests/integration/public-booking-routes.test.ts tests/integration/booking.test.ts tests/integration/api-mcp.test.ts tests/integration/mcp-batch.test.ts tests/integration/public-listing.test.ts`
Expected: PASS, 0 failed (public pages, the booking engine, REST and MCP behave as before).

- [ ] **Step 6: Clean up the test databases**

Run: `psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists btc_sign_in_as_it with (force)" -c "drop database if exists btc_sign_in_as_e2e with (force)"`
Expected: no output.

- [ ] **Step 7: Confirm the tree is clean**

Run: `git status --short`
Expected: no output. If `next dev` rewrote its block in `AGENTS.md`, `AGENTS.md` itself says to commit that change with the work, so commit it on its own:

```bash
git add AGENTS.md
git commit -F - <<'EOF'
Update the Next.js agent notes written by next dev

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
EOF
```

---

## Spec coverage

| Spec section | Tasks |
|---|---|
| Decisions D1 to D4 | 2 (eligibility, 60 minutes), 3 (no renewal, silent start), 7 and 8 (guardrails), 9 (history stays silent) |
| Approach (server-side record, second cookie, `getSessionUser()` returns the target, expiry needs no cookie restore) | 3 |
| Data model (table, indexes, RLS, grant, policy, `impersonator_user_id`) | 1 |
| Server modules (`startImpersonation`, `endImpersonation`, `currentImpersonation`, `getSessionUser`, `requireRealUser`, `assertNotImpersonating`, `withUser`) | 1, 3 |
| Audit (database-level stamp, actor object, static test, service paths, integration test for event type, booking cancel and time off, new actions, "Admin as Target", rep views silent) | 1, 4, 9, 11 |
| Guardrails 1 to 7 with a test each | 3 (5, 6, 7), 7 (1, 2), 8 (3, 4) |
| Sign out and return | 5, 6 |
| UI (Admin > Users button, banner, navigation) | 5, 7, 8 |
| Errors and edge cases table | 3 (every row), 6 (expiry at sign-out) |
| Side effects | 4 (normal effects kept), 11 (documented) |
| Testing (integration, unit, e2e, regression) | 1 to 10, 12 |
| Documentation (internal-ui, audit-log, runbook, PLAN, README, Confluence and Jira after deploy) | 11 |
