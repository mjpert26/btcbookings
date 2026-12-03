# Internal UI (employee and admin)

English-only pages under `src/app/(app)` plus the sign-in page. Server components by default; mutations are server actions validated with Zod.

## Routes

| Route | Access | Purpose |
|---|---|---|
| `/login` | public | Microsoft sign-in, `?error=` codes, `?signedOut=1` notice, `?returnTo=<path>` (set when a signed-out visitor opens an internal page; see [Sign-in return path](#sign-in-return-path)) |
| `/` | public | Signed-in users are redirected to `/dashboard`; everyone else sees the public home page (email lookup and "New here?", see `docs/home-page.md`). Staff sign in at `/login`. |
| `/dashboard` | user | Next 7 days, calendar status (reconnect or disconnect Outlook), booking link, teams |
| `/bookings`, `/bookings/[id]` | user (RLS) | Upcoming/past, filters, detail, history timeline, host cancel, Outlook failures per host with **Retry Outlook change** for admins |
| `/event-types`, `/new`, `/[id]`, `/[id]/variants` | owner or team admin | Editor, questions, host pool, public links (English and `/es`), Spanish variants and inheritance |
| `/availability` | user | Weekly hours, time off (add, list current and upcoming blocks with the bookings inside them, delete), date overrides, booking preferences |
| `/teams`, `/teams/[id]` | user; roster for team admins | Members (add, pause, unpause, remove manual members), settings, team admins (admins), distribution, membership log |
| `/admin/audit` | admin, manager (read-only) | Audit log with filters, keyset pagination and field-level diffs (see `docs/audit-log.md`) |
| `/admin/time-off` | admin; manager (read-only, notes hidden) | Everyone's current and upcoming time off, filterable by person (`?user=<id>`, linked from Admin > Users). Admins add time off for the chosen person, in that person's time zone, and delete any block |
| `/admin/**` (other pages) | admin | Overview, sync status (`/admin/sync`, see `docs/queue-slack-sync.md`), new team, queue sync (with per-team sync status and bookings to review), Slack channels and user group, Salesforce settings, bulk settings (`/admin/salesforce/bulk`) and jobs (`/admin/salesforce/jobs`, `?status=problem`, `?booking=<id>`), users (deactivate and reactivate; Sign in as, see [Sign in as](#sign-in-as-admins); sign-ins waiting for confirmation, see `docs/calendly-import.md`), integrations, webhooks (`/admin/webhooks`, see `docs/webhooks.md`), integration settings (`/admin/settings`, see `docs/settings.md`), home page routing (`/admin/home-routing`, see `docs/home-page.md`), import, errors (`/admin/errors`, see `docs/error-log.md`) |

Authorization is checked on the server in every page and action (`requireUser` / `requireAdmin` / `requireCapability`, then RLS through `withUser`). Hidden UI is never the control. `src/app/(app)/admin/layout.tsx` requires `audit.read`; every admin page other than the audit log and time off lives in the `(admin-only)` route group, whose layout requires a global admin. The time-off page also requires `time_off.read_all` and shows add and delete controls only with `time_off.manage_all` (admins); its actions call `requireAdmin()`. The admin navigation shows managers only the audit log and time off.

## Patterns

- **Forms:** `ActionForm` (`src/components/ui/Form.tsx`) wraps `useActionState`. Actions return `ActionState` (`src/lib/form-state.ts`); field errors are keyed by field name and read by `Input`, `Select`, `Textarea`, `Checkbox`, `Switch`. Success messages go to the layout toast region so they survive revalidation.
- **Admin and roster actions delegate to the back-end modules.** `src/app/(app)/admin/_actions/{sync,slack,salesforce}.ts` and the roster actions in `src/app/(app)/teams/_actions.ts` parse the form with Zod and call `src/server/sync/admin.ts`, `src/server/slack/admin.ts` or `src/server/salesforce/admin.ts`. Those functions authorize (RLS plus an admin or team-admin check) and write the audit entry in the same transaction as the change, so these actions never write audit rows themselves. Actions that own their writes (event type editor, availability, booking preferences, team settings and member settings) write a field-level diff with `writeAuditDiff()` in the same transaction; see `docs/audit-log.md`. Calls are wrapped in `audited()` (`src/server/ui/admin.ts`), which attaches the request's ip hash to every audit entry through `withAuditContext()` (`src/server/audit.ts`). `adminError()` turns the modules' errors (`SyncAdminError`, `SlackAdminError`, `ForbiddenError`, `NotFoundError`, `SfSettingsValidationError`, `SlackNotConfiguredError`) into form errors.
- **Jobs from user actions:** `app_user` cannot insert into `app.jobs`. Roster changes enqueue their Slack jobs (only for teams with a Slack channel or user group linked) and any booking reassignment through security-definer functions (`app.enqueue_membership_slack_sync`, `app.enqueue_member_reassignments`) inside the same transaction; they check that the caller is a team admin and wrote the membership event. Slack resyncs use the service connection after an admin check (`fullResync`).
- **Host cancel:** `src/server/booking/host-actions.ts`. Status change under RLS, then `booking_hosts.active = false` and the `graph_event_delete` / `email_send` jobs with the service connection. Safe to repeat.
- **Insert without RETURNING:** the SELECT policies on `event_types` and `availability_schedules` call security-definer functions that cannot see a row inserted by the same statement, so `INSERT ... RETURNING` fails under RLS. Generate the id with `randomUUID()` instead (covered by `tests/integration/host-actions.test.ts`).
- **Cross-user reads for team admins:** Outlook connection status of team members and team member counts are read with the service connection after the team-admin check, selecting only the status or aggregate columns.
- **Variants:** pages import `resolveVariant` from `src/server/scheduling/resolve.ts`. Toggling a group adds or removes it from `child.overrides` and copies the parent's values when a group becomes overridden. `sf_settings` is admin-only; inheriting again deletes the variant's own Salesforce row.

## Time off

Time off is entered on `/availability` (own blocks) and `/admin/time-off` (admins, any active user). Both forms use `TimeOffForm` and `TimeOffList` (`src/components/app/TimeOff.tsx`, `src/components/app/TimeOffList.tsx`). The **All day** switch chooses between whole days (start and end date) and a time window (start and end date and time; the end date defaults to the start date). Input is read in the person's zone (`timeOffZone()`: default schedule zone, else profile zone) by `parseTimeOff()` in `src/lib/time-off.ts`, which also validates the range, the 366-day maximum, past ends and the 200-character note.

The actions (`addTimeOffAction`, `deleteTimeOffAction` in `src/app/(app)/availability/_actions.ts`; `adminAddTimeOffAction`, `adminDeleteTimeOffAction` in `src/app/(app)/admin/_actions/time-off.ts`) call `createTimeOff()` and `deleteTimeOff()` in `src/server/time-off/index.ts` inside `withUser()`. Those functions enforce the limit of 100 upcoming blocks per person (under a per-person advisory lock), insert or delete the row and write the audit entry in the same transaction. On success the action returns `warnings` in its `ActionState`: one line per confirmed upcoming booking inside the new block (time in the block's zone and invitee name). The form shows them in a warning notice; the list shows them under each block. Existing bookings are never changed.

## Roster changes

All membership changes from the UI go through `src/server/sync/admin.ts`, which writes a `membership_events` row and enqueues `slack_membership_sync` and `slack_usergroup_sync` for it (when the team has the matching Slack link) in the same transaction:

| Change | Function | Who | Notes |
|---|---|---|---|
| Pause, unpause | `manualMemberOverride(actor, memberId, status, note, { teamId, checkOnboarding: true })` | team admins, admins | Pause sets `paused_reason = 'admin_override'`, which sync never reinstates. Unpause sets `active`, or `pending_onboarding` without a signed-in user and healthy Outlook connection. When the team's `removal_policy` is `reassign`, a pause enqueues `booking_reassign` for the member's future confirmed bookings on that team (as primary or collective host, excluding bookings imported from Calendly), like a queue removal. |
| Add manual member | `addManualMember(actor, teamId, email)` | team admins, admins | Company domains only. Not allowed on `salesforce_queue` teams. |
| Remove manual member | `removeManualMember(actor, memberId, { teamId })` | team admins, admins | Manual members only, and only without upcoming bookings on the team; queue members can only be paused. The event and Slack job are written before the row is deleted. |
| Create team | `createTeam(actor, input)` | admins | `/admin/teams/new`. |

## Admin overview

`/admin` counts come from `loadAdminCounts()` (`src/server/ui/overview.ts`): open `sync_alerts` (`resolved_at is null`), dead `sf_lead_create` jobs (`sf_lead_jobs.status = 'dead'`, with failed jobs in the hint), `team_slack_channels` whose `health` is not `ok`, and active users whose `calendar_connections.status` is `broken`.

The **Dead jobs, last 7 days** card shows dead jobs per kind (`loadDeadJobCounts()`; reminders cancelled with their booking or host are not counted) and lists up to 25 dead Outlook event and email jobs (`listRetryableDeadJobs()`): an Outlook upsert is left out once a newer upsert exists for its booking, and an Outlook removal once its host is an active host of the live booking again. **Retry** (`retryDeadJobAction` in `src/app/(app)/admin/_actions/jobs.ts`, `retryDeadJob()` in `src/server/alerts/retry.ts`) calls `app.retry_dead_job()`, which checks the admin role and re-queues the job to run now with a full new set of attempts (`attempts` plus the kind's usual `max_attempts`). It refuses other kinds, jobs that are not dead, cancelled reminders and superseded removals. Audited as `job.retry`.

## Outlook failures on a booking

The booking detail page shows a dead Outlook job next to the host whose calendar it left wrong: **Outlook event failed** (dead upsert, primary host without an event), **Outlook update failed** (dead upsert, primary host with an event) or **Outlook could not remove the event** (dead delete for a host who left the booking). The data comes from `app.booking_outlook_upsert_job()` and `app.booking_outlook_delete_failures()`, security-definer functions that return the job to anyone who can read the booking, because `app.jobs` is admin-only. Admins get **Retry Outlook change** (the same action as the Admin overview); others see a note that an admin can retry it. The host also gets an email about the failure (see `docs/runbook.md`, "Outlook event job dead").

## Users: deactivate and reactivate

`/admin/users` lists each user's upcoming hosted bookings (`upcomingHostedBookings()` in `src/server/auth/admin.ts`) and marks an inactive user who still hosts bookings with **Reassign**. **Deactivate** opens a confirmation that states what ends and how many upcoming bookings the user hosts; `setUserActiveAction` calls `setUserActive()`, which, in one `withUser` transaction, checks the admin role, locks the active admins (two admins cannot deactivate each other), sets `is_active`, calls `app.admin_revoke_user_access()` (sessions, unused OAuth codes, API keys and OAuth tokens) and writes `user.deactivate` with the counts. **Reactivate** does the reverse (`user.reactivate`); revoked keys stay revoked. An admin cannot deactivate themselves, and the last active admin has neither button. Bookings are not moved; see `docs/runbook.md` ("Offboarding").

## Sign in as (admins)

**Admin > Users > Sign in as** opens the app as an active agent or manager for up to 60 minutes, to support them. The button is shown on the rows of active agents and managers other than the admin; admins and deactivated users cannot be signed in as. There is no confirmation and no renewal.

- `startImpersonationAction` (`src/app/(app)/_actions/impersonation.ts`) calls `startImpersonation()` (`src/server/auth/impersonation.ts`). It checks the admin role on the request's own session, locks that session's row (so two quick clicks or two tabs start one after the other), ends any open impersonation of that session (`replaced`), inserts an `app.impersonations` row that expires 60 minutes later, writes `user.impersonate_start` and sets the httpOnly cookie `__Host-btc_impersonation` (`btc_impersonation` in development). The admin's own session cookie and row are not changed. The unique index `impersonations_one_open_per_session` allows one open row per session. It then opens `/dashboard`.
- `getSessionUser()` returns the person, with `impersonator: { id, name, expiresAt }`, while `currentImpersonation()` finds a valid row: open, unexpired, bound to this request's session, the admin still an active admin and the person still an active agent or manager. Pages and actions therefore see and change exactly what the person can, under row-level security, with their navigation. An expired row is ended once (`expired`, audited); any other invalid row is ended as `invalid` and ignored, and the request is the admin again. Sign-out and the daily maintenance cron close expired rows whose cookie the browser had already dropped.
- **Banner.** Every internal page shows "You're signed in as {name} ({role}). Changes are recorded under your name. {N} min left." (`ImpersonationBanner`) with **Return to admin** (`returnToAdminAction`: ends the impersonation as `returned` and opens Admin > Users). The banner and the navigation are in the `(app)` layout, which does not re-render on client-side navigation, so:
  - the banner is a client component that counts down itself: the layout passes the milliseconds left as measured on the server (a wrong client clock does not matter), the first render shows the server's minutes (no hydration mismatch), the count updates every 15 seconds, and at the end it refreshes the route, which ends the impersonation on the server and shows the admin again. Any refresh passes a new measure and the count restarts from it. The layout keys the banner by the end time (`expiresAt`), not by the measure, so a refresh updates it in place and keyboard focus on **Return to admin** is kept; a new Sign in as mounts a new banner;
  - `SignedInAsWatcher`, mounted for admins and while signed in as someone, announces who the tab shows (`signedInAsState()`) on a `BroadcastChannel` whenever it changes; another tab that hears a different state refreshes, so Sign in as and Return to admin reach every open tab. Each tab refreshes at most once per announced state: the other tabs announce the same state again as their own refreshes commit, and those repeats are ignored until the tab's own state changes, so the number of refreshes grows with the number of tabs, not with its square. When a tab becomes visible or focused again (at most every 5 seconds, and not while the browser reports it is offline), it asks `GET /api/auth/state` (`src/app/api/auth/state/route.ts`, `Cache-Control: no-store`), which returns only `{ "state": signedInAsState(user) }` for the request's session user, or `{ "state": null }` without a valid session, and refreshes only when that is a state other than its own (`signedInAsStateChanged()`). This covers changes no tab announced, such as a row ended on the server. A failed check, a non-OK status and any other response are ignored and the tab is not refreshed: a `router.refresh()` that fails (offline, a 5xx, a new deployment) makes Next.js reload the whole page, which would lose unsaved input on any page.
- **Sign out** while signed in as someone ends the impersonation (`signed_out`) and opens Admin > Users; the admin stays signed in.
- **Silent.** The person is not notified by email, Slack or in the app. Their own views, including booking history, show the change as theirs. Admins and managers see "Admin Name as User Name" in Admin > Audit log.
- **Audit stamp.** Web code runs user-scoped queries through `withSessionUser(user, ...)` (`src/server/db/client.ts`), which takes only the `SessionUser` and calls `withUser()` with it; `withUser()` sets `app.impersonator_id` for the transaction, and the column default of `app.audit_log.impersonator_user_id` records it on every entry. `audited(fn, user)` also puts it in the audit context for entries written on the service connection. Under `src/app`, the compiler refuses a bare id for `withSessionUser()`, ESLint (`no-restricted-imports` in `eslint.config.mjs`) refuses importing `withUser` under any name, and `tests/unit/with-user-actor.test.ts` checks both and fails on any mention of `withUser` there.
- **Blocked while signed in as someone.** Refused on the server and disabled in the UI with "Not available while signed in as someone else.":

  | What | Server | UI |
  |---|---|---|
  | Disconnect Outlook | `disconnectOutlookAction` (`requireRealUser()`) | Dashboard calendar card |
  | Connect or reconnect Outlook, any Microsoft sign-in | `/api/auth/login` and `/api/auth/callback` redirect to `/dashboard?error=impersonation_blocked` | Dashboard calendar card, reconnect banner |
  | Create or revoke API keys | `createApiKeyAction`, `revokeMyTokenAction` (`requireRealUser()`); `createMyApiKey()`, `revokeToken()` (`assertNotImpersonating()`) | Settings > Integrations |
  | Disconnect a connected app | `disconnectAppAction`; `disconnectApp()` | Settings > Integrations |
  | Approve an app (OAuth consent) | `decideAuthorization` (`assertNotImpersonating()`) | `/oauth/authorize` shows the reason |
  | Another Sign in as | `startImpersonation()` (`already_impersonating`) | Admin > Users is not reachable |
  | Admin-only pages and actions | The `(admin-only)` layout and `requireAdmin()` see the person, who is never an admin | No Admin link |

  Signed in as a manager, the manager's read-only **Audit log** and **Time off** (`/admin/audit`, `/admin/time-off`, capabilities `audit.read` and `time_off.read_all`) stay available and appear in the navigation, as they do for the manager. Time off changes there still call `requireAdmin()` and are refused.

- **Side effects** of allowed changes run as usual and are attributed to the person: invitee emails, Outlook updates through their connection, Salesforce jobs and Slack messages.

## Salesforce admin pages

- **Lead routing** (`/admin/salesforce/lead-routing`) counts pages "without Salesforce settings" (no own or inherited row; their bookings never reach Salesforce) and links to **Apply settings in bulk**.
- **Bulk settings** (`/admin/salesforce/bulk`): choose the settings and the target pages, preview, then apply (`previewSfSettingsBulk()`, `applySfSettingsBulk()`). The preview shows each page's partner extras badges, and **Replace existing settings** keeps each page's partner extras unless the settings turn them on (`docs/partner-extras.md`). Its count of pages without settings includes only pages that need a row of their own, so it can differ from the Lead routing count while inheriting variants' parents have none. Details: `docs/n8n-workflows.md` ("Bulk settings").
- **Partner extras** (a page's Salesforce settings, after "Follow-up in Salesforce", and the same fields in **Bulk settings**): **Log skipped converted Leads in Salesforce** (needs the Lead source (ISO), except with "Always create a new Lead", where it is disabled and not used), **Email the partner when a new Lead is created** (with "Update the invitee's Lead only" a hint says it is never sent there, because no Lead is created), **Check for duplicates and email the partner**, and the recipient fields **Partner recipients** (up to 5, one per line; required when an email switch is on), **BCC (optional)** (up to 3, comma-separated) and **Reply-To (optional)**. The recipient fields are always shown. Errors are reported on `partnerEmailTo`, `partnerEmailBcc`, `partnerEmailReplyTo` and `logSkippedConverted`. **Lead routing** shows the badges "Skip log", "Partner email" and "Duplicate check" in the Lead handling cell. **Salesforce jobs** lists the partner check and the partner email notes of each lead job's result under its Lead status. Details: `docs/partner-extras.md`.
- **Salesforce jobs** (`/admin/salesforce/jobs`): **Retry** per job; **Retry all N failed jobs** (`requeueSfJobsAction`, `requeueSfLeadJobs()`), confirmed first, re-queues up to 500 failed or dead jobs 10 seconds apart; **Jobs of this booking** filters to one booking (`?booking=<id>`), and the button then retries only that booking's jobs. Under the Lead status each job lists its result (`leadJobResultLines()` in `src/server/salesforce/job-result.ts`): the skip reason, the problems n8n reported (for example a failed Skipped Converted log row), what the partner duplicate check found and one line per partner email note (queued, already queued, or not sent with the reason).
- Each of these pages and a page's own Salesforce settings show **Bookings cannot be sent to Salesforce yet** (`N8nLeadNotice`, `src/server/salesforce/readiness.ts`) while the n8n signing secret is missing or unreadable or the lead webhook URL is unusable.

## Calendly go-live

Admin > Import counts ready pages **waiting for Outlook** (no connected host could take them; for a collective page, a required host is not connected). **Take everything live** skips them and reports how many; **Go live** on a rep or team row asks before taking such pages live (`GoLiveWithoutOutlook`). `goLiveImportedPages()` returns a `GoLiveResult` (`live`, `skipped`, `liveWithoutCalendar`). See `docs/calendly-import.md`, section 4.

## Sign-in return path

`src/proxy.ts` runs before every page request (its matcher excludes `/api/`, `/_next/` and `/.well-known/`). It redirects GET and HEAD requests for page paths with capitals to the lowercase path (308; manage links, APIs, MCP and OAuth keep their case), passes the path to the root layout for `<html lang>` (`x-btc-url`), and records the path and query in `x-btc-request-path`, replacing any client value. `requireUser()` sends a signed-out visitor to `/login?returnTo=<path>`, and the path is checked with `safeReturnTo()` before sign-in returns there, so deep links such as reminder links to a booking survive sign-in. The proxy does no authentication. Next.js allows one proxy file: add any new internal section inside its matcher (`tests/unit/request-path.test.ts` checks every internal section).

## Outlook disconnect

The dashboard calendar card has **Disconnect Outlook** (with confirmation). `disconnectCalendar()` (`src/server/graph/disconnect.ts`) deletes the Graph subscription (best effort), sets the connection to `disconnected`, clears the access and refresh tokens, the delta link and the subscription fields, and writes a `calendar.disconnect` audit entry. Signing in again with "Reconnect Outlook" restores it.

## Slack preview and health

The Slack page's preview (`?preview=<config id>`) calls `previewChannel()`, which reads the channel's real members from Slack; nothing is changed. **Check health** calls `checkChannelHealth()` (`conversations.info`). Both need a Slack bot token (`SLACK_BOT_TOKEN` at Admin > Settings or in Vercel); without it the page shows "Slack is not configured" instead of the preview.

## React Bits

`src/components/reactbits/` holds adaptations of React Bits Pro items, credited in each file: `silk-waves-tw` (raw WebGL port, sign-in background, lazy loaded), `3d-letter-swap-tw` (CSS keyframes, sign-in headline) and the `stats-4` block (stat cards with a count-up). All respect `prefers-reduced-motion` and add no dependencies.

## End-to-end smoke tests

`tests/e2e/internal.spec.ts` runs against a running app and a disposable database seeded with `tests/e2e/internal-seed.sql`. The seed holds three sessions: `user-smoke-token` (Ana Lopez, a regular user who is team admin of Funding Advisors), `admin-smoke-token` (Mike Perticone, global admin) and `broken-smoke-token` (Bob Smith, broken Outlook connection). It also holds Carla Diaz (agent), Mara Manager (manager) and Ivan Inactive (deactivated agent), without sessions, for the Sign in as tests. `sessions.id` is the SHA-256 hex of the raw token; the dev cookie is `btc_session`.

```bash
scripts/e2e-internal-db.sh                     # recreates btc_e2e_internal, prints its DATABASE_URL
# The session cookie is btc_session only outside production (production uses __Host-, which needs https).
APP_BASE_URL=http://localhost:3100 DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_e2e_internal \
  ENTRA_TENANT_ID=00000000-0000-4000-8000-000000000001 ENTRA_CLIENT_ID=00000000-0000-4000-8000-000000000002 \
  ENTRA_CLIENT_SECRET=test TOKEN_ENCRYPTION_KEYS="k1:$(node -e 'console.log(Buffer.alloc(32,7).toString("base64"))')" \
  TOKEN_ENCRYPTION_ACTIVE_KID=k1 IP_HASH_SALT=e2e-ip-hash-salt-000000 CRON_SECRET=e2e-cron-secret-000000 \
  pnpm dev -p 3100 &
E2E_USER_TOKEN=user-smoke-token E2E_ADMIN_TOKEN=admin-smoke-token E2E_SHOT_DIR=/tmp/shots \
  E2E_INTERNAL_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_e2e_internal \
  CHROMIUM_PATH=/path/to/chrome pnpm test:e2e:internal
```

The interaction tests change data (they remove a member, approve an alert, create a team, disconnect the admin's Outlook and, signed in as Ana, add a date override), so recreate the database before each run. The "admin signed in as an agent" tests first check that Admin > Users offers Sign in as on Ana's, Carla's and Mara's rows but not on the admin's own row or Ivan's. The next one signs in as Ana from Admin > Users, checks the banner and the disabled Outlook and API key controls, returns to admin and finds "Mike Perticone as Ana Lopez" in the audit log. The next ones check, with Playwright's fake clock, that the banner counts down and keeps counting across nav-link navigation, that the app shows the admin again once the hour is over (this one sets the row's expiry in the database through `E2E_INTERNAL_DATABASE_URL`, which must point at the app's database, and is skipped without it), that focusing a tab whose row was ended in the database (also through `E2E_INTERNAL_DATABASE_URL`) shows the admin again without a reload, that a second tab follows Sign in as and Return to admin without a reload, that a refresh (triggered by a state announced from another document) keeps keyboard focus on Return to admin, so Enter still returns to Admin > Users, and restarts the count from the server's measure, that with four tabs open (one on Admin > Settings, whose refresh redirects) each other tab refreshes exactly once per Sign in as and per Return to admin, and that Sign out while signed in as Mara returns to Admin > Users with the admin still signed in. The "admin returning to a tab" tests type into an Admin > Settings field, make the state check fail (offline, unreachable, or a 504 for every request), focus the tab and check that the URL, the document and the typed text are unchanged and that no refresh was made; with nothing changed, a focus checks once and does not refresh. Slack, n8n and Graph are not configured in this setup; the tests accept the "not configured" messages for the Slack preview, health check and Sync now.

For an app on another port, set `E2E_BASE_URL` (where Playwright opens pages, default `http://localhost:3100`) and `E2E_APP_BASE_URL` (the app's `APP_BASE_URL`, which the public link check expects) to the same origin. Stop the dev server after the run.

Both e2e suites fail a test when a page logs a browser console error or throws an uncaught exception, such as a hydration mismatch (`tests/e2e/fixtures.ts`). A test that expects an error lists it with `test.use({ allowedConsoleErrors: [/pattern/] })`.
