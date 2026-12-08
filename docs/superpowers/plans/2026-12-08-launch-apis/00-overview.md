# Launch APIs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the launch APIs of the approved design in one release with 9dbd167: host swap with Outlook, email, Slack, audit and Salesforce owner sync; reschedules that keep a swapped host; the Salesforce Lead link and Lead Create live; a time off API; merchant and rep no-shows with disputes, reporting and webhooks; and the cancellation-after-start rule, all behind admin-only API and MCP, RLS, the jobs outbox and audit.

**Architecture:** Package A first lays every foundation (all migrations with RLS tests, switches, job kinds and enqueue helpers, the Salesforce job lane with circuit breakers, the n8n Lead Actions contract and client, retry service, audit actions, webhook constants, booking API fields, and registration points). Packages B to K then build in parallel, each on its own branch and worktree, each editing only the files this document assigns to it, against the shared contracts fixed below. Package L merges B to K, runs every suite, the concurrency and rollback checks, and the reviews.

**Tech Stack:** Next.js 16 App Router (async `params`, `cookies()`, `headers()`; `proxy.ts`), React 19, Postgres 16 via `postgres` (porsager) with RLS in schema `app`, Zod 4, Luxon, next-intl (invitee emails), Tailwind v4 brand tokens, Vitest (unit and integration projects), Playwright (internal e2e suite), n8n workflow JSON with offline tests.

## Global Constraints

Every task of every package file implicitly includes this section and the Shared contracts below.

### Source of truth

- Spec: `docs/superpowers/specs/2026-12-08-launch-apis-design.md`, approved by the owner on 2026-12-08 (revision 3). Section 19 holds the owner's answers, section 3.7 the per-page setting `sync_owner_on_host_change`, section 20 the work packages. Where this plan and the spec differ, this plan's "Decisions this plan adds" list explains why; anything else unclear goes to the orchestrator, not to a guess.
- Research notes (read-only, may be cited, never copied into the repository with merchant data): `/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad/launch-apis/` (`app-booking.md`, `app-sf.md`, `app-misc.md`, `n8n.md`, `salesforce.md`, `golive.md`, `go-live-checklist.md`, `n8n-raw/`, `n8n-scripts/`, `sf-scripts/`).
- Phasing (owner, Q5): everything ships in one release with 9dbd167, deployed in two pushes on the same evening. Switches are off at deploy and turned on as in spec 18.1.

### Switches and deploy values (spec section 12, verbatim)

| Key | Values | Deploy value | Effect |
|---|---|---|---|
| `REP_NO_SHOW_MODE` | `off`, `record`, `notify` | `off` | 6.3 and 6.4 |
| `REP_NO_SHOW_SINCE` | ISO instant | empty | Required when the mode is not `off`; the sweep ignores meetings that ended before it; on save, not more than 24 hours in the past |
| `REP_NO_SHOW_SF_TASK` | `on`, `off` | `on` | In `notify` mode, whether the Salesforce Task is written (Q10) |
| `SF_LEAD_OWNER_SYNC` | `on`, `off` | `off` | 3.1 and 3.3. Global kill switch; each page also needs `sync_owner_on_host_change` (3.7) |
| `SF_LEAD_ID_MATCH` | `on`, `off` | `off` | 4.3 |

Code constants (not settings): late-assignment threshold 2 hours, `BTC_MEETING_STATUS_DETAIL =
"Meeting Booked"`, breaker threshold 5 failures and pause 5 minutes.

Scope: there is no separate pilot list. Owner sync needs owner mode `assigned_host` and the per-page
setting `sync_owner_on_host_change` (3.7), and rep checks
need a Lead from Lead Create, and both come from B4 settings rows, which are applied in waves (test
pages, then pilot pages, then the rest). The B4 waves are the scope.

Env: `N8N_LEAD_ACTION_WEBHOOK_PATH` (section 7). `vercel.json`: the new cron.

In this plan: `N8N_LEAD_ACTION_WEBHOOK_PATH` defaults to `/webhook/btc-scheduler/lead-action`; the new cron is `/api/cron/salesforce-jobs` every minute (the ninth cron). Read the switches only through `launchSwitches()` / `launchSwitchesIn(db)` (contract C3); while `REP_NO_SHOW_SINCE` is missing the effective mode is `off`.

### Who may do what (spec section 1, verbatim)

Server checks are authoritative; the UI only hides what a role cannot use.

| Action | Admin | Team admin | Active host of the booking | Manager | API / MCP |
|---|---|---|---|---|---|
| Swap host | Any booking, any eligible user (A2) | Bookings of their team's pages, to active members of that team; cannot override "unavailable" | No | No | Admin keys; MCP cannot force |
| Check host availability | Yes, full detail | Same scope as swap; time off and out of office shown as "unavailable" | No | No | Admin keys |
| Re-sync Salesforce owner | Yes | No | No | No | No |
| Cancel after the start | Yes, with a reason | No | No | No | Admin keys, with a reason |
| Mark or undo merchant no-show | Any time | No | From start to end + 7 days | No | Admin keys |
| Clear or keep a rep no-show | Yes | No | No | No | Admin keys (clear) |
| See no-shows on a booking | All bookings, all rows | Team pages; rep rows only in `notify` mode | Own bookings; rep rows only in `notify` mode | All rows, read only | Admin keys |
| No-show report (`/admin/no-shows`) | Yes | No | No | Read only | No |
| Team Distribution card counts | All | Merchant no-shows and `notify`-mode rep no-shows of their team | No | All | No |
| Time off API | Yes | No | No | No | Admin keys |
| Lead Id on a booking, lookup by Lead Id | Yes | No | No | No | Admin keys |
| Salesforce user override, Salesforce job retry | Yes | No | No | No | No |

An admin signed in as someone has that person's rights (the session user), as everywhere else, except
that swaps and merchant no-show marks and undos are refused while signed in as someone (A23).

### Decisions that constrain code (spec, verbatim)

| # | Topic | Decision in this design |
|---|---|---|
| A1 | "By API" | The REST API and MCP stay admin-only (`canUseIntegrations`, checked per request), as reviewed in 9dbd167. "By API" means an admin key. Team admins and reps use the booking page buttons. The owner kept the API admin-only for launch (Q6). |
| A2 | Swap targets | Admin: any active user with a healthy Outlook connection. Team admin: active members (`team_members.status = 'active'`) of the page's team who are active users with a healthy Outlook connection. The Salesforce parking owner is not a BTC concern at swap time (section 3.2). |
| A3 | Swap checks | Hard blocks (never overridable): booking imported, not live, already started; target inactive, already an active host, no healthy Outlook connection, BTC double booking; host changed since the request started. Soft conflicts: Outlook busy, Outlook could not be checked live, outside working hours (admins and team admins may override), time off or out of office (only admins may override). Daily caps are not checked. |
| A4 | Forcing | "Assign anyway" (web) and `force: true` (REST) require a reason of 3 to 500 characters. MCP cannot force. The booking history shows that the swap was forced and which kinds of conflict were overridden (codes only); the reason and conflict times are in an admin-only audit entry. Every forced swap is posted to the admin Slack channel. |
| A5 | Flagged bookings | Can be swapped. The swap sets `status = 'confirmed'` and clears `flagged_reason`. The previous reason is kept in the audit entry. |
| A6 | Round-robin credit | The new host gets `recordRoundRobin` only the first time they are assigned this booking (no earlier `booking_hosts` row) and only when they are a member of the page's team. The old host is not debited. |
| A7 | Host notices | Both hosts are emailed on every swap, regardless of `notify_host_by_email`. The removed host's email carries no merchant contact details or answers. Slack DMs follow `SLACK_HOST_DMS`. |
| A8 | Salesforce owner sync scope | When a manual swap changes the primary host, the page's Salesforce settings have owner mode `assigned_host` and the per-page setting "Change the Salesforce Lead owner when the host changes" (`sync_owner_on_host_change`, off by default, 3.7) turned on, and the global switch `SF_LEAD_OWNER_SYNC` is on. The job syncs the Lead owner to whoever is the primary host when it runs (level-triggered). Partner protection is checked when the job runs. Automatic queue reassignments are optional item O1. The open "Meeting Booked" Task moves with the Lead. |
| A9 | Owner change guard | Change the owner only when the Lead is owned by a Salesforce user who maps to anyone who has been a host of this booking or of the bookings it was rescheduled from, a queue, or the integration user. Otherwise skip with `owner_changed_elsewhere`, shown to admins. Owner decision (Q4): owner sync is a per-page setting (A8, 3.7); within it this guard stays, and an admin can override it for one booking with "Re-sync Salesforce owner" (3.6). |
| A10 | Imported Calendly bookings | Excluded from swaps, owner changes, merchant no-shows and rep no-show checks. |
| A11 | Lead Id on an API booking | Stored in its own column (`sf_lead_id_requested`) and used for lookup at once. Lead Create uses it only while `SF_LEAD_ID_MATCH` is on, after the updated workflow has passed its tests. n8n refuses to write when the Lead's email or phone does not match the invitee. Not found, converted or mismatched: the lead job ends `skipped` with a visible reason and nothing is written; a Lead is never created in its place while the switch is on. While the switch is off, the booking is sent to Lead Create exactly as an API booking without the field is today. |
| A12 | Merchant no-show | Marked or undone by any active host of the booking from its start until 7 days after its end, and by admins at any time. Not by team admins, page owners or managers. Not while an admin is signed in as someone. Allowed while a rep no-show is recorded: the rep record then becomes "disputed" for admin review. Not written to Salesforce, no Slack. |
| A13 | Rep no-show attribution | The active primary host at check time, and only when that rep owned the Salesforce Lead at the meeting start. Not when the primary got the booking through a forced swap, or was assigned it by any reassignment less than 2 hours before the start. Collective co-hosts are not charged. |
| A14 | Bookings that cannot be evaluated | Recorded as "not evaluated" with a reason, never as a rep no-show: no confirmed Lead, Lead deleted or merged, rep not found in Salesforce, Lead owned by someone else at the start, Lead booked for a different meeting time, Lead converted outside the window, Status Detail no longer "Meeting Booked" before the meeting, other open records with the same email, history missing or inconsistent, booking flagged, cancelled after the start, forced or late assignment, Outlook event never created. |
| A15 | Rep no-show and time off | A rep cannot be put on a meeting over time off except by an admin's forced swap, which is not evaluated (A13). Time off added after a normal assignment: still evaluated; the evidence says so and an admin can clear the record. |
| A16 | Rep no-show rollout | Mode switch `off`, `record`, `notify`. `record` rows are visible to admins and managers only, enforced by RLS; no DM, admin post, Salesforce Task or webhook. Deploy with `off`. (Owner: confirmed, Q2.) |
| A17 | Rep no-show rule | Rep no-show only when, at check time, the Lead is not converted, its Status Detail is still "Meeting Booked", and between the meeting start and 30 minutes after its end no non-integration user changed Status or Status Detail and no "Meeting No Show" stamp was set. (Owner: confirmed Status or Status Detail, Q1.) |
| A18 | Clearing and disputes | Admins can clear a rep no-show with a reason, or keep a disputed one. (Owner: clearing confirmed, Q3. Q7 stays open until before `notify`.) |
| A19 | Rep no-show Task | On the Lead only. Subject "BTC Scheduler: Rep No-Show [<bookingId>]", Status Completed, owner the rep, TaskSubtype Task, Type Other, no call fields. Converted Lead at Task time: no Task. On clear, the Task is renamed "(cleared)", not deleted. Switch `REP_NO_SHOW_SF_TASK` (Q10). |
| A20 | Salesforce user mapping | New owner and charged rep: by email in n8n (Username first, then Email, active Standard users only, ambiguous is an error), with an admin-set override per BTC user. Guard and Task move: every user, active or not, whose Email or Username equals a host's email, plus overrides. Lead Create and the shared writer keep their plain Email lookup (documented gap, O12). |
| A21 | Cancellation after the start | Only admins can cancel a booking once it has started, with a reason of at least 3 characters. Enforced in the server action and by a database trigger. Outlook deletions or moves of a started meeting no longer cancel or flag the booking. |
| A22 | Reschedule after a swap | A manually swapped host is kept when the booking is rescheduled (any path). The new time is checked against the kept hosts' own availability. |
| A23 | Sign in as | Swaps and merchant no-show marks and undos are refused while an admin is signed in as someone, as Outlook actions already are. |
| A24 | n8n jobs | All n8n job kinds run on their own cron lane with a circuit breaker, so a slow n8n or Salesforce never delays confirmation emails, Outlook or Slack. |
| A25 | Webhooks | Merchant no-show events can go to any endpoint. Rep no-show events are a separate pair of events that only unscoped endpoints can subscribe to. All no-show events use a slim body without invitee contact details, answers, notes or reasons. |
| A26 | Privacy in the swap check | Callers who are not managers see time off and out-of-office conflicts as "unavailable", without times. |

