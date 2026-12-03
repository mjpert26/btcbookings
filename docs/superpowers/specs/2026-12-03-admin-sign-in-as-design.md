# Admin "Sign in as": design

Status: approved by the owner on 2026-12-03. Implementation follows `docs/superpowers/plans/2026-12-03-admin-sign-in-as.md`.

## Purpose

Admins support reps and managers during and after the Calendly cutover. "Sign in as" lets an admin see the app exactly as a given rep or manager sees it and make changes on their behalf, without knowing their password and without the rep being involved.

## Decisions (owner)

| # | Decision |
|---|---|
| D1 | The admin can act as the user with guardrails. They can see and change everything the user can (schedule, booking pages, time off, bookings), except the blocked actions listed below. |
| D2 | Only active users with role `user` (shown as "Agent") or `manager` can be signed in as. Admins and deactivated users cannot. |
| D3 | Silent. The user is not notified by email, Slack or in the app. The audit log is the record. |
| D4 | Hard time limit of 60 minutes per "sign in as". There is no sliding renewal. |

## Approach

The approach is a server-side impersonation record bound to the admin's own session. The admin's session cookie and `app.sessions` row are not changed. A second, httpOnly cookie holds a random token. Its SHA-256 hash is the id of a row in a new table, `app.impersonations`. That row names the admin, the admin's session, the target user and an expiry.

When the request's own session belongs to that admin and the impersonation row is valid, `getSessionUser()` returns the target user. Every page and server action already reads the user from `requireUser()` and runs queries through `withUser(user.id, ...)`. They therefore see and change exactly what the target user can, under row-level security, with no page-by-page work.

Expiry needs no cookie restore. An expired, ended or invalid row is ignored, and the request is simply the admin again.

Rejected alternatives:
- **A signed "act as" cookie with no server record.** It is harder to revoke and expire, and it trusts client state.
- **Admin-only "view as" screens.** These duplicate every page and cannot act.

## Data model

New migration `supabase/migrations/20261203120000_impersonation.sql`. It only adds objects.

```sql
create table app.impersonations (
  id text primary key,                         -- sha256 hex of the cookie token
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
-- Admins may read the history (for Admin > Audit log context); no app_user writes.
grant select on app.impersonations to app_user;
create policy impersonations_admin_select on app.impersonations for select to app_user using (app.is_admin());

alter table app.audit_log add column impersonator_user_id uuid references app.users (id) on delete set null;
```

- All writes to `app.impersonations` go through the service connection, in the server code described below.
- `app.audit_log.impersonator_user_id` is set by `writeAudit()` from the request context (see Audit).
- Existing audit-log RLS policies are unchanged. Admins and managers already read the log, and the new column adds no person data beyond a user id.

## Server modules

`src/server/auth/impersonation.ts` (new, `server-only`). It exports these functions.

**`startImpersonation(admin: SessionUser, targetUserId: string)`**
- It requires that:
  - `admin.role === 'admin'`;
  - the request is not already impersonating;
  - the admin's own session is valid.
- It loads the target with `service()`. The target must exist, have `is_active`, have role `user` or `manager`, and not be the admin.
- In one transaction it:
  1. ends any open impersonation of the same admin session with `end_reason = 'replaced'`;
  2. inserts the row with `expires_at = now() + 60 minutes`;
  3. calls `writeAudit()` with action `user.impersonate_start`, actor the admin, entity `user` and the target id, `after = { targetRole, expiresAt }`, and `via = 'web'`.
- It sets the cookie `__Host-btc_impersonation` in production or `btc_impersonation` in development: httpOnly, Secure in production, SameSite=Lax, path `/`, maxAge 3600.
- It returns the target id.
- Failures return typed reasons: `not_admin`, `already_impersonating`, `target_not_found`, `target_inactive`, `target_is_admin`, `self`.

**`endImpersonation(reason: 'returned' | 'signed_out')`**
- It marks the current row `ended_at = now()` with the reason.
- It writes `user.impersonate_end` with actor the admin, entity the target, and `after = { reason, durationSeconds }`.
- It deletes the cookie.
- It is idempotent.

**`currentImpersonation()`**
- It reads the cookie.
- It returns `{ id, adminUserId, adminName, targetUserId, expiresAt }` only when all of these hold:
  - the row exists, is not ended and has `expires_at > now()`;
  - `admin_session_id` equals the hash of the current session cookie, and that session is valid;
  - the admin is still active with role `admin`;
  - the target is still active with role `user` or `manager`.
