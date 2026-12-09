# BTC Scheduler: Implementation Plan

Status: **Approved 2026-10-02.** Build in progress. Decisions are recorded in section 13.

Owner: Mike Perticone. Last updated: 2026-10-02.

---

## 1. Summary

BTC Scheduler is a Big Think Capital branded scheduling platform that replaces Calendly. Employees sign in with Microsoft 365. Their Outlook calendars feed availability and receive every booking. Booking pages can belong to an individual or to a team, and team pages can use round-robin or collective assignment. Team rosters can be driven by Salesforce Queues, and roster changes are pushed to Slack channels. Booking pages come in English and Spanish variants that share Salesforce settings but route to different reps. A per-page admin toggle creates a Salesforce Lead through n8n.

## 2. Architecture

```
                         +-----------------------------+
 Invitee (browser) ----> |  Next.js on Vercel          |
 Employee (browser) ---> |  - App Router UI (RSC)      |
                         |  - Route handlers (/api/*)  |
                         |  - Server actions           |
                         +------+-----------+----------+
                                |           |
                 Postgres (Drizzle, pooled) |  outbound HTTPS
                                |           |
                    +-----------v--+     +--v------------------------------+
                    |  Supabase    |     | Microsoft Graph (calendar)      |
                    |  Postgres    |     | Resend (email)                  |
                    |  RLS on all  |     | Slack Web API (bot token)       |
                    |  tables      |     | n8n @ api.bigthinkcapital.com   |
                    +-----------^--+     |   -> Salesforce (JWT + broker)  |
                                |        +--^------------------------------+
                    Vercel Cron |           |
                 (every minute) |           | inbound, signed
                    +-----------+--+     +--+------------------------------+
                    | Job worker    |     | Graph change notifications     |
                    | (jobs outbox) |     | SF Flow / Apex queue push      |
                    +---------------+     | n8n queue snapshot poller      |
                                          +---------------------------------+
```

### 2.1 Key decisions

| Area | Decision | Reason |
|---|---|---|
| Framework | Next.js (App Router, TypeScript, strict mode) on Vercel | Requested stack. |
| Data access | Drizzle ORM over the Supabase pooler, server-side only | The booking flow needs real multi-statement transactions, row locks and advisory locks. `supabase-js` cannot run a transaction outside an RPC. |
| RLS enforcement | Every user-scoped query runs inside a transaction that executes `SET LOCAL ROLE authenticated` and `SET LOCAL request.jwt.claims = '{"sub": <user_id>, "app_role": ...}'`. Policies use `auth.uid()` and helper functions such as `is_admin()` and `is_team_admin(team_id)`. | RLS is the enforcement layer for employee data, not only a backstop. No Supabase JWT is minted or sent to the browser. |
| Privileged paths | Cron jobs, webhooks and the public booking engine run under a dedicated `app_service` role that has `BYPASSRLS`, and they only touch the database through a small, reviewed module (`src/server/service/*`). | Webhooks and public bookings act on behalf of no signed-in user. Keeping them in one module keeps the bypass auditable. |
| Public reads | Public pages read only from views that expose public-safe columns (`public_event_types_v`, `public_hosts_v`). | Prevents leaking Salesforce IDs, emails of non-assigned members, weights, or internal flags. |
| Auth | Custom Entra ID OIDC flow (authorization code + PKCE, confidential client) in route handlers. The app issues its own session: an httpOnly, Secure, SameSite=Lax cookie holding an opaque session ID that maps to a `sessions` row. | Supabase Auth's Azure provider returns the Graph refresh token only once and never refreshes it. One flow must produce both the login and a long-lived Graph token. |
| Token storage | Graph access and refresh tokens encrypted with AES-256-GCM (random 96-bit IV per value, key ID prefix to allow rotation). Key from `TOKEN_ENCRYPTION_KEY`. | Requested. Key ID prefix allows key rotation without downtime. |
| Times | Luxon. All timestamps stored as `timestamptz` (UTC). Availability rules stored as local wall-clock times plus an IANA zone, and expanded per date so DST is handled correctly. | Luxon's zone handling is explicit and testable. |
| i18n | `next-intl`. Locales defined in one config (`src/i18n/locales.ts`). Message catalogs in `messages/{locale}.json`. | Adding a language is a config and catalog change, not a code change. |
| Background work | One `jobs` table (outbox) with `kind`, `payload`, `status`, `attempts`, `run_at`, `locked_until`, `last_error`, `idempotency_key`. A Vercel Cron route runs every minute and claims work with `FOR UPDATE SKIP LOCKED`. Retries use exponential backoff with jitter. | Works on Vercel with no additional infrastructure. Requires the Vercel Pro plan for per-minute crons. |
| Rate limiting | Postgres-backed fixed-window counter keyed by IP hash plus route, plus a Vercel Firewall rate-limit rule on `/api/public/*`. | No Redis needed at BTC's traffic volume. The firewall rule stops floods before they reach the database. |
| Bot protection | Cloudflare Turnstile on the booking submit, reschedule and cancel forms. Verified server-side. | Requested. |
| Email | Resend with React Email templates, rendered per locale. | Requested. |
| Testing | Vitest for unit tests. Integration tests run against a real local Postgres (Supabase CLI) with Graph, Slack, Resend and n8n mocked through MSW. Playwright for a booking-flow smoke test. | The double-booking and assignment tests need real Postgres locking semantics. |

### 2.2 Repository layout

```
/src
  /app
    /(public)/[userSlug]/...            individual pages and booking flow
    /(public)/t/[teamSlug]/...          team pages and booking flow
    /(public)/b/[token]/...             reschedule and cancel (tokenized)
    /(app)/dashboard/...                host dashboard
    /(app)/admin/...                    admin and team admin pages
    /api/auth/*                         Entra sign-in, callback, sign-out
    /api/graph/notifications            Graph change notifications
    /api/sync/queue-membership          Salesforce push
    /api/sync/queue-snapshot            n8n poller snapshot
    /api/cron/*                         Vercel Cron entry points
    /api/public/*                       slots, book, reschedule, cancel
  /server
    /auth  /crypto  /db  /graph  /slack  /salesforce  /email
    /scheduling   slot engine, round-robin, collective (pure functions)
    /booking      booking transaction
    /sync         queue diffing, safety rail
    /jobs         worker and handlers
  /i18n  /theme  /components
/supabase/migrations                    SQL migrations, RLS policies
/n8n                                    importable workflow JSON
/docs                                   plan, runbook, n8n, Salesforce changes
/tests                                  unit and integration tests
/scripts/seed.ts
```

## 3. Data model

All primary keys are UUIDv4. Every table has `created_at` and `updated_at`. RLS is enabled on every table. Enums are Postgres enums.

### 3.1 Identity and access