### Privacy rules

- Public pages, manage pages, invitee emails and webhooks never show Salesforce Ids, emails of non-assigned members, weights, tiers or internal flags. The REST API and MCP are admin-only, so `BookingSummary.salesforce` may carry Ids there.
- No-show webhooks use the slim body (contract C11): no invitee name, email, phone, answers, location, notes, undo or clear reasons, mode, or Salesforce Ids. Rep events go to endpoints not limited to a team only (constraint, form and dispatcher).
- The removed host's email and DM carry no merchant email, phone or answers. Admin channel posts carry no invitee details and no reason text.
- Force and override reasons live only in admin-only audit entries (`booking_swap.*`); booking history shows collapsed conflict codes only.
- Record-mode rep rows (`booking_no_shows.mode = 'record'`) and `rep_no_show_checks` are visible to managers and admins only, enforced by RLS in every query (bookings list, API, Distribution card). Nothing in a host's answer or a booking entry reveals a record-mode row (`rep_no_show.*` entries are admin-only).
- n8n requests carry Ids, picklist values, UTC times and employee emails only; job results and attempt logs carry Ids and reason codes, never names, emails, tokens or merchant data. Never log tokens, secrets, or request bodies that contain them.

### Migration rules

- New SQL files in `supabase/migrations/` named `YYYYMMDDHHMMSS_description.sql`, applied in file-name order; never edit a migration that is applied to Supabase; add a new one. Package A writes all eight launch migrations (`20261209120000` to `20261209120700`); no other package adds a migration without the orchestrator's approval (if one is unavoidable it takes the next free name after `20261209120700` that the orchestrator assigns).
- All additive so 1958095 and 9dbd167 run on the new schema; the one intended exception is the cancel guard (spec 6.8, 18.3).
- Every new table: `alter table ... enable row level security` plus exactly the `app_user` grants and policies of the spec. Column grants for new `app.bookings` columns. SECURITY DEFINER functions: `set search_path = app, pg_temp`, `revoke all ... from public`, `grant execute ... to app_user` only where the spec says.
- Spec section 13 (verbatim; Package A's file names are final):

| File | Contents | Lock handling |
|---|---|---|
| `20261209120000_sf_lead_link.sql` | `bookings.sf_lead_id_requested`, `bookings.sf_lead_matched_by` + column grants; `event_type_sf_settings.sync_owner_on_host_change boolean not null default false`; `bookings_sf_lead_id_idx`, `bookings_sf_lead_id_requested_idx` (`if not exists`); `app.salesforce_user_links` with RLS (`is_admin()` for all commands) and grants | Indexes built first by hand with `create index concurrently`; column adds inside `set local lock_timeout = '3s'` |
| `20261209120100_host_swap.sql` | `booking_hosts.assigned_at` (added nullable, then `set default now()`), `booking_hosts.assignment` with its check; `app.swap_host_role`, `app.can_swap_booking_host`; `app.outlook_delete_superseded(uuid, uuid, text)` (the 2-argument function is unchanged) | Column adds inside `lock_timeout` |
| `20261209120200_cancel_after_start.sql` | `app.guard_cancel_after_start()` and its trigger | `lock_timeout` |
| `20261209120300_no_shows.sql` | `app.rep_no_show_checks`, `app.booking_no_shows`, RLS (mode-aware select policy), grants, SECURITY DEFINER functions (6.2, 6.5), webhook trigger, `bookings_end_check_idx` (`if not exists`) | Index built first by hand concurrently; foreign keys to `app.bookings` inside `lock_timeout` |
| `20261209120400_webhook_no_show_events.sql` | Replaces the two event checks; adds `webhook_endpoints_rep_events_unscoped`; 4-argument `app.enqueue_booking_webhook` | `lock_timeout`; deliveries check `not valid`, then `validate constraint` |
| `20261209120500_sf_jobs.sql` | `app.sf_jobs` (security invoker, grant select), `app.retry_sf_job`, `app.retry_sf_jobs`, `app.circuit_breakers` (RLS on, no grants) | None |
| `20261209120600_api_idempotency_keys.sql` | `app.api_idempotency_keys` with RLS, grants and policies | None |

The `jobs_skip_imported_bookings` trigger is not changed (A10).

- Applied by hand before the feature deploy, each followed by its `public.app_migrations` row; `20261203180000` still goes after the deploy. Indexes on `app.bookings` are built by hand first with `create index concurrently if not exists` (the files use `if not exists`); column adds run under `set local lock_timeout = '3s'`.

### API rules

- REST (`/api/v1`) and MCP stay admin-only (`apiRoute()`, `authenticateBearer`, `canUseIntegrations`, 120 requests per minute); MCP tools are filtered by capability as today. Errors are `{ "error": { "code", "message", "details" } }` with the codes and statuses of contract C8. Writes run as the caller (`asCaller` / `inCallerContext`) so audit records `via` = `api` or `mcp`.
- Idempotency keys are scoped to the caller with `apiIdempotencyKey(callerUserId, key)` (contract C8).
- MCP cannot force a swap; `reassign_booking_host` has no `force` or `reason` in its schema and is DESTRUCTIVE with `openWorldHint: true`.

### Repository conventions (CLAUDE.md)

- Next.js 16: read `node_modules/next/dist/docs/` before an unfamiliar API. Signed-in work: `withSessionUser(user, ...)` with the user from `requireUser()` (ESLint refuses `withUser` under `src/app`). Webhooks, cron, the public engine: `service()` / `serviceTx()`, validating everything and selecting only needed columns. Postgres via `postgres`; no ORM; always `app.table_name`. Luxon for time math; store UTC `timestamptz`; never the `Date` local getters for business logic. Zod for every external input. Admin changes call `writeAudit()` (or the booking helpers) in the same transaction. Side effects through `app.jobs` (`enqueue()` in the transaction), handlers registered in `src/server/jobs/registry.ts`. next-intl only for public pages and invitee emails; internal UI English only. Tailwind brand tokens from `src/app/globals.css` and `src/theme/brand.ts`.
- `pnpm typecheck` and `pnpm lint` pass at the end of every task that touches code. Tests: TDD (failing test first), unit tests for pure logic, integration tests against the package's own database, injected `fetch` (never real network).
- Code comments and docs: plain, professional, concise.

### Process rules

- Never push, deploy, or touch production (Supabase production, Vercel, n8n server, Salesforce, Slack, email). No MCP tools at all. Local commands only. The pre-freeze SOQL run, the n8n test-URL runs and every Salesforce check of spec 16.3 belong to the owner and operations track, not to a package.
- Postgres 16 on `127.0.0.1:54329`, user `postgres`, no password (`/home/user/btcbookings/scripts/local-db.sh start`). Never use the databases `btc_scheduler_test` or `btc_scheduler`, and never `DATABASE_URL` from the environment: every command runs with `env -u DATABASE_URL` and an explicit `TEST_DATABASE_URL` or `DATABASE_URL` for the package's own database.
- Disk is limited: never run `pnpm build` in a package worktree (package L runs it once on the merged branch). Stop dev servers and drop e2e databases when a package finishes.
- Commits: plain professional English, never name an AI model, ending with exactly:

  ```
  Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
  Claude-Session: https://claude.ai/code/session_01Thy9kGTLyXqaSfZzg5Tudv
  ```

- Confluence and Jira only after the owner confirms (organization rule); package K writes repository docs only.

### Decisions this plan adds (where the spec is silent or would conflict with the code)

1. **Settings migration.** `app.integration_settings` checks its keys, so the five switches need `20261209120700_launch_settings_keys.sql` (not in the spec's section 13 table).
2. **`booking_swap` audit entries are admin-only.** The spec says they are admin-only through `audit_log_select`, but that policy is `app.is_manager()`. Migration `20261209120100` changes it to `app.is_manager() and (entity_type is distinct from 'booking_swap' or app.is_admin())`. Other admin-only entity types (`rep_no_show`, `sf_job`) stay readable by managers, who may see every no-show row (spec 1).
3. **`app.can_swap_booking_host(p_booking)`**, a 1-argument overload ("some target is possible"), for the booking page button.
4. **SQLSTATEs.** Besides the spec's BTC20, BTC21, BTC23 and BTC24, the no-show functions raise BTC22 (not live) and BTC25 (imported) so REST can answer 409 `not_live` and `imported`; `P0002` for a booking the caller cannot read, `42501` for admin-only functions, `22023` for bad input.
5. **Retry budgets.** `app.retry_sf_job` and `app.retry_sf_jobs` take an optional `p_extra_attempts` (default 12 for `rep_no_show_check`, 8 otherwise); the TypeScript wrappers pass `sfLeadMaxAttempts()` or 12. `app.retry_dead_job` and `app.booking_outlook_delete_failures` use the delete job's `payload.role` when present.
6. **Lane failures.** Handlers on the Salesforce lane throw `RetryAfterError` (or a subclass such as `N8nTransientError`) only for transient n8n failures; the lane counts exactly those towards the breaker. Defers and permanent failures do not count; any success resets the breaker.
7. **Stubs.** Handler, DM template, slot and service stubs that Package A creates keep their final names and signatures; job handler and DM stubs throw `DeferJobError` (1 hour) so an early job waits instead of failing; the swap service stub throws.
8. **No-show webhooks fail closed.** Until package H's slim body lands, the dispatcher skips the four no-show events (`skipped: no_show_body_unavailable`).
9. **API fields in A.** `BookingSummary.salesforce`, `flaggedReason`, `noShows`, `repNoShowCheck` and the `salesforceLeadId` and `noShow` list filters are implemented by A (they only read A's columns and tables), so E and J never edit the list query. E adds `salesforceLeadId` to the schedule path; J reuses `noShowFilterSql()` in the web list.
10. **Booking page.** Server actions of the new booking page features live next to the page in per-package files (`change-host-actions.ts`, `merchant-no-show-actions.ts`, `rep-no-show-actions.ts`, `salesforce-owner-actions.ts`) instead of `src/app/(app)/bookings/_actions.ts`, which stays H's (cancel). Each still uses `requireUser()`, `assertNotImpersonating(user)` where the spec says, Zod, `audited(..., user)` and `revalidatePath` of the booking, `/bookings` and `/dashboard`.
11. **Effective mode.** While `REP_NO_SHOW_SINCE` is missing, rep no-show checks are off whatever `REP_NO_SHOW_MODE` says, and Admin > Settings refuses the combination.
12. **Reason labels** live in `src/lib/launch-reasons.ts` (A); packages show them and never rename a code.

---

## Build resources

The orchestrator assigns these exactly; use them everywhere.

| WP | Name | Branch | Worktree | Created from | Integration DB (`TEST_DATABASE_URL`) | e2e port | e2e DB |
|---|---|---|---|---|---|---|---|
| A | Foundations | `launch-apis` | `/home/user/btcbookings/.claude/worktrees/launch-apis` | itself | `btc_test_wp_a` | 3101 | `btc_e2e_wp_a` |
| B | Host swap core | `launch-apis-wp-b` | `/home/user/btcbookings/.claude/worktrees/lapi-b` | commit where A merged | `btc_test_wp_b` | 3102 | `btc_e2e_wp_b` |
| C | Swap UI and messages | `launch-apis-wp-c` | `/home/user/btcbookings/.claude/worktrees/lapi-c` | same | `btc_test_wp_c` | 3103 | `btc_e2e_wp_c` |
| D | n8n Lead Actions | `launch-apis-wp-d` | `/home/user/btcbookings/.claude/worktrees/lapi-d` | same | `btc_test_wp_d` | 3104 | `btc_e2e_wp_d` |
| E | Lead link and Lead Create | `launch-apis-wp-e` | `/home/user/btcbookings/.claude/worktrees/lapi-e` | same | `btc_test_wp_e` | 3105 | `btc_e2e_wp_e` |
| F | Owner sync | `launch-apis-wp-f` | `/home/user/btcbookings/.claude/worktrees/lapi-f` | same | `btc_test_wp_f` | 3106 | `btc_e2e_wp_f` |
| G | Time off API | `launch-apis-wp-g` | `/home/user/btcbookings/.claude/worktrees/lapi-g` | same | `btc_test_wp_g` | 3107 | `btc_e2e_wp_g` |
| H | Merchant no-shows, disputes, cancel rule | `launch-apis-wp-h` | `/home/user/btcbookings/.claude/worktrees/lapi-h` | same | `btc_test_wp_h` | 3108 | `btc_e2e_wp_h` |
| I | Rep no-show checker | `launch-apis-wp-i` | `/home/user/btcbookings/.claude/worktrees/lapi-i` | same | `btc_test_wp_i` | 3109 | `btc_e2e_wp_i` |
| J | Lists and reporting | `launch-apis-wp-j` | `/home/user/btcbookings/.claude/worktrees/lapi-j` | same | `btc_test_wp_j` | 3110 | `btc_e2e_wp_j` |
| K | Docs and verification | `launch-apis-wp-k` | `/home/user/btcbookings/.claude/worktrees/lapi-k` | same | `btc_test_wp_k` | 3111 | `btc_e2e_wp_k` |
| L | Integration and review | `launch-apis-wp-l` | `/home/user/btcbookings/.claude/worktrees/lapi-l` | same, then merges B to K | `btc_test_wp_l` | 3112 | `btc_e2e_wp_l` |

Package A builds directly on `launch-apis` (`/home/user/btcbookings/.claude/worktrees/launch-apis`). Integration databases are `postgres://postgres@127.0.0.1:54329/<name>`.

### Creating a package worktree (B to L)

```bash
cd /home/user/btcbookings
A_COMMIT=<the commit where Package A was merged into launch-apis, given by the orchestrator>
git worktree add .claude/worktrees/lapi-<letter> -b launch-apis-wp-<letter> "$A_COMMIT"
cd .claude/worktrees/lapi-<letter>
pnpm install --frozen-lockfile --prefer-offline
```

### Running tests

```bash
cd /home/user/btcbookings/.claude/worktrees/lapi-<letter>
env -u DATABASE_URL npx vitest run --project unit <files>
env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_<letter> npx vitest run --project integration <files>
pnpm typecheck && pnpm lint
```

The integration global setup recreates that database from the migrations on every run. Drop it when the package is done:
`psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists btc_test_wp_<letter> with (force)"`.

### Running the internal e2e suite

Set the values for your package (`LETTER`, `PORT` = 3100 + index, `DB` = `btc_e2e_wp_<letter>`), then write two scripts into the scratchpad:

```bash
LETTER=<a..l>
WT=/home/user/btcbookings/.claude/worktrees/$( [ "$LETTER" = a ] && echo launch-apis || echo lapi-$LETTER )
PORT=<3101..3112>
DB=btc_e2e_wp_$LETTER
S=/tmp/claude-0/-home-user-btcbookings/a62f2f8c-6908-5f5e-86c3-cfb9139fa6af/scratchpad/launch-build/$LETTER
mkdir -p $S/shots
cat > $S/dev.sh <<EOF
#!/usr/bin/env bash
cd $WT || exit 1
unset DATABASE_URL
export APP_BASE_URL=http://localhost:$PORT
export DATABASE_URL=postgres://postgres@127.0.0.1:54329/$DB
export ENTRA_TENANT_ID=00000000-0000-4000-8000-000000000001
export ENTRA_CLIENT_ID=00000000-0000-4000-8000-000000000002
export ENTRA_CLIENT_SECRET=test
export TOKEN_ENCRYPTION_KEYS="k1:\$(node -e 'console.log(Buffer.alloc(32,7).toString("base64"))')"
export TOKEN_ENCRYPTION_ACTIVE_KID=k1
export IP_HASH_SALT=e2e-ip-hash-salt-000000
export CRON_SECRET=e2e-cron-secret-000000
exec pnpm exec next dev -p $PORT
EOF
cat > $S/e2e.sh <<EOF
#!/usr/bin/env bash
cd $WT || exit 1
export E2E_BASE_URL=http://localhost:$PORT E2E_APP_BASE_URL=http://localhost:$PORT
export E2E_USER_TOKEN=user-smoke-token E2E_ADMIN_TOKEN=admin-smoke-token
export E2E_INTERNAL_DATABASE_URL=postgres://postgres@127.0.0.1:54329/$DB
export E2E_SHOT_DIR=$S/shots
export CHROMIUM_PATH=/usr/bin/google-chrome PLAYWRIGHT_CHROMIUM_PATH=/usr/bin/google-chrome
exec pnpm test:e2e:internal --trace off "\$@"
EOF
chmod +x $S/dev.sh $S/e2e.sh && cat $S/dev.sh $S/e2e.sh   # every path, port and database must be yours
```

Each run: (1) `(cd $WT && scripts/e2e-internal-db.sh $DB)` recreates the database; (2) start `$S/dev.sh > $S/dev.log 2>&1` in the background; (3) wait until `curl -s -o /dev/null -w "%{http_code}" http://localhost:$PORT/login` prints `200` (poll; the first compile takes a minute); (4) `$S/e2e.sh 2>&1 | tee $S/e2e.log` (extra arguments go to Playwright, for example `--project desktop -g "booking"`). Teardown: `pkill -f "next dev -p $PORT" || true` and `psql -q postgres://postgres@127.0.0.1:54329/postgres -c "drop database if exists $DB with (force)"`.

E2E data: new specs create their own rows with SQL through `E2E_INTERNAL_DATABASE_URL` (see `tests/e2e/internal-helpers.ts`, `DB_URL`) in their own `beforeAll`; `tests/e2e/internal-seed.sql` and `tests/e2e/internal-helpers.ts` are not edited by B to K (L may extend them).

---

## Shared contracts

Fixed before parallel work starts. Every name, type, key and code below exists after Package A (dry-run validated), except the items marked "B implements", "F implements" and so on, whose names and signatures are fixed here and whose files A creates as stubs. A package that needs a change to a contract stops and asks the orchestrator; it never edits another package's file.

### C1. Salesforce Ids (`src/lib/salesforce-id.ts`, producer A)

Consumers: E (API `salesforceLeadId`), F (Salesforce user override, 005), I (Task Id 00T), J and A (lookup filter), K (verification script).

```ts
export const SALESFORCE_ID_PREFIX = { lead: "00Q", user: "005", task: "00T", queue: "00G" } as const;
export type SalesforceIdPrefix = "00Q" | "005" | "00T" | "00G";
export function toSalesforceId18(id: string): string;                                  // also re-exported by src/server/sync/diff.ts
export function normalizeSalesforceId(raw: unknown, prefix: SalesforceIdPrefix): string | null; // 15 or 18 chars in, 18 out; bad checksum -> null
export function isSalesforceId18(value: unknown, prefix: SalesforceIdPrefix): value is string;
export function salesforceIdPattern(prefix: SalesforceIdPrefix): RegExp;              // ^<prefix>[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$
export function salesforceIdSchema(prefix: SalesforceIdPrefix, message?: string);    // Zod: input 15/18, output 18
```

### C2. Database objects (migrations `20261209120000` to `20261209120700`, producer A)

| Object | Definition | Consumers |
|---|---|---|
| `app.bookings.sf_lead_id_requested` | `text`, check `^00Q[A-Za-z0-9]{15}$`, select granted to `app_user`; written by `insertBooking({ sfLeadIdRequested })` and copied on every reschedule (A); never copied into `sf_lead_id` | E, F, I, K |
| `app.bookings.sf_lead_matched_by` | `text`, `lead_id` / `email` / `created`, select granted | E (writes from the lead job answer) |
| `bookings_sf_lead_id_idx`, `bookings_sf_lead_id_requested_idx` | partial btree, `is not null` | A (lookup) |
| `app.event_type_sf_settings.sync_owner_on_host_change` | `boolean not null default false`; `SfSettingsRow.sync_owner_on_host_change`, in `SF_SETTINGS_COLUMNS` | F (editor, Lead routing), A (`ownerSyncPlan`) |
| `app.salesforce_user_links` | `(user_id uuid pk -> users on delete cascade, sf_user_id text check ^005[A-Za-z0-9]{15}$, set_by uuid, set_at timestamptz default now())`, RLS, all commands `app.is_admin()` | F (dialog, owner sync), I (rep `sfUserId`) |
| `app.booking_hosts.assigned_at` | `timestamptz`, default `now()` for new rows; null on older rows (= assigned at creation) | B (copy on reschedule), I (late assignment) |
| `app.booking_hosts.assignment` | `text`, null or `swap` / `swap_forced` | B (writes, pins on reschedule), I (forced) |
| `app.swap_host_role(p_actor uuid, p_booking uuid, p_to uuid) returns text` | `admin`, `team_admin` or null; service connection only (no `app_user` execute) | B |
| `app.can_swap_booking_host(p_booking uuid, p_to uuid) returns boolean` | the above for `app.current_user_id()`; granted to `app_user` | B, C |
| `app.can_swap_booking_host(p_booking uuid) returns boolean` | some target possible: active admin, or a `team_admins` row of the page's team; booking not imported | C (button) |
| `app.outlook_delete_superseded(p_booking_id uuid, p_user_id uuid, p_role text) returns boolean` | active host in that role (null role = 2-argument behaviour) on a live booking; `retry_dead_job` and `booking_outlook_delete_failures` use `payload.role` | B (graph delete handler) |
| `app.guard_cancel_after_start()` / trigger `bookings_guard_cancel_after_start` | before update of status to cancelled; for `app_user` after the start: 42501 unless admin, 23514 for a reason under 3 characters | H (maps the errors) |
| `audit_log_select` | `app.is_manager() and (entity_type is distinct from 'booking_swap' or app.is_admin())` | B, F |
| `app.rep_no_show_checks` | `id, booking_id, attempt smallint, due_at, checked_at, rep_user_id, mode ('off','record','notify'), outcome ('pending','held','rep_no_show','merchant_no_show','not_evaluated','error') default 'pending', reason (<=100), evidence jsonb object default '{}', created_at, updated_at`; `unique (booking_id, attempt)`; select `app.is_manager()`; no write grants | I (writes on the service connection), J, F, A (summary) |
| `app.booking_no_shows` | spec 6.1 columns; checks rep user, rep mode, merchant-only note, rep-only disputes, undo role; unique active per kind, one rep row per booking ever; select on every column except `sf_task_id`; policy `can_read_booking(booking_id) and (kind = 'merchant' or mode = 'notify' or is_manager())`; no write grants | H, I, J, A (summary) |
| `app.can_mark_merchant_no_show(p_booking uuid) returns boolean` | live, not imported, started, and admin or active host (`reassigned_at is null`) until `end_at + 7 days` | H (buttons) |
| `app.mark_merchant_no_show(p_booking uuid, p_note text, p_source text) returns table (id uuid, created boolean)` | locks the booking; `p_source` web/api/mcp; replay returns `created = false`; raises a dispute on an active rep row and writes `rep_no_show.dispute` itself | H |
| `app.undo_merchant_no_show(p_booking uuid, p_reason text) returns uuid` | same permission; withdraws the dispute the mark raised; BTC23 when nothing is marked | H |
| `app.clear_rep_no_show(p_booking uuid, p_reason text) returns table (no_show_id uuid, mode text, task_job_id uuid)` | admins; reason 3 to 500; closes an open dispute; enqueues `sf_rep_no_show_task {action: clear}` for notify rows (key `<booking>:sf_task:rep_no_show_clear:<noShowId>`, 8 attempts) | I |
| `app.keep_rep_no_show(p_booking uuid, p_note text) returns table (no_show_id uuid, mode text)` | admins; closes an open dispute; BTC23 without one; the note is not stored (the caller audits it) | I |
| Trigger `booking_no_shows_webhook_events` | after insert, and after `undone_at` goes from null: event by kind and mode, key `<booking>:webhook:<event>:<rowId>`, extra `{ noShowId }` | H (dispatcher) |
| `bookings_end_check_idx` | `(end_at) where import_source is null and status in ('confirmed','flagged','cancelled')` | I (sweep) |
| `app.enqueue_booking_webhook(uuid, text, text, jsonb)` | merges `p_extra` under the fixed keys; 3-argument function unchanged | A, H |
| Webhook checks | `webhook_endpoints_events_check` (1 to 8 of the eight events), `webhook_endpoints_rep_events_unscoped`, `webhook_deliveries_event_check` | H |
| `app.sf_jobs` | security-invoker view over the five lane kinds: `id, kind, booking_id, status, attempts, max_attempts, run_at, last_error, payload, result, created_at, updated_at, sf_lead_id, sf_lead_status, event_type_id`; admins only (jobs RLS) | F |
| `app.retry_sf_job(p_job uuid, p_extra_attempts int default null)` / `app.retry_sf_jobs(p_kind text, p_from timestamptz, p_to timestamptz, p_extra_attempts int default null)` | spec section 7 refusals (55000; BTC01 for rescheduled lead jobs); bulk up to 500 dead jobs, returns `(retried, refused)` | A (`sf-jobs.ts`), F |
| `app.circuit_breakers` | `(name pk in ('n8n_lead_create','n8n_lead_actions'), consecutive_failures, open_until, updated_at)`; RLS on, no `app_user` grants | A (lane), F (overview, through `breakerStates(service())`) |
| `app.api_idempotency_keys` | `(key pk ^api_[0-9a-f]{64}$, kind, request_hash ^[0-9a-f]{64}$, resource_id uuid, created_at)`; select and insert for `app.is_admin()` | G |
| `app.integration_settings` key check | adds the five switch keys | A |

SQLSTATEs of the no-show functions (`NO_SHOW_SQLSTATE` in `src/server/no-shows/sql-errors.ts`): `P0002` not found or not readable, `BTC20` not allowed, `BTC21` not started, `BTC22` not live, `BTC23` nothing to undo, clear or keep, `BTC24` signed in as someone, `BTC25` imported, `42501` admins only, `22023` invalid input. `noShowErrorCode(err, "not_marked" | "not_recorded")` maps them to API codes (C8).

"Open" lead job (spec 3.3), used by F and I: `exists (select 1 from app.jobs where kind = 'sf_lead_create' and booking_id = $1 and status in ('pending', 'failed', 'running'))`.

### C3. Settings and switches (producer A)

`src/server/settings/switches.ts`:

```ts
export const LAUNCH_SWITCH_KEYS = ["REP_NO_SHOW_MODE", "REP_NO_SHOW_SINCE", "REP_NO_SHOW_SF_TASK", "SF_LEAD_OWNER_SYNC", "SF_LEAD_ID_MATCH"] as const;
export type LaunchSwitchKey = (typeof LAUNCH_SWITCH_KEYS)[number];
export type LaunchSwitchValues = Partial<Record<LaunchSwitchKey, string | null | undefined>>;
export type RepNoShowMode = "off" | "record" | "notify";
export type LaunchSwitches = {
  repNoShowMode: RepNoShowMode;        // effective: "off" while repNoShowSince is null
  repNoShowModeSetting: RepNoShowMode; // as configured
  repNoShowSince: Date | null;
  repNoShowSfTask: boolean;            // default true
  sfLeadOwnerSync: boolean;            // default false
  sfLeadIdMatch: boolean;              // default false
};
export function parseLaunchSwitches(values: LaunchSwitchValues): LaunchSwitches;
export function launchSwitchProblem(values: LaunchSwitchValues): string | null;              // Admin > Settings refusal text
export async function launchSwitches(opts?: { fresh?: boolean }): Promise<LaunchSwitches>; // integrationSettings(), 30 s cache: jobs, cron, pages
export async function launchSwitchValuesIn(db: Db): Promise<LaunchSwitchValues>;
export async function launchSwitchesIn(db: Db): Promise<LaunchSwitches>;                   // inside an open transaction
```

Consumers: B and F (`sfLeadOwnerSync` through `ownerSyncPlan`), E (`sfLeadIdMatch`), I (`repNoShowMode`, `repNoShowSince`, `repNoShowSfTask`), K (docs). `IntegrationConfig` has the five keys; `KEY_INFO`, `PLAIN_KEYS`, `SETTING_GROUPS` (group id `launch`, title "Salesforce owner sync and no-shows") are A's.

### C4. Jobs, the Salesforce lane and retries (producer A)

Payloads (`src/server/jobs/kinds.ts`; payloads carry ids only):

```ts
sf_lead_owner_sync: { bookingId: string; trigger: "swap" | "resync"; requestId: string; overrideOwnerGuard?: boolean };
rep_no_show_check: { bookingId: string; attempt: number };
rep_no_show_followup: { bookingId: string; checkId: string };
sf_rep_no_show_task: { bookingId: string; noShowId: string; action: "create" | "clear" };
graph_event_delete: { bookingId: string; userId: string; graphEventId: string | null; role?: "primary" | "collective" };
email_send.template += "booking_host_changed" | "host_booking_assigned" | "host_booking_removed";
email_send.swap?: HostSwapRef; // { swapId; actorUserId; fromUserId; toUserId }
slack_dm_send += { template: "booking_removed"; bookingId; userId } | { template: "rep_no_show"; bookingId; userId; noShowId };
export const SALESFORCE_JOB_KINDS = ["sf_lead_create", "sf_lead_owner_sync", "rep_no_show_check", "rep_no_show_followup", "sf_rep_no_show_task"] as const;
```

Job keys (unique per kind; spec 2.5, 3.1, 3.6, 6.3, 6.4, 6.5):

| Kind | Key | Max attempts | Enqueued with |
|---|---|---|---|
| `sf_lead_owner_sync` (swap) | `<bookingId>:sf_owner:<swapId>` | `sfLeadMaxAttempts()` | `enqueueOwnerSyncForSwap(db, { bookingId, eventTypeId, primaryChanged, imported, swapId }): Promise<SalesforceOwnerEnqueue>` (B calls it once in the swap transaction) |
| `sf_lead_owner_sync` (resync) | `<bookingId>:sf_owner:resync:<resyncId>` | same | `enqueueOwnerSync(db, { bookingId, trigger: "resync", requestId, overrideOwnerGuard }): Promise<string \| null>` (F) |
| `rep_no_show_check` | `<bookingId>:rep_no_show_check:<attempt>` | 12 (`REP_NO_SHOW_CHECK_MAX_ATTEMPTS`) | `enqueueRepNoShowCheck(db, { bookingId, attempt })` (I's sweep) |
| `rep_no_show_followup` | `<bookingId>:rep_no_show_followup:<checkId>` | `sfLeadMaxAttempts()` | `enqueueRepNoShowFollowup(db, { bookingId, checkId, runAt })` (I) |
| `sf_rep_no_show_task` create | `<bookingId>:sf_task:rep_no_show:<noShowId>` | `sfLeadMaxAttempts()` | `enqueueRepNoShowTask(db, { bookingId, noShowId, action: "create" })` (I) |
| `sf_rep_no_show_task` clear | `<bookingId>:sf_task:rep_no_show_clear:<noShowId>` | 8 | `app.clear_rep_no_show` (SQL) |

Files: `src/server/salesforce/owner-sync-jobs.ts` (`OWNER_SYNC_JOB_KIND`, `ownerSyncPayloadSchema`, `ownerSyncJobKey()`, `enqueueOwnerSync()`, `ownerSyncPlan(db, { eventTypeId, primaryChanged, imported })`, `enqueueOwnerSyncForSwap()`); `src/server/no-shows/job-enqueue.ts` (payload schemas `repNoShowCheckPayloadSchema`, `repNoShowFollowupPayloadSchema`, `repNoShowTaskPayloadSchema`, key functions, enqueue functions). `ownerSyncPlan` answers, in order: `not_primary`, `imported`, `disabled` (switch off), `page_setting_off` (no settings row), `owner_mode`, `page_setting_off` (column off), else `queued`.

Handler factories (stubs from A that the owner replaces, keeping name, deps type and handler keys):

```ts
// src/server/salesforce/owner-sync.ts (F)
export type OwnerSyncDeps = LeadActionDeps & { sql?: Sql };
export function createOwnerSyncHandlers(deps?: OwnerSyncDeps): Record<string, JobHandler>;  // { sf_lead_owner_sync }
export const ownerSyncHandlers: Record<string, JobHandler>;
// src/server/no-shows/jobs.ts (I)
export type RepNoShowJobDeps = LeadActionDeps & { sql?: Sql; clock?: () => Date };
export function createRepNoShowHandlers(deps?: RepNoShowJobDeps): Record<string, JobHandler>; // { rep_no_show_check, rep_no_show_followup }
export const repNoShowHandlers: Record<string, JobHandler>;
// src/server/salesforce/no-show-task.ts (I)
export type RepNoShowTaskDeps = LeadActionDeps & { sql?: Sql };
export function createRepNoShowTaskHandlers(deps?: RepNoShowTaskDeps): Record<string, JobHandler>; // { sf_rep_no_show_task }
export const repNoShowTaskHandlers: Record<string, JobHandler>;
// src/server/no-shows/sweep.ts (I)
export type SweepReport = { firstChecks: number; rechecks: number; mode: "off" | "record" | "notify" };
export async function runRepNoShowSweep(opts?: { sql?: Sql; now?: Date }): Promise<SweepReport>;
```

The registry already spreads these three handler maps; no package edits `src/server/jobs/registry.ts` or `kinds.ts`. The `KINDS` list of `tests/unit/job-registry.test.ts` is complete.

Lane (`src/server/salesforce/lane.ts`, `circuit-breaker.ts`, route `src/app/api/cron/salesforce-jobs/route.ts`): `runSalesforceLane({ deadlineMs, sql?, handlers? }): Promise<LaneReport>` with `LaneReport = WorkerReport & { paused: BreakerName[] }`; `withBreakers(handlers, sql)`, `laneHandlers()`; `BREAKER_THRESHOLD = 5`, `BREAKER_PAUSE_SECONDS = 300`, `BREAKER_NAMES`, `type BreakerName`, `BREAKER_KINDS`, `breakerFor(kind): BreakerName | null`, `type BreakerState = { name; consecutiveFailures; openUntil: Date | null }`, `breakerStates(db): Promise<BreakerState[]>`, `openBreakers(db): Promise<BreakerName[]>`, `recordBreakerFailure(db, name): Promise<BreakerState>`, `recordBreakerSuccess(db, name): Promise<void>`. Rule for every lane handler: throw `RetryAfterError` (or `N8nTransientError`) only for a transient n8n failure, `DeferJobError` to wait (for example on an open lead job), `PermanentJobError` for a permanent one. `runJobs()` gains `maxJobs`.

Retries (`src/server/salesforce/sf-jobs.ts`): `retrySfJob(actor: DbActor, jobId): Promise<SfJobRetryResult>`, `retrySfJobs(actor, { kind, from, to }): Promise<{ retried: number; refused: number }>`, `SfJobRetryError` (`forbidden`, `not_found`, `refused`, `rescheduled`, `invalid`), `sfJobRetryBudget(kind)`, `isSalesforceJobKind()`. They write `sf_job.retry` / `sf_job.retry_bulk`. F builds the UI on them.

Job results (`src/server/salesforce/lane-results.ts`; F reads, F and I write):

```ts
// src/server/salesforce/lane-results.ts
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

### C5. n8n "BTC Scheduler - SF Lead Actions" (producer A for the TypeScript side; D builds the workflow)

`src/server/salesforce/lead-actions.ts` holds the request types, strict request schema (`leadActionRequestSchema`, the same rules n8n's Verify Signature applies), lenient response schemas, key formats and `soqlDateTime()`. D's offline tests import these schemas to validate the workflow's fixture answers; F builds `change_owner` requests, I builds `lead_status`, `create_task` and `clear_task` requests.

```ts
// src/server/salesforce/lead-actions.ts (excerpt)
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
```

Response types (output of the schemas; optional parts that are malformed become null or empty):

```ts
type Common = { leadId: string | null; reason: string | null; error: string | null; retryable: boolean; problems: string[]; replayed: boolean };
type ChangeOwnerResponse = Common & { status: "updated" | "unchanged" | "skipped" | "error"; action: "change_owner";
  previousOwnerId: string | null; ownerId: string | null; ownerApplied: boolean | null; taskMoved: number };
type LeadChange = { field: string; at: string; actor: "user" | "integration"; oldValue: string | null; newValue: string | null };
type LeadStatusResponse = Common & { status: "ok" | "not_found" | "error"; action: "lead_status";
  lead: { isDeleted: boolean; merged: boolean; isConverted: boolean; status: string | null; statusDetail: string | null;
          meetingBookedTime: string | null; noShowStampedAt: string | null; lastStatusChangeAt: string | null;
          lastStatusDetailChangeAt: string | null } | null;
  rep: { resolved: boolean; userIds: string[] }; owner: { atStart: string | null; now: string | null };
  otherRecords: { openLeads: number; contacts: number } | null;
  changes: LeadChange[] | null | undefined;   // null or missing = malformed: treat as history_unavailable
  truncated: boolean };
type CreateTaskResponse = Common & { status: "created" | "existing" | "skipped" | "error"; action: "create_task"; taskId: string | null; cleared: boolean };
type ClearTaskResponse = Common & { status: "cleared" | "skipped" | "error"; action: "clear_task"; taskId: string | null };
export const CHANGE_OWNER_SKIP_REASONS = ["owner_not_found", "owner_ambiguous", "owner_changed_elsewhere", "converted_lead",
  "lead_not_found", "lead_merged", "parking_owner", "hot_lead"] as const;
```

Client (`src/server/salesforce/n8n-client.ts`):

```ts
export const LEAD_ACTION_TIMEOUT_MS = { lead_status: 10_000, change_owner: 15_000, create_task: 15_000, clear_task: 15_000 };
export type LeadActionDeps = { fetch?: typeof fetch; now?: () => number /* unix s */; timeoutMs?: number; log?: (e: AttemptLog) => void };
export type LeadActionOutcome<A> =
  | { ok: true; httpStatus: number; response: LeadActionResponseFor<A> }
  | { ok: false; transient: boolean; httpStatus: number | null; message: string; retryAfterSeconds: number | null; body: LeadActionErrorBody | null };
export async function postLeadAction<A extends LeadActionName>(body: LeadActionRequestFor<A>, deps?: LeadActionDeps): Promise<LeadActionOutcome<A>>;
export class N8nTransientError extends RetryAfterError {}
export type LeadActionFailure = Extract<LeadActionOutcome<LeadActionName>, { ok: false }>;
export function throwLeadActionFailure(outcome: LeadActionFailure, job: Pick<JobRow, "attempts" | "max_attempts">, result?: Record<string, unknown>): never;
```

Wire contract (spec 8.2, for D): `POST <N8N_BASE_URL><N8N_LEAD_ACTION_WEBHOOK_PATH>`, headers `content-type: application/json`, `x-btc-timestamp`, `x-btc-signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">` (`signRequest()` with `N8N_SIGNING_SECRET`), `idempotency-key` = body `idempotencyKey`. HTTP 200 for every non-error status, 422 for `error` with `retryable: false`, 503 for `error` with `retryable: true`, 400 invalid body, 401 bad signature. The client treats 401, 404, 429, 5xx, timeouts and `retryable: true` as transient; 400, 413, 422 without a body and `retryable: false` as permanent.

### C6. Host swap (types A; service B; UI and messages C; owner sync enqueue A, handler F)

Types (`src/lib/host-swap.ts`, client-safe):

```ts
// src/lib/host-swap.ts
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

Service (`src/server/booking/swap.ts`): A's stub, verbatim. B replaces the two bodies and adds private helpers, keeping every exported name and signature; C, the REST routes and the MCP tools call it.

```ts
// src/server/booking/swap.ts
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

REST answer (B): `POST /api/v1/bookings/{id}/reassign` returns `{ data: { booking: BookingDetail, reassignment: Reassignment } }`; `GET /api/v1/bookings/{id}/host-availability?userId=&fromUserId=` returns `{ data: HostCheck }`. Errors per `SWAP_ERROR_STATUS`; `host_unavailable` has `details: HostUnavailableDetails`; on MCP the message is `MCP_CANNOT_FORCE_MESSAGE` and `canForce: false`.

Swap audit (B): `booking.reassign` with `after = { swapId, manual: true, fromUserId, toUserId, role, forced, overriddenConflictCodes: CollapsedConflictCode[], checkedLive, previousStatus, previousFlaggedReason, requestKey? }`; forced swaps also `booking_swap.detail` (entity `booking_swap`, id `swapId`, `after = { bookingId, reason, conflicts }`) through `writeAdminOnlyAudit()`.

Swap side effects (B enqueues with the keys of spec 2.5; C handles): `email_send` `booking_host_changed` (recipient `"invitee"`, key `<id>:host_changed:<swapId>`), `host_booking_assigned` (`{ userId: to }`, `<id>:host_assigned:<to>:<swapId>`), `host_booking_removed` (`{ userId: from }`, `<id>:host_removed:<from>:<swapId>`), each with `swap: HostSwapRef`; `slack_dm_send` `{ template: "booking_removed", bookingId, userId: from }` (key `<id>:slack_removed:<from>:<swapId>`, only when `SLACK_HOST_DMS` is on); `enqueueBookingSlackNotices(tx, { bookingId, event: "reassigned", hostUserIds: [to], keySuffix: swapId, startMs })` (existing signature; C adds "previously <name>" by reading the latest `reassigned_at` row when the text is built); `slack_admin_alert { text }` with key `<id>:swap_admin_post:<swapId>`, text from C's builders:

```ts
// src/server/slack/swap-admin-text.ts (A creates with this wording; C owns and tests it)
export const ADMIN_POST_ZONE = "America/New_York";
export type ForcedSwapAdminInput = { pageName: string; startAt: Date; fromName: string; toName: string; actorName: string;
  overriddenConflictCodes: CollapsedConflictCode[]; bookingUrl: string };
export function forcedSwapAdminText(i: ForcedSwapAdminInput): string;
export type SelfAssignAdminInput = { pageName: string; startAt: Date; teamAdminName: string; fromName: string; bookingUrl: string };
export function selfAssignAdminText(i: SelfAssignAdminInput): string;
```

Owner sync from a swap: B calls `enqueueOwnerSyncForSwap(tx, { bookingId, eventTypeId, primaryChanged, imported, swapId })` once in the swap transaction and returns its value as `reassignment.salesforceOwner`. C's dialog note uses `ownerSyncPlan(db, ...)` to say "The Salesforce Lead owner will change to <new host>" only when it answers `queued`, and `swapExemptFromRepNoShowCheck()` (C7) for the rep no-show note.

Other B outputs used elsewhere: `clearOldTeamsLink(tx, bookingId)` exported from `src/server/booking/side-effects.ts`; `loadPoolHost(db, userId, teamId | null)` in `src/server/booking/load.ts`; `explainHostAvailability(host, slot, blocked, opts)` in `src/server/scheduling/slots.ts`.

### C7. No-shows: rules, reasons, summary, filters (producer A)

`src/lib/no-show-rules.ts`: `LATE_ASSIGNMENT_THRESHOLD_MS` (2 h), `ASSIGNED_AT_CREATION_TOLERANCE_MS` (1 min), `REP_NO_SHOW_DUE_AFTER_END_MS` (30 min), `REP_NO_SHOW_FOLLOWUP_AFTER_DUE_MS` (24 h), `REP_NO_SHOW_SWEEP_LOOKBACK_MS` (24 h), `REP_NO_SHOW_SWEEP_BATCH` (200), `REP_NO_SHOW_RECHECK_MAX_AGE_MS` (30 days), `REP_NO_SHOW_LEAD_WAIT_MS` (24 h), `MERCHANT_NO_SHOW_HOST_WINDOW_MS` (7 days), `BTC_MEETING_STATUS_DETAIL`, `ACTIVITY_FIELDS`, `SWAP_SHORT_NOTICE_MS` (15 min), `isLateAssignment({ assignedAt, bookingCreatedAt, startAt })`, `swapExemptFromRepNoShowCheck({ forced, now, startAt })`. B, C and I use these; none redefines them.

`src/lib/launch-reasons.ts` (codes are stored; never rename): `OWNER_SYNC_SKIP_REASONS` and `OWNER_SYNC_SKIP_LABELS` (F writes and shows), `REP_NO_SHOW_OUTCOMES` and labels, `HELD_REASONS`, `NOT_EVALUATED_REASONS`, `REP_NO_SHOW_ERROR_REASON = "attempts_exhausted"`, `REP_NO_SHOW_REASON_LABELS` (I writes; I, J, F show), `TASK_SKIP_REASONS` and labels (I), `LEAD_LINK_SKIP_REASONS`, `LEAD_ID_NOT_HONOURED`, `LEAD_LINK_LABELS` (E writes; E and F show).

`src/server/no-shows/summary.ts` (read under the caller's RLS):

```ts
// src/server/no-shows/summary.ts (excerpt)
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
```

plus `loadBookingNoShows(tx: Tx, bookingIds: string[]): Promise<Map<string, BookingNoShowInfo>>`, `NO_SHOW_FILTERS = ["merchant", "rep", "rep_disputed", "any", "none"]`, `noShowFilterSchema`, and `noShowFilterSql(db, filter)` (a fragment starting with `and`, on a query whose bookings alias is `b`). H and I return `noShows` from their REST answers with `loadBookingNoShows`; J's web list filter uses `noShowFilterSql`.

### C8. REST API (producer A unless noted)

- Error catalog `src/server/api/errors.ts`: `LAUNCH_API_ERRORS` (all of `SWAP_ERROR_STATUS`, plus `time_off_limit` 409, `idempotency_key_used` 409, `not_started` 409, `not_marked` 409, `not_recorded` 409, `impersonating` 403, `reason_required` 409), `LAUNCH_API_MESSAGES`, `type LaunchApiErrorCode`, `launchApiError(code, details?, message?)`, `isSwapErrorCode()`. Existing codes stay: `invalid_request` 400 (with `details.fields` from `invalid(zodError)`), `admin_only` 403, `forbidden` 403, `not_found` 404, `rate_limited` 429.
- Idempotency `src/server/api/idempotency.ts`: `apiIdempotencyKey(callerUserId: string, key: string | null | undefined)` = `api_<sha256(callerUserId:key)>` (bookings, swaps `after.requestKey`, time off), `canonicalJson(value)`, `requestHash(body)` (hex SHA-256 of the canonical JSON).
- Bookings (`src/server/api/services/bookings.ts`, E owns it after A): `BookingSummary` gains `flaggedReason: string | null`, `salesforce: { leadId, requestedLeadId, leadStatus, matchedBy }`, `noShows: BookingNoShows`, `repNoShowCheck: RepNoShowCheckSummary | null`; `listBookingsSchema` gains `salesforceLeadId` (`salesforceIdSchema("00Q")`, any status unless `status` is given) and `noShow` (`noShowFilterSchema`). `cancelBooking(caller, id, reason)` lives in `src/server/api/services/booking-cancel.ts` (H).
- Routes and services (one owner each):

| Method and path | Route file | Service | Owner |
|---|---|---|---|
| `POST /api/v1/bookings/{id}/reassign` | `src/app/api/v1/bookings/[id]/reassign/route.ts` | `src/server/api/services/hostSwap.ts` (`reassignBookingHost(caller, id, raw)`, `hostAvailability(caller, id, query)`, `reassignSchema`, `hostAvailabilityQuerySchema`) | B |
| `GET /api/v1/bookings/{id}/host-availability` | `src/app/api/v1/bookings/[id]/host-availability/route.ts` | same | B |
| `GET`, `POST /api/v1/time-off`; `DELETE /api/v1/time-off/{id}` | `src/app/api/v1/time-off/route.ts`, `src/app/api/v1/time-off/[id]/route.ts` | `src/server/api/services/timeOff.ts` (`listTimeOffApi`, `createTimeOffApi`, `deleteTimeOffApi`, `listTimeOffSchema`, `createTimeOffSchema`, `type TimeOffBlock` as spec 5) | G |
| `POST`, `DELETE /api/v1/bookings/{id}/merchant-no-show` | `src/app/api/v1/bookings/[id]/merchant-no-show/route.ts` | `src/server/api/services/merchantNoShows.ts` (`markMerchantNoShowApi`, `undoMerchantNoShowApi`, `markMerchantNoShowSchema`) over `src/server/no-shows/service.ts` (`markMerchantNoShow`, `undoMerchantNoShow`) | H |
| `POST /api/v1/bookings/{id}/rep-no-show/clear` | `src/app/api/v1/bookings/[id]/rep-no-show/clear/route.ts` | `src/server/api/services/repNoShows.ts` (`clearRepNoShowApi`, `clearRepNoShowSchema`) over `src/server/no-shows/rep-actions.ts` (`clearRepNoShow`, `keepRepNoShow`) | I |
| `POST /api/v1/bookings` (`salesforceLeadId` in `scheduleSchema`) | existing | `scheduleBooking` | E |
| `POST /api/v1/bookings/{id}/cancel` (409 `reason_required` after the start) | existing | `cancelBooking` in `booking-cancel.ts` | H |

### C9. MCP tools and OpenAPI paths (registration points by A)

`src/server/mcp/tool-def.ts`: `type ToolDef`, `tool()`, `id(what)`, `READ`, `WRITE`, `DESTRUCTIVE`. `src/server/mcp/tools.ts` spreads `HOST_SWAP_TOOLS` (`tools-host-swap.ts`, B: `reassign_booking_host` DESTRUCTIVE with `openWorldHint: true`, no `force`/`reason`; `check_host_availability` READ), `TIME_OFF_TOOLS` (`tools-time-off.ts`, G: `list_time_off` READ, `add_time_off` WRITE, `remove_time_off` DESTRUCTIVE), `MERCHANT_NO_SHOW_TOOLS` (`tools-merchant-no-show.ts`, H: `mark_merchant_no_show`, `undo_merchant_no_show` WRITE), `REP_NO_SHOW_TOOLS` (`tools-rep-no-show.ts`, I: `clear_rep_no_show` DESTRUCTIVE). `list_bookings` and `schedule_meeting` get the new fields through the schemas.

`src/server/api/openapi-helpers.ts`: `schema()`, `queryParams()`, `idParam()`, `json()`, `ok()`, `errors`, `type OpenApiPaths`. `src/server/api/openapi.ts` spreads `hostSwapPaths()` (B), `timeOffPaths()` (G), `merchantNoShowPaths()` (H), `repNoShowPaths()` (I), each in `src/server/api/openapi-<feature>.ts`. Only those modules change; `openapi.ts` and `tools.ts` are A's.

### C10. Audit actions (producer A)

`BookingAuditAction` (`src/server/booking/audit.ts`) gains `booking.salesforce_owner` (system, F), `booking.salesforce_owner_resync` (`after.override`, F), `booking.merchant_no_show` (only when a row was created) and `booking.merchant_no_show_undo` (H), `booking.rep_no_show` (notify, I), `booking.rep_no_show_clear` and `booking.rep_no_show_keep` (notify rows, I). Admin-only actions via `writeAdminOnlyAudit(db, { action, entityId, actorUserId, via?, before?, after? })`, entity types from `ADMIN_ONLY_AUDIT_ENTITY`: `booking_swap.detail` and `booking_swap.owner_override` (`booking_swap`; B and F), `rep_no_show.dispute` (written by `app.mark_merchant_no_show` itself), `rep_no_show.recorded`, `rep_no_show.clear`, `rep_no_show.keep` (`rep_no_show`; I), `sf_job.retry`, `sf_job.retry_bulk` (`sf_job`; A's `sf-jobs.ts`). `user.salesforce_link` (entity `user`, F) and the existing `time_off.create` / `time_off.delete` (G, `via` api or mcp, never the note) use `writeAudit()`. Labels for all of them are in `src/lib/audit-diff.ts` (A); no package edits it. `booking.cancel` gains `after.afterStart = true` when it applies (H).

### C11. Webhooks (constants A; dispatcher and form H)

`src/server/webhooks/payload.ts` (A, frozen): `WEBHOOK_EVENTS` (the four existing plus `booking.no_show`, `booking.no_show_removed`, `booking.rep_no_show`, `booking.rep_no_show_cleared`), `WEBHOOK_EVENT_LABELS`, `NO_SHOW_WEBHOOK_EVENTS`, `REP_NO_SHOW_WEBHOOK_EVENTS`, `isNoShowWebhookEvent()`, `isRepNoShowWebhookEvent()`, and the slim body type:

```ts
// src/server/webhooks/payload.ts (excerpt)
export type NoShowWebhookBody = {
  id: string;
  type: NoShowWebhookEvent;
  createdAt: string;
  data: {
    booking: {
      id: string;
      status: string;
      start: string;
      end: string;
      eventType: { id: string; name: string; slug: string };
      team: { id: string; name: string; slug: string; partnerName: string } | null;
      hosts: { name: string; role: string; active: boolean }[];
    };
    noShow: {
      id: string;
      kind: "merchant" | "rep";
      markedAt: string;
      markedBy: "host" | "admin" | "system";
      removedAt: string | null;
      removedBy: "host" | "admin" | "system" | null;
      /** Rep events only. */
      userId: string | null;
    };
  };
};
```

H: `dispatchSchema` gains optional `noShowId`; the four events build the body with `buildNoShowEventBody(db, { bookingId, event, eventId, occurredAt, noShowId })` in a new `src/server/webhooks/no-show-body.ts` (replacing A's skip); the endpoint query leaves out team-limited endpoints for rep events; `src/server/webhooks/admin.ts` refuses rep events on an endpoint limited to a team.

### C12. Messages

- Emails (C; `src/server/email/jobs.ts` and new templates under `src/server/email/templates/`): `booking_host_changed` (invitee, en and es, waits up to 5 minutes for the Teams link like the rescheduled email, Reply-To the new host), `host_booking_assigned` and `host_booking_removed` (English, always sent, removed host without merchant contact details or answers). Payload `swap: HostSwapRef`.
- Message catalogs: only C edits `messages/en.json` and `messages/es.json`, adding the subtree `email.hostChanged.*` under the existing `email` namespace and nothing else. If any other package ever needs invitee-facing text, it adds its own new top-level namespace and L merges the JSON objects key by key.
- Slack DMs: `src/server/slack/dm-jobs.ts` (A, frozen) routes `booking_removed` to `handleBookingRemovedDm(job, p, ctx, deps)` in `src/server/slack/dm-booking-removed.ts` (C; gated by `SLACK_HOST_DMS`) and `rep_no_show` to `handleRepNoShowDm(job, p, ctx, deps)` in `src/server/slack/dm-rep-no-show.ts` (I; sent whenever the bot token is set). Schemas `bookingRemovedDmSchema`, `repNoShowDmSchema` stay as A wrote them.
- Admin posts: swaps (C6, C); rep no-show (I builds its own text in its own module; key `<noShowId>:admin_post`).

### C13. Booking page and other UI

`src/app/(app)/bookings/[id]/page.tsx` (A, frozen) renders slots with `BookingSlotProps`:

```ts
// src/app/(app)/bookings/[id]/slot-types.ts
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

| Slot (file in `src/app/(app)/bookings/[id]/`) | Where | Owner |
|---|---|---|
| `ChangeHostSlot.tsx` (+ new `ChangeHost.tsx`, `change-host-actions.ts`) | header actions | C |
| `CancelBookingSlot.tsx` (+ `CancelBooking.tsx`, `src/app/(app)/bookings/_actions.ts`) | header actions | H |
| `MerchantNoShowPanel.tsx` (+ `merchant-no-show-actions.ts`) | notices under the header | H |
| `RepNoShowPanel.tsx` (+ `rep-no-show-actions.ts`) | notices under the header | I |
| `SalesforceCard.tsx` | admin-only card | A (frozen) |
| `LeadLinkLines.tsx` | inside the Salesforce card | E |
| `OwnerSyncPanel.tsx` (+ `salesforce-owner-actions.ts`) | inside the Salesforce card | F |
| `RepNoShowCheckLines.tsx` | inside the Salesforce card | I |

Slots are server components; each loads its own data with `withSessionUser(user, ...)` and returns `null` when it does not apply. Hosts card "Removed from this booking" stays as it is.

Other UI owners: Admin > Settings (A, through `SETTING_GROUPS`); Admin > Salesforce jobs, Admin overview, Lead routing, the page's Salesforce settings form, Admin > Users "Salesforce user…" (F); bookings list `noShow` filter, badge and Host column fix, `/admin/no-shows`, the nav item under People, the team page Distribution columns and fix (J).

### C14. Permission helpers

SQL: `app.can_swap_booking_host(booking, to)`, `app.can_swap_booking_host(booking)`, `app.swap_host_role(actor, booking, to)` (service only), `app.can_mark_merchant_no_show(booking)`, plus the existing `app.can_read_booking`, `app.can_write_booking`, `app.is_admin`, `app.is_manager`, `app.is_team_admin`. TypeScript: `requireUser()`, `requireAdmin()`, `requireCapability()` (web), `requireCapability(caller, capability)` and `canUseIntegrations` (API), `assertNotImpersonating(user)` (swaps, merchant no-show marks and undos, A23). Capabilities used: `bookings.read_all` (report, admins and managers), `time_off.read_all`, `time_off.manage_all` (time off API). No package adds a capability or edits `src/lib/permissions.ts`.

---

## File ownership

Every file any package creates or modifies, with exactly one owning package. "A then X" means A creates or changes it first and X is the only package that edits it afterwards. A file not listed is not edited by any package (ask the orchestrator first). New test files use the package's prefix so names never collide: B `host-swap-*`, C `swap-messages-*` and `change-host.internal.spec.ts`, D `n8n-sf-lead-actions-*`, E `lead-link-*`, F `owner-sync-*`, G `time-off-api-*`, H `merchant-no-show-*`, `cancel-after-start-*`, `webhook-no-show-*`, I `rep-no-show-*`, J `no-show-report-*`, `bookings-no-show-*`, K none, L `launch-concurrency-*`, `launch-rollback-*`. Internal e2e specs use the same prefix and end in `.internal.spec.ts` (`playwright.internal.config.ts` matches `internal.spec.ts`), for example `tests/e2e/merchant-no-show.internal.spec.ts`; each package owns the e2e specs with its prefix.

| File | Owner |
|---|---|
| `supabase/migrations/20261209120000_sf_lead_link.sql … 20261209120700_launch_settings_keys.sql (eight files)` | A |
| `src/lib/salesforce-id.ts, src/lib/host-swap.ts, src/lib/no-show-rules.ts, src/lib/launch-reasons.ts` | A |
| `src/lib/audit-diff.ts` | A |
| `src/server/sync/diff.ts` | A |
| `src/server/env.ts, .env.example` | A |
| `src/server/settings/keys.ts, integrations.ts, admin.ts, switches.ts` | A |
| `src/server/jobs/kinds.ts, registry.ts, worker.ts` | A |
| `vercel.json` | A |
| `src/server/booking/audit.ts` | A |
| `src/server/booking/view.ts` | A |
| `src/server/webhooks/payload.ts` | A |
| `src/server/salesforce/lead-actions.ts, n8n-client.ts, readiness.ts, circuit-breaker.ts, lane.ts, lane-results.ts, sf-jobs.ts, owner-sync-jobs.ts` | A |
| `src/server/no-shows/job-enqueue.ts, summary.ts, sql-errors.ts` | A |
| `src/app/api/cron/salesforce-jobs/route.ts` | A |
| `src/server/api/idempotency.ts, errors.ts, openapi.ts, openapi-helpers.ts` | A |
| `src/server/mcp/tool-def.ts, tools.ts` | A |
| `src/server/slack/dm-jobs.ts` | A |
| `src/app/(app)/bookings/[id]/page.tsx, slot-types.ts, SalesforceCard.tsx` | A |
| `src/app/api/v1/bookings/[id]/cancel/route.ts` | A |
| `tests/unit/salesforce-id.test.ts, launch-switches.test.ts, lead-actions-contract.test.ts, no-show-rules.test.ts, host-swap-types.test.ts, launch-reasons.test.ts, launch-api-registration.test.ts, launch-messaging-registration.test.ts` | A |
| `tests/unit/integration-settings.test.ts, audit-diff.test.ts, salesforce-bulk.test.ts, job-registry.test.ts (modified)` | A |
| `tests/integration/launch-schema.test.ts, no-shows-sql.test.ts, launch-ops-schema.test.ts, launch-switches.test.ts, n8n-lead-actions-client.test.ts, launch-enqueue.test.ts, salesforce-lane.test.ts, sf-jobs-retry.test.ts, launch-booking-api.test.ts` | A |
| `tests/integration/job-worker.test.ts (modified)` | A |
| `src/server/booking/swap.ts` | A then B |
| `src/server/mcp/tools-host-swap.ts, src/server/api/openapi-host-swap.ts` | A then B |
| `src/server/booking/manage.ts` | A then B |
| `src/server/slack/swap-admin-text.ts, src/server/slack/dm-booking-removed.ts` | A then C |
| `src/app/(app)/bookings/[id]/ChangeHostSlot.tsx` | A then C |
| `src/server/salesforce/jobs.ts, src/server/salesforce/settings.ts` | A then E |
| `src/server/booking/create.ts` | A then E |
| `src/server/api/services/bookings.ts` | A then E |
| `src/app/(app)/bookings/[id]/LeadLinkLines.tsx` | A then E |
| `src/server/salesforce/owner-sync.ts` | A then F |
| `src/app/(app)/bookings/[id]/OwnerSyncPanel.tsx` | A then F |
| `src/server/mcp/tools-time-off.ts, src/server/api/openapi-time-off.ts` | A then G |
| `src/server/webhooks/jobs.ts` | A then H |
| `src/server/api/services/booking-cancel.ts` | A then H |
| `src/server/mcp/tools-merchant-no-show.ts, src/server/api/openapi-merchant-no-show.ts` | A then H |
| `src/app/(app)/bookings/[id]/CancelBookingSlot.tsx, MerchantNoShowPanel.tsx` | A then H |
| `src/server/no-shows/jobs.ts, src/server/no-shows/sweep.ts, src/server/salesforce/no-show-task.ts` | A then I |
| `src/server/slack/dm-rep-no-show.ts` | A then I |
| `src/server/mcp/tools-rep-no-show.ts, src/server/api/openapi-rep-no-show.ts` | A then I |
| `src/app/(app)/bookings/[id]/RepNoShowPanel.tsx, RepNoShowCheckLines.tsx` | A then I |
| `src/server/scheduling/slots.ts (and any other file under src/server/scheduling/)` | B |
| `src/server/booking/load.ts, engine.ts, side-effects.ts, jobs.ts` | B |
| `src/server/graph/jobs.ts, src/server/graph/busy.ts` | B |
| `src/server/api/services/hostSwap.ts` | B |
| `src/app/api/v1/bookings/[id]/reassign/route.ts, src/app/api/v1/bookings/[id]/host-availability/route.ts` | B |
| `tests/unit/host-swap-*.test.ts, tests/integration/host-swap-*.test.ts` | B |
| `src/app/(app)/bookings/[id]/ChangeHost.tsx, change-host-actions.ts` | C |
| `src/server/email/jobs.ts, src/server/email/render.ts, src/server/email/i18n.ts, src/server/email/templates/* (new booking-host-changed.tsx, host-booking-assigned.tsx, host-booking-removed.tsx; changes to invitee.tsx)` | C |
| `messages/en.json, messages/es.json` | C |
| `src/server/slack/booking-notice-text.ts, src/server/slack/booking-notices.ts` | C |
| `tests/unit/swap-messages-*.test.ts, tests/integration/swap-messages-*.test.ts, tests/e2e/change-host.internal.spec.ts` | C |
| `n8n/sf-lead-actions.json, n8n/sf-lead-contact-count.json` | D |
| `tests/unit/n8n-sf-lead-actions-workflow.test.ts` | D |
| `n8n/sf-lead-create.json, tests/unit/n8n-sf-lead-workflow.test.ts` | E |
| `src/server/booking/types.ts` | E |
| `tests/unit/lead-link-*.test.ts, tests/integration/lead-link-*.test.ts` | E |
| `src/server/salesforce/admin.ts, src/server/salesforce/job-result.ts` | F |
| `src/server/salesforce/owner-resync.ts, src/server/salesforce/user-links.ts, src/server/salesforce/owner-sync-payload.ts (new)` | F |
| `src/server/ui/overview.ts, src/app/(app)/admin/(admin-only)/page.tsx` | F |
| `src/app/(app)/admin/(admin-only)/salesforce/** (jobs, lead-routing, bulk, N8nLeadNotice.tsx)` | F |
| `src/app/(app)/admin/(admin-only)/event-types/[id]/salesforce/** (SfSettingsForm.tsx, page.tsx)` | F |
| `src/app/(app)/admin/(admin-only)/users/** (UserRowActions.tsx, new SalesforceUserDialog.tsx)` | F |
| `src/app/(app)/admin/_actions/salesforce.ts, src/app/(app)/admin/_actions/users.ts` | F |
| `src/app/(app)/bookings/[id]/salesforce-owner-actions.ts` | F |
| `src/server/alerts/* (only if dead lane jobs need a change; they are alerted today)` | F |
| `tests/unit/owner-sync-*.test.ts, tests/integration/owner-sync-*.test.ts` | F |
| `src/server/time-off/index.ts, src/server/time-off/form.ts, src/app/(app)/admin/_actions/time-off.ts` | G |
| `src/server/api/services/timeOff.ts, src/app/api/v1/time-off/route.ts, src/app/api/v1/time-off/[id]/route.ts` | G |
| `src/app/api/cron/maintenance/route.ts (purge app.api_idempotency_keys older than 30 days)` | G |
| `tests/unit/time-off-api-*.test.ts, tests/integration/time-off-api-*.test.ts` | G |
| `src/server/no-shows/service.ts (new), src/server/api/services/merchantNoShows.ts (new)` | H |
| `src/app/api/v1/bookings/[id]/merchant-no-show/route.ts` | H |
| `src/server/webhooks/admin.ts, src/server/webhooks/no-show-body.ts (new), src/app/(app)/admin/(admin-only)/webhooks/**` | H |
| `src/server/booking/host-actions.ts, src/server/graph/delta.ts` | H |
| `src/app/(app)/bookings/_actions.ts, src/app/(app)/bookings/[id]/CancelBooking.tsx, merchant-no-show-actions.ts` | H |
| `tests/unit/merchant-no-show-*.test.ts, tests/integration/merchant-no-show-*.test.ts, cancel-after-start-*.test.ts, webhook-no-show-*.test.ts` | H |
| `src/server/no-shows/decide.ts, rep-actions.ts, lead-action-payloads.ts, admin-post.ts (new)` | I |
| `src/server/api/services/repNoShows.ts, src/app/api/v1/bookings/[id]/rep-no-show/clear/route.ts` | I |
| `src/app/(app)/bookings/[id]/rep-no-show-actions.ts` | I |
| `tests/unit/rep-no-show-*.test.ts, tests/integration/rep-no-show-*.test.ts` | I |
| `src/app/(app)/bookings/page.tsx` | J |
| `src/app/(app)/admin/no-shows/page.tsx (new, outside the admin-only group: admins and managers), src/server/no-shows/report.ts (new)` | J |
| `src/lib/nav.ts, tests/unit/nav.test.ts` | J |
| `src/app/(app)/teams/[id]/page.tsx` | J |
| `tests/unit/no-show-report-*.test.ts, tests/integration/no-show-report-*.test.ts, bookings-no-show-*.test.ts` | J |
| `docs/PLAN.md, docs/api-and-mcp.md, docs/webhooks.md, docs/audit-log.md, docs/n8n-workflows.md, docs/runbook.md, docs/settings.md, docs/salesforce-changes.md, docs/slack-setup.md, docs/slack-notes.md, docs/internal-ui.md, README.md` | K |
| `docs/go-live-checklist.md (new), scripts/verify-launch-apis.ts (new)` | K |
| `tests/integration/launch-concurrency-*.test.ts, tests/integration/launch-rollback-*.test.ts; tests/e2e/internal-seed.sql and tests/e2e/internal-helpers.ts if they must grow` | L |

Rules: (1) a package edits only its own files and files listed "A then <it>"; (2) `docs/superpowers/**` belongs to the orchestrator; (3) the plan files of other packages are read-only; (4) if a package finds it must touch another package's file, it stops and reports to the orchestrator, which decides (usually: the owner adds a hook, or L does it after the merge).

---

## Package order and dependencies

```
A ──> B ─┐
      C ─┤   (C compiles against A's swap stub and B's contract C6)
      D ─┤   (D needs only contract C5)
      E ─┤
      F ─┤   (F's handler runs the jobs B enqueues through A's enqueueOwnerSyncForSwap)
      G ─┼──> L (merge B..K, full suites, concurrency, rollback, rehearsal, reviews)
      H ─┤
      I ─┤   (I needs contract C5; D's workflow is tested separately)
      J ─┤
      K ─┘   (K documents the contracts; finalizes after B..J report)
```

| WP | Scope (spec 20) | Depends on | Plan file |
|---|---|---|---|
| A | Foundations: all migrations with RLS tests, switches, job kinds and stubs, lane and breaker, Lead Actions client, retry service, audit, webhook constants, booking API fields, registration points | none | `A-foundations.md` |
| B | `explainHostAvailability`, `loadPoolHost`, `swap.ts`, side effects, idempotency, role-aware Outlook delete, pinned hosts on reschedule, REST and MCP, OpenAPI | A | `B-host-swap-core.md` |
| C | Change host dialog; `booking_host_changed` (en, es), `host_booking_assigned`, `host_booking_removed`; Slack `booking_removed`, "previously" lines, admin posts | A; contract C6 | `C-swap-ui-messages.md` |
| D | `n8n/sf-lead-actions.json` (four actions), `n8n/sf-lead-contact-count.json`, offline tests (the pre-freeze SOQL run is an operations task) | contract C5 | `D-n8n-lead-actions.md` |
| E | Lead Create step 2 and tests; API `salesforceLeadId`; handler changes behind `SF_LEAD_ID_MATCH`; `sf_lead_matched_by`; Salesforce card lines | A | `E-lead-link-lead-create.md` |
| F | Owner sync handler; per-page checkbox and Lead routing column; re-sync with override; Salesforce user links dialog; Admin > Salesforce jobs and overview for the new kinds; single and bulk retry UI | A; contract C6 | `F-owner-sync.md` |
| G | Time off API service, routes, MCP tools, idempotency, maintenance purge | A | `G-time-off-api.md` |
| H | Merchant no-show service, booking page, REST and MCP, slim webhook body and dispatcher, webhook form rule, cancellation-after-start in TS, Outlook delta change | A | `H-merchant-no-shows-cancel-rule.md` |
| I | Sweep, `decideRepNoShow`, check and follow-up handlers, `rep_no_show` DM and admin post, Task create and clear, clear and keep | A; contract C5 | `I-rep-no-show-checker.md` |
| J | `noShow` filter and badge, Host column fix, `/admin/no-shows`, Distribution columns and fix | A | `J-lists-reporting.md` |
| K | Spec 14 docs, `scripts/verify-launch-apis.ts`, go-live checklist changes (spec 18.4) | contracts | `K-docs-verification.md` |
| L | Merge B to K; full suites; concurrency and rollback-compatibility tests; migration rehearsal; security and code review; `pnpm build` once | B to K | `L-integration-review.md` |

A runs first on `launch-apis`; the orchestrator merges or fast-forwards it and gives its commit to B to L. B to K run in parallel. L runs last.

## Plan files

All in `docs/superpowers/plans/2026-12-08-launch-apis/`:

- `00-overview.md` (this file)
- `A-foundations.md`
- `B-host-swap-core.md`
- `C-swap-ui-messages.md`
- `D-n8n-lead-actions.md`
- `E-lead-link-lead-create.md`
- `F-owner-sync.md`
- `G-time-off-api.md`
- `H-merchant-no-shows-cancel-rule.md`
- `I-rep-no-show-checker.md`
- `J-lists-reporting.md`
- `K-docs-verification.md`
- `L-integration-review.md`