- If the row exists but has expired, it marks it `ended_at = now()` with `end_reason = 'expired'` and writes `user.impersonate_end` with reason `expired`. This happens once, guarded by `ended_at is null` in the update.
- For any other invalid state it marks the row ended with `end_reason = 'invalid'`, writes no audit entry, and returns null.
- It may not set cookies, because it runs in server components. A stale cookie is harmless: it is ignored, and `endImpersonation` or the next start removes it.

**`getSessionUser()`** (`src/server/auth/session.ts`)
- It keeps its current behavior for the admin's own session.
- When `currentImpersonation()` returns a record, it returns the target user's `SessionUser`, loaded like `loadActiveUser`.
- In that case `impersonator: { id, name }` is set. Otherwise `impersonator` is `null`.
- Add `impersonator` to `SessionUser`. API and MCP token users always have `impersonator: null`.

**`requireRealUser()`, `assertNotImpersonating()`**
- `assertNotImpersonating()` throws or redirects with `?error=impersonation_blocked` when `user.impersonator` is set.
- It is used by every blocked action below.

**`withUser`**
- No signature change.
- For the audit stamp, the request context carries the impersonator (see Audit).

## Audit

- The stamp is applied at the database level, so it does not depend on each caller remembering it.
  - `withUser(actor, fn)` accepts either a user id string (unchanged behavior) or an actor object `{ id: string; impersonator?: { id: string } | null }`, such as a `SessionUser`. When `actor.impersonator` is set, it also runs `select set_config('app.impersonator_id', <admin id>, true)` in the transaction.
  - The column `app.audit_log.impersonator_user_id` defaults to `nullif(current_setting('app.impersonator_id', true), '')::uuid`. Every `writeAudit()` inside that transaction is therefore stamped.
  - Web code (server actions, route handlers and server components under `src/app`) passes the `SessionUser` object instead of `user.id`. A static test fails if any file under `src/app` calls `withUser(` with a `.id` argument.
  - Web writes that go through `service()` or `serviceTx()` instead of `withUser` must pass the impersonator explicitly. `writeAudit()` takes `impersonatorUserId` from the audit context (`AuditContext` gains `impersonatorUserId?: string`) and writes it when it is set. The plan lists every such path.
  - An integration test fails if a web write made while impersonating lands without the stamp. It covers at least an event type change, a booking cancel and a time-off change.
- New actions:
  - `user.impersonate_start` (after: targetRole, expiresAt)
  - `user.impersonate_end` (after: reason, durationSeconds)

  Document both in `docs/audit-log.md`.
- Admin > Audit log and every place that shows an actor name show "Admin Name as Target Name" when `impersonator_user_id` is set. Managers see the same text, because the audit log is already visible to them.
- The rep's own views show nothing about impersonation (D3). This includes any history view a rep can open, such as booking history: an impersonated change appears there as made by the rep, as today. Admins and managers can still see the impersonator in the audit log.

## Guardrails (blocked while impersonating)

Each of these calls `assertNotImpersonating()` server-side. Each is also hidden or disabled in the UI, with the hint "Not available while signed in as someone else".

1. **Outlook.** Connecting, reconnecting or disconnecting the user's Outlook calendar. This covers any route or action that starts the Entra authorize flow or removes `app.calendar_connections`. Find all of them (dashboard actions, `/api/auth/login` when reached with a session, settings).
2. **Sign-in routes.** While a valid impersonation exists, `/api/auth/login` and `/api/auth/callback` must not create a session for anyone. Reaching them ends the impersonation first, or refuses.
3. **API keys.** Creating or revoking the user's API keys (settings).
4. **OAuth/MCP.**
   - The OAuth authorize consent at `/oauth/authorize`, and any code or token issuance tied to the session user, is refused while impersonating.
   - Dynamic client registration and token endpoints are not session-based and are unaffected.
5. **Nested impersonation.** `startImpersonation` while impersonating is refused.
6. **Admin pages and actions.** These are already refused, because the target is never an admin and `requireAdmin()` checks the effective user. Add a test.
7. **Deactivation and role changes of anyone.** These are already admin-only, so they are covered by 6.

The plan must list every route and action found for 1 to 4, with file paths. A test per item covers the server-side refusal.

## Sign out and return

- **Return to admin.** A button in the banner is a server action. It runs `endImpersonation('returned')` and redirects to `/admin/users`.
- **Sign out while impersonating.** `/api/auth/logout` ends the impersonation (`signed_out`), clears its cookie and redirects to `/admin/users`. The admin stays signed in, because "sign out" while impersonating means "stop being this user".
- **Signing out from the admin's own session.** Today this deletes the session row. That cascades to the impersonation rows, and the impersonation cookie is also deleted.