| Table | Key columns | Notes |
|---|---|---|
| `users` | `id`, `entra_oid` (unique), `email` (citext, unique), `name`, `timezone`, `slug` (unique), `languages` (text[], e.g. `{en,es}`), `role` (`user` / `manager` / `admin`), `photo_url`, `is_active` | `role` is global; `user` is shown as Agent. Team admin rights live in `team_admins`. What each role may do is in `src/lib/permissions.ts` and section 6.5. `timezone` is the zone the slot engine uses for the host's days, including all-day Outlook events (4.1). |
| `admin_seeds` | `email` | Emails promoted to `admin` on first login and on every login. Seeded from `ADMIN_EMAILS`. |
| `sessions` | `id` (opaque token hash), `user_id`, `expires_at`, `user_agent`, `ip_hash` | Server-side sessions. Revocable. |
| `impersonations` | `id` (cookie token hash), `admin_user_id`, `admin_session_id`, `target_user_id`, `started_at`, `expires_at`, `ended_at`, `end_reason` | Admin "Sign in as" (section 6.1). At most 60 minutes, bound to the admin's session. |
| `salesforce_user_links` | `user_id` (pk), `sf_user_id` (005 prefix, 18 characters), `set_by`, `set_at` | Added 2026-12-09. An admin-set Salesforce User Id for a person whose email differs between the two systems (Admin > Users > More actions > Salesforce user…; audited as `user.salesforce_link`). The Lead owner sync and the rep no-show check use it instead of the email lookup. Admin-only through RLS. |
| `calendar_connections` | `user_id`, `status` (`healthy` / `broken` / `disconnected`), `access_token_enc`, `refresh_token_enc`, `token_expires_at`, `scopes`, `subscription_id`, `subscription_expires_at`, `client_state_hash`, `delta_link_enc`, `last_synced_at`, `last_error` | One row per user in v1. |
| `busy_blocks` | `user_id`, `graph_event_id`, `ical_uid`, `start_at`, `end_at`, `show_as`, `is_all_day`, `booking_id` (nullable, set for the app's own events) | GiST index on `(user_id, tstzrange(start_at, end_at))`. |

### 3.2 Availability

| Table | Key columns | Notes |
|---|---|---|
| `availability_schedules` | `id`, `owner_user_id` or `owner_team_id`, `name`, `timezone`, `weekly_rules` (jsonb: per weekday, list of `{start: "09:30", end: "18:30"}`), `is_default` | Default template is America/New_York, 9:30 to 18:30, Monday to Friday. |
| `availability_overrides` | `schedule_id`, `date`, `intervals` (jsonb, empty means unavailable) | Date-specific overrides. |
| `user_settings` | `user_id`, `unavailable_show_as` (text[], default `{busy,tentative,oof}`), `default_schedule_id`, `daily_booking_cap` | Per-user setting for which Outlook states block time. |
| `time_off` | `user_id`, `starts_at`, `ends_at`, `all_day`, `timezone`, `note` (at most 200 characters), `created_by`, `created_at` | Added 2026-11-20. A person's time off, stored as UTC instants; `timezone` is the zone the input was read in. Blocks the person on every page they host. Not written to Outlook. No updates: delete and add again. Users manage their own rows, admins anyone's, managers read all. |

### 3.3 Teams and sync

| Table | Key columns | Notes |
|---|---|---|
| `teams` | `id`, `name`, `slug`, `membership_source` (`manual` / `salesforce_queue` / `queue_plus_manual`), `outlook_conflict_policy` (`auto_cancel` / `flag`), `removal_policy` (`keep_bookings` / `reassign`), `mass_removal_threshold_pct` (default 50), `last_synced_at`, `sync_health` | |
| `team_members` | `team_id`, `user_id` (nullable until onboarded), `sf_user_id`, `email` (citext), `status` (`active` / `paused` / `pending_onboarding`), `source` (`queue` / `manual`), `weight` (default 1), `priority_tier` (default 1), `daily_cap`, `rr_assignment_count`, `rr_last_assigned_at`, `paused_reason` | Unique on `(team_id, email)`. Rows are never deleted by sync, so round-robin history survives pause and unpause. |
| `team_admins` | `team_id`, `user_id` | |
| `team_sf_queues` | `team_id`, `queue_id` (18-char Group ID), `queue_name`, `last_snapshot_at`, `last_snapshot_hash` | |
| `team_slack_channels` | `team_id`, `channel_id`, `channel_name`, `mode` (`add_only` / `add_and_remove`), `dry_run` (default true), `protected_slack_user_ids` (text[]), `notify_channel_id`, `health` (`ok` / `bot_not_in_channel` / `error`), `last_error` | |
| `slack_identities` | `user_id`, `slack_user_id`, `resolved_at` | Cache for `users.lookupByEmail`. |
| `membership_events` | `team_id`, `team_member_id`, `email`, `old_status`, `new_status`, `source` (`push` / `poll` / `manual` / `admin`), `actor_user_id`, `detail` (jsonb), `created_at` | Append-only. Feeds Slack jobs. |
| `sync_alerts` | `team_id`, `kind` (e.g. `mass_removal_blocked`), `detail`, `resolved_at`, `resolved_by` | Safety rail output. |

### 3.4 Event types and bookings

| Table | Key columns | Notes |
|---|---|---|
| `event_types` | `id`, `owner_user_id` or `team_id` (check constraint: exactly one), `slug`, `language` (`en` / `es`), `parent_event_type_id`, `overrides` (text[] of setting keys the variant overrides), `name`, `description` (jsonb per locale), `durations` (int[]), `default_duration`, `location_type` (`teams` / `phone` / `in_person` / `custom`), `location_detail`, `schedule_id`, `buffer_before_min`, `buffer_after_min`, `min_notice_min`, `max_per_day`, `booking_window_days`, `slot_interval_min`, `scheduling_mode` (`individual` / `round_robin` / `collective`), `rr_strategy` (`fairness` / `weighted` / `priority`), `rr_sticky_returning_invitee` (bool), `is_active`, `is_listed` | Unique on `(owner, slug, language)`. A variant row shares `slug` with its parent and differs by `language`. |
| `event_type_hosts` | `event_type_id`, `team_member_id`, `is_required` (collective), weight and tier overrides | Optional subset of a team's members per event type. Empty means the whole team. Variants define their own pool here. |
| `event_type_questions` | `event_type_id`, `key` (stable, used in SF mapping), `type` (`text` / `textarea` / `phone` / `email` / `dropdown` / `checkbox`), `label` (jsonb `{en, es}`), `options` (jsonb per locale), `required`, `position` | Variants inherit questions from the parent unless `questions` is in `overrides`. |
| `event_type_sf_settings` | `event_type_id`, `create_sf_lead` (default false), `field_mapping` (jsonb: source key to Lead field API name), `static_values` (jsonb), `campaign_id`, `owner_mode` (`assigned_host` / `fixed` / `assignment_rules`), `owner_fixed_id`, `lead_mode` (`match_or_create` / `update_only` / `create`, added in BTCSCHED-71), partner extras (all off by default): `log_skipped_converted`, `partner_notify_lead_created`, `partner_duplicate_check`, `partner_email_to` (text[], at most 5), `partner_email_bcc` (text[], at most 3), `partner_email_reply_to`, `sync_owner_on_host_change` (boolean, default false; added 2026-12-09: the per-page setting "Change the Salesforce Lead owner when the host changes", section 5.2) | Variants read the parent's row unless they have their own row. Admin-only via RLS. Recipient lists are checked by `app.is_email_list()`; an email option needs at least one recipient. |
| `bookings` | `id`, `event_type_id`, `language`, `status` (`confirmed` / `cancelled` / `rescheduled` / `flagged`), `start_at`, `end_at`, `invitee_name`, `invitee_email`, `invitee_phone`, `invitee_timezone`, `manage_token_hash`, `cancel_reason`, `rescheduled_from_id`, `sf_lead_id`, `sf_lead_status`, `sf_lead_id_requested`, `sf_lead_matched_by`, `idempotency_key` | Invitee links use a 32-byte random token. Only its SHA-256 hash is stored. `sf_lead_id_requested` (added 2026-12-09) is the Lead Id an admin's API booking supplied, stored as 18 characters and never copied into `sf_lead_id`, which only a Lead Create answer sets; `sf_lead_matched_by` is `lead_id`, `email` or `created`. Both are admin-only data: Salesforce Ids never appear on public pages, manage pages, invitee emails or webhooks. |
| `booking_hosts` | `booking_id`, `user_id`, `role` (`primary` / `collective`), `blocked_range` (tstzrange including buffers), `graph_event_id`, `ical_uid`, `active` (bool), `reassigned_at`, `assigned_at`, `assignment` | **Exclusion constraint** `EXCLUDE USING gist (user_id WITH =, blocked_range WITH &&) WHERE (active)`. This makes a double booking of one host impossible at the database level. `assigned_at` (default `now()`; null on rows from before 2026-12-09, read as assigned when the booking was created) and `assignment` (`swap` or `swap_forced` for a manual host change, otherwise null) record manual swaps (section 4.6). |
| `booking_answers` | `booking_id`, `question_id`, `question_key`, `value` | |
| `email_reminders` | `booking_id`, `offset_min`, `job_id` | Created per booking from the event type's reminder settings. |
| `booking_no_shows` | `id`, `booking_id`, `kind` (`merchant` / `rep`), `user_id` (rep rows: the rep it counts against), `marked_by`, `marked_by_role` (`host` / `admin` / `system`), `source` (`web` / `api` / `mcp` / `system`), `mode` (rep rows: `record` / `notify`), `note` (merchant rows, at most 500, never sent anywhere), `check_id`, `sf_task_id` (rep rows in `notify` mode), `disputed_at`, `disputed_by`, `dispute_closed_at`, `dispute_closed_by`, `created_at`, `undone_at`, `undone_by`, `undone_by_role`, `undo_reason` | Added 2026-12-09. One row per mark; history is kept by `undone_at`. Not a booking status and not booking columns. At most one active row per booking and kind, and at most one rep row per booking ever. Select policy: the booking must be readable, and rep rows in `record` mode are visible to managers and admins only. No insert, update or delete grants; SECURITY DEFINER functions write it (section 4.7). |
| `rep_no_show_checks` | `id`, `booking_id`, `attempt`, `due_at` (end + 30 minutes), `checked_at`, `rep_user_id`, `mode`, `outcome` (`pending` / `held` / `rep_no_show` / `merchant_no_show` / `not_evaluated` / `error`), `reason`, `evidence` (jsonb) | Added 2026-12-09. One row per evaluation; `attempt` 2 or more is a re-check after a merchant no-show was undone. Evidence holds picklist values, times, actors and counts, never contact details or Salesforce Ids. Readable by managers and admins only; written by the service connection. |

### 3.5 Operations

| Table | Key columns | Notes |
|---|---|---|
| `jobs` | `id`, `kind` (`sf_lead_create`, `slack_invite`, `slack_kick`, `email_send`, `graph_event_upsert`, `graph_event_delete`, `graph_subscription_renew`, ...), `payload`, `status` (`pending` / `running` / `succeeded` / `failed` / `dead`), `attempts`, `max_attempts`, `run_at`, `locked_until`, `idempotency_key` (unique per kind), `last_error`, `result` | The user's `sf_lead_jobs` requirement is met by `jobs` rows of kind `sf_lead_create` plus `job_attempts`. A dedicated `sf_lead_jobs` view gives the admin UI a typed list. |
| `job_attempts` | `job_id`, `attempt_no`, `request_summary` (redacted), `response_code`, `error`, `duration_ms` | Secrets and tokens are stripped before writing. |
| `audit_log` | `actor_user_id`, `action`, `entity_type`, `entity_id`, `before`, `after`, `ip_hash`, `created_at` | Append-only (no update or delete grants). Written for every admin change in the security section. |
| `rate_limits` | `key`, `window_start`, `count` | |
| `webhook_nonces` | `source`, `nonce`, `received_at` | Replay protection. Rows older than the timestamp window are purged. |
| `alert_state` | `key`, `category`, `created_at` | Added 2026-12-02. One row per condition the alerts cron has reported, so each is posted once. Service connection writes only; admins may read. |
| `circuit_breakers` | `name` (`n8n_lead_create` / `n8n_lead_actions`), `consecutive_failures`, `open_until`, `updated_at` | Added 2026-12-09. State of the two n8n circuit breakers of the Salesforce lane. RLS on, no `app_user` grants. |
| `api_idempotency_keys` | `key` (`api_<sha256(callerUserId:key)>`), `kind`, `request_hash`, `resource_id`, `created_at` | Added 2026-12-09. Remembers time off API requests that carried an `idempotencyKey`, so a replay never recreates a deleted block. Admin-only; rows older than 30 days are deleted by the maintenance cron. |

**Jobs worker (2026-12-02).** The main worker (`/api/cron/jobs`) claims one job at a time in `run_at` order with `FOR UPDATE SKIP LOCKED`, holds a 90-second lock, and starts no job within 15 seconds of its route's time limit. A stale job whose last attempt was cut off goes dead, and the cut-off attempt is recorded. `enqueue()` without a run time uses `clock_timestamp()`, so jobs run in the order they were queued. `max_attempts` per kind: `graph_event_upsert` and `graph_event_delete` 14 (about 3.5 to 7 hours), `graph_delta_sync` 3, `sf_lead_create` at least 8 on its own schedule (`docs/n8n-workflows.md`), others 8. Throttled Graph jobs wait at least 60 seconds. Delta syncs run only on their own worker (`/api/cron/graph-delta-jobs`), with at most one waiting job per user plus one follow-up behind a running job; their Graph calls use a 10-second timeout, one retry and inline waits of at most 5 seconds. Succeeded delta sync jobs are kept 7 days, other succeeded jobs 90 days. A new job kind needs an entry in `src/server/jobs/kinds.ts`, a handler in the registry and an entry in `tests/unit/job-registry.test.ts`.

**Alerts (2026-12-02).** The alerts cron (`/api/cron/alerts`, every 10 minutes) reports, once each, to the admin Slack channel: new error log entries (key `error:<id>`), jobs that went dead (`job_dead:<job id>:<attempts>`; dead delta syncs are keyed `job_dead:delta:<user id>:<last successful sync, ms>`, so a failing mailbox is reported once per failure streak and not at all if a later sync succeeded), connections that turned broken (`connection_broken:<user id>:<broken_at ms>`), healthy connections without a successful delta sync for over an hour, counted from the later of the last sync and `calendar_connections.status_changed_at` (`delta_stale:<user id>`, deleted when the sync recovers), and open queue sync alerts (`sync_alert:<id>`). It looks back 24 hours; `alert_state` rows are kept 8 days. Reminders cancelled with their booking or host and failed alert posts are not reported. Job kinds: `slack_admin_alert` (its payload carries the message text, without invitee details or tokens) and `outlook_reconnect_email`. A dead Outlook upsert on a live booking whose primary host has no event, a dead upsert of an existing event, or a dead delete after the host left the booking emails that host a dedicated notice (`host_outlook_failed`), whatever their notification setting, once per booking, operation and host, and not for ended bookings or inactive hosts. Admins retry dead Outlook event and email jobs with `app.retry_dead_job()`; anyone who can read a booking sees its failed Outlook jobs through `app.booking_outlook_upsert_job()` and `app.booking_outlook_delete_failures()`. Operations: `docs/runbook.md`.

**Salesforce lane (2026-12-09).** Jobs that call n8n run on their own cron route, `/api/cron/salesforce-jobs` (every minute, the ninth cron), not on the main worker: `sf_lead_create`, `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup` and `sf_rep_no_show_task` (`SALESFORCE_JOB_KINDS`, left out of `mainWorkerKinds` like the delta syncs). A slow n8n or Salesforce therefore never delays confirmation emails, Outlook writes or Slack. The route first runs the rep no-show sweep (section 4.7), then the lane. Two circuit breakers (`n8n_lead_create` for `sf_lead_create`, `n8n_lead_actions` for the other kinds, so an inactive Lead Actions workflow cannot pause Lead Create) open for 5 minutes after 5 consecutive transient n8n failures (timeout, network error, 401, 404, 429, 5xx); while open the lane does not claim that breaker's kinds, so jobs stay pending and use no attempts, and one job is tried after the pause. A success, or any answer from n8n that is not a transient failure, resets the count. Admin > Salesforce jobs and the Admin overview show "paused until <time>". `app.sf_jobs` is a security-invoker view over the five kinds. Admins retry dead jobs one by one or in bulk (`app.retry_sf_job`, `app.retry_sf_jobs`, up to 500 per run, audited as `sf_job.retry` and `sf_job.retry_bulk`). On a rollback to older code `sf_lead_create` runs on the older main worker again, and the new kinds stay pending until newer code is promoted.

## 4. Core algorithms

### 4.1 Slot generation (pure, unit-tested)

Inputs: the resolved event type settings, the schedule with overrides, busy blocks per candidate host, existing bookings, "now," and the invitee's zone (display only).

1. For each date in `[today + min_notice, today + booking_window_days]`, expand weekly rules and date overrides in the **schedule's zone** with Luxon. This produces UTC intervals and handles DST gaps (2:00 to 3:00 does not exist) and overlaps.
2. Step through each interval at `slot_interval_min`. A slot is `[t, t + duration]`. Its blocked range is `[t - buffer_before, t + duration + buffer_after]`.
3. A host is free if the blocked range does not intersect busy blocks whose `show_as` is in the host's unavailable set, the host's time off (`app.time_off`, always blocking, added 2026-11-20), or any active `booking_hosts.blocked_range`. All-day events are treated as busy for the whole local day only when their `show_as` is in the unavailable set.
4. Drop slots earlier than `now + min_notice` and hosts at their per-day cap (counted in the host's local day).
5. Mode rules: individual means the owner is free. Round-robin means at least one eligible member is free. Collective means every required member is free.

Added 2026-12-02, changed 2026-12-03. All-day events block the host's whole local day in `users.timezone` (FB-04): the delta sync, the window sync and the live getSchedule check store them from local midnight to local midnight in that zone, and the slot engine anchors them again in the host's zone. A team event type without its own schedule steps the slot grid from each host's schedule and ends each host's booking window at the end of the local day in that host's schedule zone (FB-12); hosts whose hours start at different minutes can therefore produce interleaved start times. The busy cache covers today minus 1 day to the longest active booking window plus 7 days (5.1).

### 4.2 Round-robin assignment (inside the booking transaction)

Eligible: `team_members.status = 'active'`, the calendar connection is `healthy`, free at the slot, and under the daily cap.

- **Fairness:** pick the eligible member with the oldest `rr_last_assigned_at` (nulls first). Ties go to the lowest `rr_assignment_count`, then a stable hash.
- **Weighted:** pick the member whose `rr_assignment_count / weight` is lowest (a deterministic smooth weighted round-robin, not random). This gives exact long-run proportions and is testable.
- **Priority tiers:** restrict to the lowest-numbered tier that has an eligible member, then apply fairness within that tier.
- **Sticky returning invitee (optional):** if the invitee email has a prior booking on this team with a host who is eligible now, assign that host.
- **Reschedule:** prefer the original host if eligible, otherwise run the strategy again.

### 4.3 Booking transaction

```
BEGIN;
  -- 1. Serialize assignment decisions for this team (or host) briefly.
  SELECT pg_advisory_xact_lock(hashtext('assign:' || team_or_host_id));
  -- 2. Lock candidate member rows (prevents two bookings both choosing or skipping the same person).
  SELECT ... FROM team_members WHERE ... FOR UPDATE;
  -- 3. Re-check availability against busy_blocks, time_off and booking_hosts.
  -- 4. Choose host(s) with the strategy above.
  -- 5. INSERT bookings, booking_hosts (the exclusion constraint is the final guard), booking_answers.
  -- 6. UPDATE team_members SET rr_assignment_count = +1, rr_last_assigned_at = now().
  -- 7. INSERT jobs: graph_event_upsert, email_send (confirmation and reminders), sf_lead_create (if enabled).
COMMIT;
```

Before the transaction, the server calls Graph `getSchedule` for the candidate hosts (2-second timeout, cache fallback) and writes any new busy blocks, so the in-transaction check reflects Outlook. The Outlook event is created by a job right after commit, and the confirmation page waits up to about 3 seconds for the job so it can show the Teams link. If Graph is down, the booking still holds and the job retries.

On a reschedule the live check ignores the booking's own Outlook event: for each old host it drops exactly one live busy block whose start and end equal the old booking's, so a new time that overlaps the current one is not refused, and a round-robin booking keeps its host. Every other block still counts.

Teams confirmation and rescheduled emails wait for the Teams link while the primary host has no Outlook event and an upsert job of the booking created less than 5 minutes ago is still open, then go out without it. Slack booking notices wait up to 3 minutes after they are queued while the booking's upsert job is open. Both cover new bookings and round-robin reassignments; a reassignment clears the previous host's Teams link from the booking, so no message offers the link of a deleted meeting.

The Outlook event lists the invitee as a required attendee, so Outlook sends the invitee the calendar invitation and its later updates and cancellation. Invitee emails therefore carry no `.ics` attachment, and the confirmation and manage pages show no add-to-calendar links (UX-02, decided 2026-12-02): a separate calendar file created a second entry that stayed on the invitee's calendar after a cancellation. `GET /b/{token}/ics` still serves the file for links that were already sent; its ORGANIZER line names the host with the `EMAIL_FROM` address (no ORGANIZER line when that address cannot be parsed). Invitee and host email subjects and previews show the time zone after every time.

Booking emails are sent from `EMAIL_FROM` with a Reply-To, so replies reach a person. Invitee emails (confirmation, reschedule, including the one sent after a round-robin reassignment, cancellation and reminder) reply to the booking's current primary host: the host the booking is assigned to now, or the primary host of a collective booking. When that host is not an active user, the email has no Reply-To and replies go to `EMAIL_FROM`; no other team member's address is used. Host booking emails (booking notice, agent reminder and conflict email) reply to the invitee. The Outlook failure alert has no Reply-To. Partner emails use the page's own Reply-To (`docs/partner-extras.md`).

### 4.4 Variant resolution

`resolveEventType(id)` loads the row and, if `parent_event_type_id` is set, merges it with the parent. Inherited keys come from the parent unless the key is listed in `overrides`. Inheritable groups: `sf_settings`, `durations`, `questions`, `branding`, `location`, `buffers`. Routing (`event_type_hosts`, `rr_strategy`, `schedule_id`, `scheduling_mode`) always belongs to the variant. The admin UI renders the same resolver output side by side, with an "inherited" or "overridden" badge on each field.

### 4.5 Queue snapshot diffing

Input: `{ queueId, members: [{ sfUserId, email, isActive }], snapshotAt }` for every linked queue.

1. Union members across all queues linked to a team. Drop inactive users (inactive counts as removed).
2. Compare with `team_members` where `source = 'queue'`. Manual members are never touched by sync.
3. Compute additions, removals (to `paused`) and reinstatements (to `active`, or `pending_onboarding` when there is no app user or no healthy calendar).
4. **Safety rail:** if removals exceed `mass_removal_threshold_pct` of current active queue members, write nothing. Create a `sync_alert` and notify admins.
5. Otherwise apply changes, write `membership_events` with `source = 'poll'`, and enqueue Slack jobs.
6. If `removal_policy = 'reassign'`, enqueue reassignment of the paused member's future bookings (round-robin again, update Outlook, notify the invitee).

Push events (`/api/sync/queue-membership`) apply the single change immediately, with `source = 'push'`. The poller remains the source of truth and corrects any drift.

Added 2026-10-23 (BTCSCHED-49 to 51): removals also cover collective hosts, kept bookings are listed for review, Slack jobs are queued only for teams with Slack links, a team can link one Slack user group, and every run is recorded for the sync status view. See `docs/queue-slack-sync.md`.

### 4.6 Host swap (2026-12-09)

An admin, or a team admin on their team's pages, can change the host of a future booking (Change host on the booking page, `POST /api/v1/bookings/{id}/reassign`, MCP `reassign_booking_host`). Hosts, page owners and managers cannot. Detail and operations: `docs/api-and-mcp.md`, `docs/runbook.md` ("Host swap and Salesforce owner sync").

- **Targets.** Admins: any active user with a healthy Outlook connection. Team admins: active members of the page's team. Never allowed, whoever asks and whatever they force: an imported, cancelled, rescheduled or started booking; a target who is inactive, already a host, without a healthy Outlook connection or with another BTC Scheduler meeting at that time (the exclusion constraint also stops it); a host who changed since the request started (`host_changed`).
- **Availability.** The target is checked live in Outlook over the booking's blocked range (the page's buffers included), plus time off and working hours, by `explainHostAvailability()`, which shares its code with the slot engine. Soft conflicts: Outlook busy, Outlook not checked live, outside working hours (admins and team admins may override), time off or out of office (only admins may override; team admins see "unavailable" without times). Daily caps are not checked.
- **Assign anyway.** The web button, and `force: true` on REST, override the soft conflicts the caller may override and need a reason of 3 to 500 characters. MCP cannot force: it answers `host_unavailable` with `canForce: false`. The booking history shows that the swap was forced and which kinds of conflict were overridden; the reason and the conflict times are in an admin-only audit entry (`booking_swap.detail`). Every forced swap is posted to the admin Slack channel.
- **Effects.** The new host takes the old host's role (primary or collective); the old host's row is set inactive with `reassigned_at` (which fires `booking.reassigned`). A new primary gets a new Outlook event with a new Teams link, and the old event is deleted 60 seconds later, so the merchant receives the new invitation first. The merchant and both hosts are emailed (hosts regardless of `notify_host_by_email`; the removed host's email carries no merchant contact details), Slack posts and DMs follow `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS`, reminders move to the new host, and a flagged booking becomes confirmed. Round-robin credit goes to the new host only the first time they are assigned the booking and only when they are a team member.
- **Reschedule after a swap.** A manually swapped host is kept when the booking is rescheduled, by any path. The new time is checked against each kept host's own schedule, time off, Outlook and BTC bookings, and there is no forcing: a conflict makes the time unavailable. Bookings without a swapped host reschedule as before.
- **Sign in as.** Swaps are refused while an admin is signed in as someone.

### 4.7 No-shows (2026-12-09)

**Merchant no-show.** Any active host of a booking marks the merchant as a no-show from the meeting's start until 7 days after its end; admins can at any time. Team admins, page owners and managers cannot, and nobody can while signed in as someone. The mark can be undone. It is not written to Salesforce and sends no Slack message; webhook endpoints can subscribe to `booking.no_show` and `booking.no_show_removed`.

**Rep no-show.** Thirty minutes after a meeting's scheduled end, a check reads the Salesforce Lead through the Lead Actions workflow (`lead_status`). It counts a rep no-show against the active primary host only when that rep owned the Lead at the meeting start, the Lead is not converted, its Status Detail still says "Meeting Booked", and no non-integration user changed Status or Status Detail, converted the Lead or stamped "Meeting No Show" between the start and the check's due time. Only changes inside that window count, so a late check gives the same answer as one on time. Anything doubtful is recorded as "not evaluated" with a reason, never as a rep no-show: no confirmed Lead, a deleted or merged Lead, a rep not found in Salesforce, a Lead owned by someone else at the start, a Lead booked for a different time, other open Leads or Contacts with the same email, missing or inconsistent history, a flagged booking, a booking cancelled after the start, a forced or late assignment (less than 2 hours before the start, or any host who got the booking through Assign anyway), or an Outlook event that was never created. Collective co-hosts are not charged. Imported Calendly bookings are never checked.

- **Switches.** `REP_NO_SHOW_MODE` is `off` (nothing is checked), `record` (results are stored and visible to admins and managers only, enforced by RLS; no DM, admin post, Salesforce Task or webhook) or `notify` (the rep is messaged, the admin channel is told, a completed "BTC Scheduler: Rep No-Show" Task is added to the Lead unless `REP_NO_SHOW_SF_TASK` is off, and `booking.rep_no_show` goes to unscoped webhook endpoints). `REP_NO_SHOW_SINCE` is required while the mode is not `off`: meetings that ended before it are never checked. Deploy value: `off`. The owner's decision is `record` for the pilot plus five business days before `notify`.
- **Disputes and clearing.** A host who marks the merchant no-show after a rep no-show was recorded does not remove it: the rep record becomes "disputed" for admin review. Admins clear a rep no-show with a reason (the Task is renamed "(cleared)", not deleted) or keep a disputed one.
- **Follow-up read.** For every rep no-show a job reads the Lead again 24 hours after the due time and stores the first later change by a user, so the pilot data shows how many reps act after the window.
- **Reporting.** `/admin/no-shows` (admins; managers read only), the bookings list filter, and the booking page notices.

**Salesforce Lead owner sync.** See section 5.2.

## 5. Integrations

### 5.1 Microsoft Graph

- Delegated scopes as requested. `OnlineMeetings.ReadWrite` is not required to create Teams-enabled events (`isOnlineMeeting: true` and `onlineMeetingProvider: "teamsForBusiness"` work with `Calendars.ReadWrite`). It is included because it was requested. Admin consent is recommended so employees are not prompted and so tenant consent policies do not block sign-in.
- The booking ID is stored as a `singleValueExtendedProperty` (`String {<app GUID>} Name BtcBookingId`) so the app can find its own events via `$filter`.
- Subscriptions are on `/me/events`, with `clientState` as a random 32-byte secret per subscription (only its hash is stored). The validation handshake echoes `validationToken` as `text/plain`. **To verify in Phase 2:** the current maximum subscription lifetime for Outlook event resources, believed to be 10,080 minutes (about 7 days) for basic notifications. The renewal cron runs every 6 hours and renews anything expiring within 48 hours. `lifecycleNotificationUrl` handles `reauthorizationRequired` and `subscriptionRemoved`.
- Delta reconciliation runs every 15 minutes per user with `calendarView/delta` over a rolling window (today minus 1 day to the booking window maximum plus 7 days).
- Outlook-side change detection: if the app's event is deleted or moved, the booking is set to `cancelled` with invitee notice, or to `flagged` with a host and admin alert, per the team's (or individual's) `outlook_conflict_policy`. This applies only before the meeting starts: deleting or moving the event of a meeting that has started no longer cancels or flags the booking (section 6.7).
- Collective events: a single Outlook event is created on the primary host's calendar with the other required hosts and the invitee as attendees. Each host gets it through the normal invite. This avoids several unrelated copies. See question 12.

### 5.2 Salesforce (via n8n only)

- **Lead create:** the app sends `POST {N8N_BASE_URL}/webhook/btc-scheduler/lead` with headers `X-BTC-Timestamp`, `X-BTC-Signature: sha256=HMAC(secret, timestamp + "." + rawBody)` and `Idempotency-Key: <bookingId>`. n8n verifies the signature and a 5-minute window, checks idempotency (in Redis, which the token broker already uses, with a Salesforce `External_Booking_Id__c` lookup as a second check if that field is added), gets a token from the existing broker sub-workflow, and calls `POST /sobjects/Lead` with `Sforce-Auto-Assign: TRUE` only for `assignment_rules` mode and `FALSE` otherwise. A `DUPLICATES_DETECTED` error or a `DuplicateCheckHandler` rejection returns `{status: "duplicate", leadId: <matched Id if available>, error}`. The response is always `{status, leadId, error}`.
- **Lead modes (BTCSCHED-71):** `event_type_sf_settings.lead_mode` selects `match_or_create` (default for new settings), `update_only` or `create` (the insert above). The first two match the invitee's Lead by email, skip converted Leads, and update the Lead through the shared "Calendly — SF Meeting Booked (shared)" writer, like the Calendly lead flow; reschedules send an update-only job for the new booking. Responses add `updated` and `skipped`. Details: `docs/n8n-workflows.md`.
- **Partner extras (per page, opt-in):** a Skipped Converted `Lead_Log_Detail__c` row when n8n skips a converted Lead; a Meeting Booked email to the partner when the booking created a Lead; and a partner duplicate check in n8n (before any write) whose result picks one of four duplicate notices. The emails are `partner_email` outbox jobs enqueued in the transaction that records the lead outcome. Details: `docs/partner-extras.md`.
- **Queue snapshot poller:** an n8n schedule trigger (every 2 minutes) reads the linked queue IDs from the app (`GET /api/sync/linked-queues`, HMAC-signed), runs `SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN (...)` followed by `SELECT Id, Email, IsActive FROM User WHERE Id IN (SELECT UserOrGroupId FROM GroupMember WHERE GroupId IN (...))` (GroupMember has no User relationship) (nested public groups are expanded), and posts the snapshot.
- **Account-manager lookup (home page, added 2026-11-16):** the public home page sends `POST {N8N_BASE_URL}/webhook/btc-scheduler/lookup` with `{ email }` and `Authorization: Bearer <N8N_LOOKUP_TOKEN>`. The n8n workflow **BTC Scheduler - Account Manager Lookup** queries Opportunities (by `csbs__Owner__r` / `csbs__Owner_2__r` email) and unconverted Leads and returns only booleans, dates, owner emails and the renewal book. The routing decision stays in the app. See `docs/home-page.md`.
- **Lead Actions (2026-12-09):** a second n8n workflow, **BTC Scheduler - SF Lead Actions**, with the sub-workflow **BTC Scheduler - SF Lead Contact Count**, serves `POST {N8N_BASE_URL}{N8N_LEAD_ACTION_WEBHOOK_PATH}` (default `/webhook/btc-scheduler/lead-action`) with the same signing as Lead Create. Four actions: `change_owner`, `lead_status` (read only), `create_task` and `clear_task`. It is called only by the Salesforce lane. Details and contract: `docs/n8n-workflows.md`.
- **Lead owner sync on host changes (2026-12-09):** when a manual swap changes the primary host, the Lead owner follows, but only when all of these hold: the page's Salesforce owner mode is `assigned_host`; the page's setting "Change the Salesforce Lead owner when the host changes" is on (admin-only, off by default, Admin > Booking pages > page > Salesforce); the global switch `SF_LEAD_OWNER_SYNC` is on; and the booking is not imported. The `sf_lead_owner_sync` job is level-triggered: whichever job runs syncs the Lead to the booking's current primary host. It waits while a lead job of the booking is open, skips a Lead the partner duplicate check protects, and changes the owner only when the Lead is owned by someone who has been a host of the booking (or of the bookings it was rescheduled from), a queue or the integration user; otherwise it skips with `owner_changed_elsewhere`, which an admin can override for one booking with **Re-sync Salesforce owner**. Hot Leads, converted, merged and deleted Leads, and the Salesforce parking owner are never changed (`skipped` with a reason shown on the booking). The open "Meeting Booked" Task moves with the Lead. Automatic queue reassignments (`booking_reassign`) do not sync the owner.
- **Salesforce users:** the new owner and the charged rep are found by email in n8n (Username first, then Email, active Standard users only; more than one match is an error), unless an admin set an override for that person (`salesforce_user_links`). Lead Create and the shared writer still resolve the host by plain email and do not use overrides, so a rep whose email differs between the systems is not set as Lead owner when a booking is made.
- **Lead Id on API bookings (2026-12-09):** `POST /api/v1/bookings` and MCP `schedule_meeting` accept `salesforceLeadId` (15 or 18 characters, 00Q prefix). It is stored in `sf_lead_id_requested` and used for lookup at once (`GET /api/v1/bookings?salesforceLeadId=`). Lead Create receives it (`leadId`, `contract: 2`) only while `SF_LEAD_ID_MATCH` is on; n8n then updates only that Lead, and refuses to write when the Lead's email or phone does not match the invitee. A Lead that is not found, converted or mismatched ends the job `skipped` with a visible reason, and no Lead is created in its place. While the switch is off, the booking goes to Lead Create exactly as an API booking without the field.
- **Push path:** see question 8. Flow HTTP Callout cannot compute an HMAC natively.
- Deliverables: `docs/n8n-workflows.md`, `/n8n/sf-lead-create.json`, `/n8n/sf-queue-snapshot.json`, `docs/salesforce-changes.md` (Named Credential and External Credential, Flow HTTP Callout steps, and the minimal `QueueManagementController` change). Nothing is deployed to Salesforce by me.

### 5.3 Slack

- Bot scopes: `channels:read`, `groups:read`, `channels:manage`, `groups:write`, `users:read`, `users:read.email`, plus `channels:join` (lets the bot join public channels itself) and `chat:write` (admin notices).
- Errors are mapped per channel: `already_in_channel` is success, `not_in_channel` on the bot means `bot_not_in_channel` health with `/invite @BTC Scheduler` instructions, `cant_kick_self` and protected users are skipped, `restricted_action` is surfaced as "workspace settings block removals" with a runbook link, and `ratelimited` is retried after `Retry-After`.
- New channel configs start in dry-run mode. Dry-run jobs record the action they would take and show it in the admin UI.
- Direction is one-way: Salesforce Queue, then team status, then Slack.
- Host swaps and rep no-shows add messages (2026-12-09): a DM to the removed host (`booking_removed`, gated by `SLACK_HOST_DMS`), "previously <name>" in the existing reassigned notices, admin channel posts for forced swaps, for a team admin assigning a booking to themselves and for rep no-shows in `notify` mode, and a DM to the rep (`rep_no_show`, sent whenever the bot token is set and the mode is `notify`). See `docs/slack-setup.md`.

## 6. Security

- RLS on every table. Policies: users read and write their own rows. Team admins read their teams' members, event types and bookings. Only `admin` can write `event_type_sf_settings`, `team_sf_queues`, `team_slack_channels`, `users.role` and manual membership overrides. `audit_log` and `membership_events` are insert-only.
- Public endpoints: Turnstile, rate limits, Zod validation of every field (server-side), UUIDs and opaque tokens only, uniform error messages (no "user not found" enumeration), and a CSRF check on server actions (Origin header).
- Inbound webhooks: Graph `clientState` comparison in constant time. HMAC with timestamp window (5 minutes) and nonce replay table for the queue push, queue snapshot and any n8n callback.
- Secrets live only in env vars (Vercel encrypted env). Graph tokens and delta links are encrypted in the database. The Slack bot token stays in Vercel env rather than the database in v1. See question 6.
- Content Security Policy, HSTS, and `server-only` imports on every secret-bearing module so they cannot be bundled for the client.

### 6.1 Admin "Sign in as" (2026-12-03)

Admins can sign in as an active agent or manager for at most 60 minutes to support them (spec `docs/superpowers/specs/2026-12-03-admin-sign-in-as-design.md`). A server-side `app.impersonations` row bound to the admin's own session, referenced by a second httpOnly cookie, makes `getSessionUser()` return the person, so RLS and every page apply unchanged. Outlook, sign-in, API keys, connected apps, OAuth consent and admin-only pages and actions are blocked; signed in as a manager, the manager's read-only Audit log and Time off stay available. The person is not notified; every audit entry records the admin in `audit_log.impersonator_user_id`, and Admin > Audit log shows "Admin as User".

### 6.2 Integrations are admin-only (2026-12-03)

Only admins can open Settings > Integrations, create or revoke API keys, connect apps through the OAuth consent screen, and use the REST API and the MCP server. A REST or MCP request made with an API key or OAuth access token whose user is not currently an active admin gets HTTP 403 with error code `admin_only`; the role is read on every request (`authenticateBearer()` in `src/server/api/token-auth.ts`), so demoting an admin stops their tokens at once. The rule is `canUseIntegrations()` in `src/lib/permissions.ts`. Admin > Integrations (`integrations.manage`) is unchanged. Details: `docs/api-and-mcp.md`.

### 6.3 Booking pages are managed by admins (2026-12-03)

Only admins create, edit, turn on or off and delete booking pages, with their variants, questions, hosts, reminders and schedule, for personal and team pages alike (capability `pages.manage_all`). The create form has an Owner picker for any active user or a team, and the `event_type.create` audit entry records `ownerUserId`. On Booking pages (`/event-types`), agents (team admins included) see their own pages and the pages of the teams they see on /teams (an active membership or a team admin row, `teamVisibleTo()` in `src/server/teams/access.ts`), and managers (`pages.read_all`) see every page grouped by team and owner; both get read-only cards with Copy link, View page and no editor links. Quick search uses the same rule (`bookingPagesVisibleTo()` in `src/server/search.ts`). The list reads under the user's RLS: `event_types_select` admits owners, managers and admins, team admins and any team member (pending and paused included, so the active-membership rule is applied in the query), and `app.teams` and `app.users` are readable by every employee. A plain member can read only the bookings they host, so their team pages' upcoming count reads "upcoming with you". Team admins keep membership management but no longer edit their teams' pages. The web actions, the editor pages (`requirePageAdmin()`), and the REST API and MCP page services all refuse other roles, including an admin signed in as an agent. Row-level security on `app.event_types` is unchanged and still admits owners and team admins, so the application check is the control for these writes. Imported pages, Admin > Import go-live and public pages are unchanged. Details: `docs/internal-ui.md`, `docs/api-and-mcp.md`.

**Archiving (2026-12-09).** Admins archive and restore booking pages (from the editor of the English page, which carries its variants) and teams (from the team page); nothing is deleted. Columns `archived_at` and `archived_by` on `app.teams` and `app.event_types` (migration `20261209150000_archive.sql`). Archiving a page turns it and its variants off, and `event_types_archived_check` keeps an archived page off until it is restored; restoring leaves it off. An archived team's public pages and listing are not found (`findOwner()`), and by-id booking paths (REST and MCP booking and slots, home routing) refuse its pages through `bookable()`; its pages and roster are not changed. Existing bookings keep their reminders and cancel and reschedule links, as for a page that is turned off. Booking pages and Teams hide archived rows and offer "Show archived (N)" (`?archived=1`). Audited as `event_type.archive`, `event_type.restore`, `team.archive` and `team.restore`; only global admins may change a team's archive columns (`app.guard_team_admin_columns()`). The REST event type summary carries `archivedAt`, and turning an archived page on is refused (400).

### 6.4 Agents see only their own teams (2026-12-03)

On `/teams`, an agent sees only the teams where they have an active `team_members` row or a `team_admins` row; `/teams/[id]` and its branding page return not found for any other team, so its existence is not revealed. Managers and admins (`pages.read_all`) see every team. RLS still lets every employee read `app.teams`, which public booking pages need, so the rule is applied in the server queries and page guards (`src/server/teams/access.ts`). The dashboard lists all of a user's memberships with their status and links only the teams whose page opens.

### 6.5 Roles (as of 2026-12-03)

| Role | Bookings | Booking pages | Teams | Integrations, REST API, MCP |
|---|---|---|---|---|
| Agent (`user`) | Their own | Their own and those of teams they are an active member or team admin of, read-only | Only teams they are an active member or team admin of | No |
| Manager (`manager`) | All, read-only | All, read-only (the Booking pages list groups them by team and owner) | All, read-only | No |
| Admin (`admin`) | All | All; the only role that creates and changes them | All; creates teams and assigns team admins | Yes |

Everyone manages their own availability and time off. Team admins manage their team's members and branding. While an admin is signed in as someone (6.1), that person's role applies.

### 6.6 Internal navigation and Booking pages (2026-12-04)

The internal app has a left sidebar (a drawer below 1024 px) instead of the top navigation, a top bar with the breadcrumb, quick search (Ctrl+K, Cmd+K on macOS) and Copy my link, and an account menu with View my booking page, API keys and apps (admins) and Sign out. The sidebar items per role come from `src/lib/nav.ts`; it only hides what a role cannot open, and every page still checks access on the server. Admin > Users has role filter chips, one visible action per row and a More actions menu. The Event types page is named Booking pages everywhere in the internal UI (URLs and code identifiers keep `event-types` and `event_type`). The list and quick search share one visibility rule (`bookingPagesVisibleTo()`); a booking page result opens the editor for admins and the page's card on the list (`/event-types#page-<id>`) for everyone else. No migration or environment variable. Design: `docs/superpowers/specs/2026-12-03-ui-refresh-navigation-design.md`; details: `docs/internal-ui.md`.

### 6.7 Cancellation after the start (2026-12-09)

Once a meeting has started, only admins can cancel its booking, with a reason of at least 3 characters. The rule is enforced in the server action (`cancelBookingAsHost`, result `started` or `reason_required`), on REST and MCP (409 `reason_required`) and by a database trigger (`app.guard_cancel_after_start()`, for the `app_user` role), so a host, page owner or team admin cannot remove a booking from the rep no-show check. The audit entry `booking.cancel` carries `afterStart: true`. The invitee's cancel and reschedule already required a future start. Outlook deletions and moves of a started meeting no longer cancel or flag the booking (5.1). Older code (1958095, 9dbd167) running on the new schema gets an error for a host cancel after the start, which fails closed.

### 6.8 Privacy of no-show data (2026-12-09)

Rep no-show rows in `record` mode are invisible to the charged rep, page owners and team admins in every query (the bookings list, the booking page, the API and the team Distribution card), because the select policy of `app.booking_no_shows` is mode-aware. Reasons, notes and conflict times are admin-only audit entries (`booking_swap.detail`, `rep_no_show.*`); the booking history shows only collapsed codes. No-show webhooks carry a slim body without invitee contact details, answers, notes, reasons or Salesforce Ids, and the two rep events can only go to endpoints that are not limited to one team.

## 7. Phases

Each phase ends with: migrations applied to a Supabase branch, the app running, tests passing, a written report of what works and what does not, and a Jira update plus Confluence notes (or paste-ready text if those are unreachable).

| Phase | Scope | Exit criteria |
|---|---|---|
| 1. Foundation and auth | Scaffold, theme config with placeholders, env handling, migrations for identity tables and RLS helpers, Entra sign-in, session handling, encrypted tokens, refresh and revoked-consent handling, the Reconnect banner, roles and admin seeding, audit log. Entra registration guide. | A BTC user can sign in and out locally, a `users` row is created, tokens are encrypted in the database, a forced refresh failure shows the banner, and RLS tests pass. |
| 2. Outlook sync | Busy-block cache, getSchedule and calendarView reads, subscriptions, webhook, renewal cron, delta reconciliation, event create, update and delete with the extended property, Outlook-side change detection, job worker. | Mocked Graph integration tests pass. A live test against one real mailbox creates, moves and deletes an event and the cache follows. |
| 3. Booking pages | Slot engine, individual and team event types, round-robin strategies, collective mode, booking transaction, invitee flow, ICS, tokenized reschedule and cancel, Resend emails and reminders, host dashboard, distribution report. | The slot and strategy unit suites pass, the concurrent-booking race test passes, and an end-to-end booking works locally. |
| 4. Language variants | next-intl, translated public UI and emails, variant linkage, the resolver, side-by-side admin view, `/es` routes and switcher. | Inheritance and override tests pass. A Spanish booking routes to the Spanish pool. |
| 5. Queue sync | Push and snapshot endpoints, diffing, safety rail, pending onboarding, removal policies, sync health UI, the n8n poller JSON, Salesforce change instructions. | Diffing and safety rail tests pass, pause and unpause preserves round-robin state, and the poller runs against the production org read-only. |
| 6. Slack sync | Manifest, install guide, channel configs, dry run, invite and kick jobs, error surfacing, admin notices. | Slack job retry and error tests pass. A dry run against a real test channel shows the right diff. |
| 7. Salesforce Leads | SF settings UI, mapping, outbox jobs, HMAC client, retry, status UI, the n8n lead workflow JSON. | Outbox retry and idempotency tests pass. A test Lead is created in a sandbox (or in production with your approval). |
| 8. Branding and UI polish | Real brand assets, accessibility pass (axe), mobile pass, final docs, Jira and Confluence bodies. | WCAG AA contrast checks pass. Docs are complete. |

Branding is set up as a single theme file in Phase 1 so assets can be swapped in at any point. Phase 8 is only the polish pass.

## 8. Testing strategy

- **Unit (Vitest):** slot generation (zones, DST spring-forward and fall-back, buffers, minimum notice, overlapping and all-day busy blocks, booking window edges), each round-robin strategy and a 10,000-booking fairness simulation, collective intersection, variant resolution, HMAC signing and verification, AES-GCM round trip and tamper detection.
- **Integration (local Supabase Postgres, MSW mocks):** 50 concurrent bookings on one slot and one team (exactly the right number succeed, no host double-booked), queue snapshot diffing and the safety rail, pause and unpause round-robin state, Slack retries and error mapping, Salesforce outbox retry and idempotency, Graph notification handling, and RLS policy tests run as different roles.
- **End-to-end (Playwright, Chromium):** book, reschedule and cancel on an individual page and a round-robin page. Both e2e suites fail on browser console errors (`tests/e2e/fixtures.ts`).
- **CI (2026-12-02):** `.github/workflows/ci.yml` runs typecheck, lint, unit and integration tests against a `postgres:16` service, then the public e2e suite, on every push and pull request. See the README.
- **Seed script:** demo users, a queue-linked team and a manual team, an English event with a Spanish variant routed to a different pool, and sample bookings.

## 9. Out of scope for v1 (future work)

Payments. Google Calendar. General routing forms and pre-booking qualification. Routing by Salesforce owner is now in scope through the public home page (2026-11-16): a visitor's email is looked up in Salesforce and the visitor is sent to their account manager, their renewal book's page or the new-business page (`docs/home-page.md`). Languages beyond English and Spanish (i18n is built so that adding one is configuration).

## 10. Risks

| Risk | Mitigation |
|---|---|
| Delegated Graph tokens break when a user's password changes or consent is revoked, so the app cannot write to that calendar. | Broken connections are detected on refresh, the user is skipped by round-robin, and a banner plus an admin alert are shown. Future option: application permission `Calendars.ReadWrite` limited to a mail-enabled security group via RBAC for Applications in Exchange Online, which removes per-user token fragility. |
| Vercel Hobby only allows daily crons. | Requires Vercel Pro (see question 2). |
| Slack workspace settings may block removals by bots. | `restricted_action` is surfaced per channel. The runbook covers the workspace setting change. |
| A bad SOQL result or API failure looks like a mass removal. | Safety rail (default 50 percent). |
| Spanish copy quality. | Strings are delivered in catalogs for a native-speaker review before launch. |

## 11. Open questions (blocking)

Sections above refer to these by number.

1. **Brand assets.** Logo files (SVG preferred; light and dark versions, plus a square mark for the favicon), primary, secondary and accent hex codes, and fonts (name and license, or Google Fonts equivalents).
2. **Domain and hosting.** Production hostname (for example `book.bigthinkcapital.com`), where DNS is managed, which Vercel team to use, and whether that team is on Pro. Pro is needed for per-minute crons.
3. **Supabase.** Which organization, and whether to create a new project (recommended, region `us-east-1`) or use an existing one. Creating a project may add cost, so I will not create it without your approval.
4. **Admins.** Global admin emails, and initial team admins per team.
5. **Teams and queues.** The production org has more than 500 Queues (mostly `Affiliate - ...`). Which ones map to which teams? Likely candidates: `SDR Round Robin`, `SDR Closer`, `Book 1`, `Book 2`, `Book 3`, `House Book`. Which team (or queue) is the Spanish-speaking pool?
6. **Slack.** Which workspace, whether it is Enterprise Grid, who can approve the app install, the admin notice channel, and whether keeping the bot token in Vercel env (encrypted by Vercel) is acceptable instead of storing it encrypted in the database.
7. **"Lead source" on Leads.** In BTC's org, "lead source" normally means the ISO (`csbs__ISO__c`, a lookup to Account), not the standard `LeadSource` picklist. Should booking-page Leads set `csbs__ISO__c` (which ISO Account?), `LeadSource`, or both? Static values will support either.
8. **Queue push authentication.** A Flow HTTP Callout cannot compute an HMAC signature without Apex. Options: (a) a static bearer secret held in an External Credential custom header, plus a timestamp in the body, with the 2-minute poller as the source of truth (recommended); (b) an invocable Apex signer; (c) the Flow calls an n8n webhook, which signs and forwards to the app. `QueueManagementController` can sign with `Crypto.generateMac` either way.
9. **Resend.** Is a sending domain already verified, and what From address should be used (for example `scheduling@bigthinkcapital.com`)?
10. **Entra.** Tenant ID, and who holds Global Administrator or Privileged Role Administrator rights to grant admin consent.
11. **n8n.** Confirm the target instance at `api.bigthinkcapital.com`, and the name or ID of the Salesforce token broker sub-workflow. A search on the MCP Host n8n connection for "token broker" found nothing, so it may be on a different instance or have another name.
12. **Collective events.** Is one Outlook event on the primary host's calendar, with the other hosts as attendees, acceptable? The alternative is a separate event on each host's calendar, which is noisier and harder to keep in sync.

## 12. Assumed defaults (non-blocking)

Reminders at 24 hours and 1 hour, to merchants by email and by text message (texts only with the merchant's consent; on by default since 2026-12-03, `docs/reminders.md`). Slot interval equals the duration, with a 15-minute minimum. Booking window 30 days. Minimum notice 4 hours. Outlook conflict policy `flag`. Removal policy `keep_bookings`. Queue poll every 2 minutes. Mass-removal threshold 50 percent. Job max attempts 8, with backoff from 30 seconds up to 1 hour.

## 13. Decisions (2026-10-02)

| # | Topic | Decision |
|---|---|---|
| 1 | Brand | Logos supplied (light PNG and a WebP). Colors sampled from the logo: BTC Blue `#0D66A5`, Sky `#22A4DC`, Navy `#0B3D66`. Fonts: Montserrat (headings), Inter (body). The supplied dark logo uses the same blue wordmark, so a white or reversed wordmark is still needed for dark backgrounds. |
| 2 | Hosting | Vercel. DNS and the custom domain come later; use the `*.vercel.app` URL until then. |
| 3 | Supabase | Project `btc-bookings` (ref `fnxezwdygbgrsrfqnoep`) in **BTC Org**, region us-west-2. Created in the dashboard on 2026-10-02 (the connector's create call timed out); all migrations applied and verified against the tested schema. |
| 4 | Admins | Global admins: Mike Perticone and Brian Weiss. Seeded in `app.admin_seeds` and `ADMIN_EMAILS`. |
| 5 | Queues | No fixed mapping. Admins enter Salesforce Queue IDs per team on the admin page. |
| 6 | Slack | Build the full feature now; workspace setup and install later. |
| 7 | Lead source | "Lead source" means the ISO (`csbs__ISO__c`, lookup to Account). The admin setting is an ISO Account ID. `LeadSource` remains available as a plain static value. |
| 8 | Queue push | BTC manages queue membership with a Screen Flow today. The 2-minute poller is the primary path. The push endpoint accepts HMAC (Apex/n8n) or a bearer secret plus timestamp (Flow HTTP Callout) and is documented as optional. |
| 9 | Resend | Later. Without `RESEND_API_KEY`, emails are logged instead of sent. |
| 10 | Entra | Later. Mike is the admin. Tenant ID `91e22286-3995-43b2-9197-481a21962994`. |
| 11 | n8n | api.bigthinkcapital.com. Token broker sub-workflow: **SF Token Broker** (`7wen5ULQg7DBlCvC`). Related live workflow: **Calendly — SF Meeting Booked (shared)** (`yVjvBOx5E3Zc36rX`), whose Lead field conventions the lead workflow mirrors. |
| 12 | Collective events | One Outlook event on the primary host's calendar with the other hosts as attendees. |
| — | UI | Use React Bits components (via MCP Host) for visual polish where they help. |