## UI

- **Admin > Users** (`src/app/(app)/admin/(admin-only)/users/page.tsx`)
  - A "Sign in as" button on each row where the user is active with role `user` or `manager`.
  - It is not shown for admins, for deactivated users or for the admin's own row.
  - It submits a server action. The action calls `startImpersonation` and redirects to `/dashboard`.
  - There is no confirmation dialog. The banner makes the state obvious, and the action is easily reversed.
- **Banner.** In the signed-in app layout, at the top of every page while `user.impersonator` is set:
  - text: "You're signed in as {Target name} ({role label}). Changes are recorded under your name. {N} min left."
  - a "Return to admin" button;
  - a distinct warning colour from the brand tokens;
  - accessible: a landmark region named "Signed in as"; only the sentence is a status (`role="status"`), so the minutes left are not re-read every minute, and a visually hidden polite live region announces 5 and 1 minutes left;
  - it does not move focus.
  - The minutes left are rendered on the server. An optional small client component may refresh the count. It must not cause hydration errors, because e2e fails on console errors.
- **Navigation.** It shows the target's navigation, so the role-based menu is unchanged. The admin link is absent because the target isn't an admin.

## Errors and edge cases

| Case | Result |
|---|---|
| The admin is deactivated or demoted during impersonation | The next request ignores the row and marks it `invalid`. The admin's own session then fails as usual, because a deactivated admin's sessions were already revoked. |
| The target is deactivated or demoted to admin during impersonation | The next request ignores the row and marks it `invalid`. The admin is themselves again. |
| An impersonation cookie is presented with a different session cookie (a copied cookie) | Ignored, because `admin_session_id` does not match. |
| Two tabs | Same session, same impersonation. Return in one tab ends it for both. |
| Expiry while a form is open | The submit runs as the admin. Server actions that check ownership refuse or act on the admin's own data. This is acceptable, and the banner warns about the time left. |
| API and MCP requests | Never impersonated. Token users have `impersonator: null`. |

## Side effects

Actions taken while impersonating have their normal effects:
- emails to merchants;
- Outlook updates through the target's existing connection;
- Salesforce jobs;
- Slack, when it is enabled.

These are attributed to the target, the same as if they had acted. The audit stamp records the admin. Document this in the admin guide.

## Testing

**Integration** (`tests/integration/impersonation.test.ts`), using an injected cookie jar or the session helpers already used in tests.
- **Starting.** Start as an admin succeeds. Starting is refused for:
  - an admin target;
  - an inactive target;
  - self;
  - a non-admin starter;
  - a starter who is already impersonating.
- **Effective user.** While impersonating, `getSessionUser()` returns the target with `impersonator` set. RLS-scoped reads return only the target's rows; check bookings and event types.
- **Audit stamp.**
  - A web write made while impersonating stores `impersonator_user_id` (pick at least two different write paths: an event type change and a booking cancel).
  - Start and end entries are written.
- **Ending.**
  - Expiry: an expired row is ignored, `end_reason = 'expired'` is written once, and the user is the admin again.
  - Invalidation: deactivating or demoting the target, deactivating or demoting the admin, and a mismatched session all make the row ignored.
- **Guardrails.** One test per blocked action (Outlook connect and disconnect, API key create and revoke, OAuth authorize, nested start, an admin action).
- **Logout and return.** Logout while impersonating ends the impersonation and keeps the admin session. Return ends it.

**Unit.** Banner formatting (minutes left) and the target eligibility predicate.

**E2E (internal suite).** An admin signs in as a seeded agent and sees the banner and the agent's dashboard. They edit something allowed and see it saved. The blocked Outlook and API key controls are disabled. Return to admin takes them back to `/admin/users`. The audit log shows "Admin as Agent". The run must have no console errors.

**Regression.**
- Public pages, the public booking engine, the REST API and MCP behave the same.
- `SessionUser` consumers compile with the new field.

## Documentation

- `docs/internal-ui.md`: the Sign in as flow, the banner, the blocked actions.
- `docs/audit-log.md`: the new actions and the `impersonator_user_id` column.
- `docs/runbook.md`: support use, and how to see who acted as whom.
- `docs/PLAN.md`: a short section.
- `README.md`: a features line.
- Confluence Admin guide and Jira, after deploy.
