# BTC Scheduler runbook

Operational procedures for the issues most likely to need a human. Each section lists symptoms, how to confirm, and how to fix. SQL runs against the production database (Supabase SQL editor, as `postgres`). Tables are in the `app` schema.

Useful views:

```sql
-- Jobs that need attention
select kind, status, count(*) from app.jobs where status in ('failed', 'dead') group by 1, 2 order by 1;

-- Recent attempts for one job
select attempt_no, response_code, error, created_at from app.job_attempts where job_id = '<job id>' order by attempt_no;

-- Unresolved application errors (also at Admin > Errors; see docs/error-log.md)
select source, route, error_name, message, occurrences, last_seen_at from app.error_log where resolved_at is null order by last_seen_at desc limit 50;
```

Contents: [Launch cutover](#launch-cutover), [Applying migrations](#applying-migrations-that-lock-busy-tables), [Launch APIs release](#launch-apis-release-host-swap-salesforce-owner-sync-no-shows) (switches, migrations, order, rollback, verification script, host swap, owner sync, no-shows), [Monitoring](#monitoring), [Offboarding](#offboarding), [Sign in as](#sign-in-as-support), [Blocking time (agents)](#blocking-time-agents), [Booking pages for reps](#booking-pages-for-reps), [Promoting a user to admin](#promoting-a-user-to-admin), [Rollback](#rollback), [Restore](#restore), then incident procedures, including [All-day Outlook events on the wrong day](#all-day-outlook-events-on-the-wrong-day).

---

## Launch cutover

Bookings move from Calendly to BTC Scheduler one rep at a time, then one team at a time. Calendly and its n8n flows keep running throughout, so any step can be stopped or reversed (see [Rollback](#rollback)).

Do not use **Take everything live** on Admin > Import during the launch. It now skips pages that no connected host could take, but the process is a staged go-live per rep, then per team, with checks between steps.

### Before launch (T-5 to T-3)

| # | Step | Done when |
|---|---|---|
| 1 | Record the current production deployment (id and commit) and the previous good one (Vercel > Deployments). These are the rollback targets. | Both written in the launch ticket |
| 2 | Supabase > Database > Backups: confirm daily backups exist and decide on point-in-time recovery (PITR). Without PITR, up to 24 hours of data can be lost. | Latest backup time noted |
| 3 | IT confirms that "Assignment required" on the BTC Scheduler enterprise app is off or covers every rep, that its application id equals `ENTRA_CLIENT_ID`, and that `scheduling@bigthinkcapital.com` receives mail. | Written confirmation |
| 4 | Two or three non-admin reps sign in at `/login`, which also connects Outlook. | Their connections are healthy on the Admin overview |
| 5 | Pair the n8n secrets (`N8N_SIGNING_SECRET` = `BTC_SCHEDULER_N8N_SIGNING_SECRET`, `SF_SYNC_SIGNING_SECRET` = `BTC_SCHEDULER_SIGNING_SECRET`), set them and `BTC_SCHEDULER_BASE_URL` in the n8n environment, and recreate the n8n containers at a quiet time (`docker compose up -d`; a restart does not reload the environment). | Admin > Settings shows `N8N_SIGNING_SECRET` set, and the Salesforce admin pages no longer show "Bookings cannot be sent to Salesforce yet" |
| 6 | Test BTC Scheduler - SF Lead Create with its test URL (`docs/n8n-workflows.md`, "Import and test"), delete the test records, then activate it. Keep every Calendly n8n flow active. | The test returns `created` |
| 7 | Give every page that will go live its Salesforce settings: **Admin > Lead routing > Apply settings in bulk**, then question mappings per page (`docs/n8n-workflows.md`, "Bulk settings"). A page without settings never sends its bookings to Salesforce. | No page planned for go-live is counted "without Salesforce settings" |
| 8 | Apply the launch migrations (next section), then deploy a commit with a green CI run. | Production runs the new commit; **Project > Settings > Cron Jobs** in Vercel lists every cron in `vercel.json` (ten, with `/api/cron/headshot-sync`), including `/api/cron/graph-delta-jobs`, `/api/cron/salesforce-jobs` and `/api/cron/alerts` |
| 9 | In Admin > Settings, set `SLACK_ADMIN_NOTIFY_CHANNEL` (admin alerts) and `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS` (booking notifications), and invite the bot to those channels (`docs/slack-setup.md`). Resolve stale entries in Admin > Errors. | A test alert or booking post arrives |
| 10 | Give hostless team pages hosts or leave them off; configure home page routing if the root URL will be shared (`docs/home-page.md`); enter company holidays as time off (Admin > Time off); merchant SMS reminders are on by default on every page once the provider is ready (`docs/reminders.md`). | Each item closed |

### Day before (T-1)

| # | Step | Done when |
|---|---|---|
| 11 | Run the production smoke tests on the final deployment (booking, Spanish page, reschedule, cancel, reminder, Turnstile), from a phone off the office network. | All pass, Admin > Errors has no new entries, test data is cleaned up |
| 12 | Fresh Calendly import with invitees (`docs/calendly-import.md`): pull, snapshot, dry run, review the warnings, apply. | The imported upcoming count is close to Calendly's active count |
| 13 | Send the rep announcement: sign in at `https://book.bigthinkcapital.com/login` (this also connects Outlook); the Agent quick start; the support channel and hours; do not cancel Calendly meetings; do not change your links until your page is live; merchants who tick the consent box get text reminders; block time away in Outlook (see [Blocking time](#blocking-time-agents)); only admins create or change booking pages, so ask in the support channel for a new page or a change. | Message sent |
| 14 | Note the latest backup time and the rollback target. | Recorded |

### Launch day (T0)

| # | Step | Done when |
|---|---|---|
| 15 | Reps sign in, in waves by team, and check their weekly hours and time off. If Microsoft sign-in hits rate limits on the office network, use a phone off Wi-Fi. | Admin > Import shows the rep as connected |
| 16 | Every hour, run the [monitoring](#monitoring) checks. | No unexplained errors; held sign-ins resolved |
| 17 | **Go live per rep:** **Go live** on the rep's row in Admin > Import once the rep is connected. A row whose pages have no connected host asks first; answer **Not yet**. | The rep's URL returns 200 and shows times |
| 18 | After the rep is live, update that rep's Salesforce `User.Calendly__CalendlyLink__c` (the Lead formula follows). The rep updates their Outlook signature and Salesforce templates ([link rules](#calendly-link-rules)). | The Lead formula shows the new link |
| 19 | **Go live per team** only once the team's Salesforce settings and booking notifications are in place and most hosts are connected (a collective page needs every required host). Send partners the new link from the link map (`docs/calendly-import.md`) and keep their Calendly page on until they confirm. | The team URL shows times; the partner confirmed |
| 20 | Book once on the first live team page to check round-robin assignment. | The booking goes to an eligible host |
| 21 | Run the [end-of-day check](#end-of-day-check). | All clean, or a ticket raised |

### After launch (T+1 to T+30)

- Re-import from Calendly daily while Calendly links are live (`docs/calendly-import.md`, section 5).
- Turn off each Calendly event type once its links are swapped and no new Calendly bookings arrive for it.
- Change the n8n onboarding workflows to stop inviting new hires to Calendly and to write their BTC Scheduler link after their first sign-in.
- Do not retire Calendly until its last meeting, and the last imported booking, has passed: imported bookings get no reminders from BTC Scheduler, so Calendly keeps sending them. Then deactivate the n8n Calendly intake, notification and lead flows, revoke the Calendly tokens, move `Lead.Calendly_Link__c` and the HELOC templates to a field outside the Calendly package, remove the package and cancel Calendly.
- Keep `btcbookings.vercel.app` attached to the project and the old Entra redirect URI registered until the rollback window closes (see [Changing the main address](#changing-the-main-address)).

### Calendly link rules

- Personal profile: `https://book.bigthinkcapital.com/{slug}`, the Calendly slug without `-bigthinkcapital`. Personal page: `/{slug}/{event-slug}`. Team page: `/t/{team-slug}/{event-slug}`. Spanish variant: add `/es`. An event slug can carry a `-N` suffix after a collision, so take links from the link map (`docs/calendly-import.md`) rather than editing Calendly links by hand.
- Paths are case-insensitive: a page path with capitals redirects (308) to its lowercase form.
- A Calendly-style path, `/{name}-bigthinkcapital[/...]` or `/{name}bigthinkcapital[/...]`, redirects (308) to `/{name}[/...]` with the query string, unless a user has the suffixed slug. A Calendly link with only its domain changed therefore usually works, but event slugs can differ after a collision: check the target, and use the clean link in new templates.
- Swap a link only after its page is live. A paused page returns 404, and so does a rep or team with nothing listed.
- Before swapping, check that the target returns 200 and shows times.

---

## Applying migrations that lock busy tables

Migrations run before the code deploys, while bookings are live. Plain `create index` holds a lock on `app.jobs` that blocks every booking transaction (each one inserts jobs) and the job worker for the whole build, and `alter table ... add column` on `app.calendar_connections` waits for, and then blocks, every reader of that table, including slot computation for public pages. For the launch migrations:

1. Record `20261023080100_audit_history_reschedule_lookup.sql` as applied. Its effect is in production (`20261202100100` completes it), but it was never recorded, so `pnpm db:migrate` in step 5 would apply it again:

   ```sql
   insert into public.app_migrations (name) values ('20261023080100_audit_history_reschedule_lookup.sql') on conflict (name) do nothing;
   ```

   If the Supabase CLI migration history is also used, run `supabase migration repair --status applied 20261023080100` as well.
2. Before applying `20261202100000_jobs_worker_indexes.sql` and `20261202110000_ops_alerts.sql`, build their `app.jobs` indexes by hand without blocking writes. Run each statement on its own (not in a transaction). The migrations use `create index if not exists`, so they then skip them.

   ```sql
   create index concurrently if not exists jobs_running_lock_idx on app.jobs (locked_until) where status = 'running';
   create index concurrently if not exists jobs_delta_open_idx on app.jobs ((payload ->> 'userId'))
     where kind = 'graph_delta_sync' and status in ('pending', 'running', 'failed');
   create index concurrently if not exists jobs_dead_updated_idx on app.jobs (updated_at) where status = 'dead';
   ```

   If a concurrent build fails, it leaves an invalid index: drop it (`drop index concurrently app.<name>;`) and run the statement again.
3. Apply `20261202100000_jobs_worker_indexes.sql` and `20261202100100_audit_history_reschedule_lookup_reapply.sql` in the SQL editor, each followed by `insert into public.app_migrations (name) values ('<file name>');`. (`pnpm db:migrate` would go straight on to `20261202110000` without a lock timeout.)
4. Apply `20261202110000_ops_alerts.sql` at low traffic in the SQL editor, wrapped so that it gives up instead of queueing behind a long lock:

   ```sql
   begin;
   set local lock_timeout = '3s';
   -- contents of 20261202110000_ops_alerts.sql
   insert into public.app_migrations (name) values ('20261202110000_ops_alerts.sql');
   commit;
   ```

   If it fails with a lock timeout, nothing was applied: wait a minute and run it again.
5. Apply the remaining migrations with `pnpm db:migrate`, which skips the recorded files.

**Release of 2026-12-03 (launch permissions, all-day Outlook events, merchant SMS default).** This release has two migrations, applied in this order, and unlike the launch migrations the second one goes in after the code:

1. `20261203170000_busy_blocks_all_day_local_midnight.sql` (FB-04): apply it before or with the code deploy. It updates only the all-day rows of `app.busy_blocks`, which takes row locks only and does not block slot reads, and running it again changes nothing. See [All-day Outlook events on the wrong day](#all-day-outlook-events-on-the-wrong-day).
2. `20261203180000_merchant_sms_default.sql`: apply it after the code deploys. Changing the column default takes a brief `ACCESS EXCLUSIVE` lock on `app.event_types`, which blocks every read of booking pages (public pages and slot computation) while it waits and runs, so apply it at low traffic or wrapped so that it gives up instead of queueing behind a long lock:

   ```sql
   begin;
   set local lock_timeout = '3s';
   -- contents of 20261203180000_merchant_sms_default.sql
   insert into public.app_migrations (name) values ('20261203180000_merchant_sms_default.sql');
   commit;
   ```

   If it fails with a lock timeout, nothing was applied: wait a minute and run it again. If it ran before the code deployed, pages created in between by the old editor were saved without text reminders (`{email}`): run its `update` once more after the deploy (it is idempotent) and check that `select count(*) from app.event_types where not ('sms' = any(merchant_reminder_channels));` returns 0. See `docs/reminders.md`.

`pnpm db:migrate` applies every unrecorded file in order, so run before the deploy it would apply both. Apply the first one in the SQL editor before the deploy, followed by `insert into public.app_migrations (name) values ('20261203170000_busy_blocks_all_day_local_midnight.sql');`, or run `pnpm db:migrate` at low traffic after the code deploys, which applies both (the second without a lock timeout).

The launch migrations (`20261202100000` to `20261202170000`) are additive, and every one must be applied before the code that uses it deploys. Without `20261202130000_user_offboarding.sql`, deactivating a user fails, and a token refresh that finds the Entra account gone rolls back, so the Outlook connection is not marked broken. Without `20261202150000_slack_booking_notices.sql`, the Slack booking settings cannot be saved in Admin > Settings.

---

## Launch APIs release (host swap, Salesforce owner sync, no-shows)

This release adds host swaps, the Salesforce Lead owner sync, the Salesforce Lead Id on API bookings, the time off API, merchant and rep no-shows, and the rule that only admins can cancel a meeting after it has started. It ships in one release with the UI refresh (9dbd167), deployed in two pushes on the same evening. Every feature that writes to Salesforce or judges a rep sits behind a switch that is off at deploy. Design: `docs/superpowers/specs/2026-12-08-launch-apis-design.md`. The go-live steps are in `docs/go-live-checklist.md`.

### Switches

Set in **Admin > Settings**, group "Salesforce owner sync and no-shows" (global admins). A change takes effect on all instances within about 30 seconds, without a deploy. A value saved there wins over a Vercel value of the same name; the Vercel value is the fallback. While an instance cannot read Admin > Settings yet (a cold instance), job handlers retry the job instead of acting on a guess.

| Setting | Values | Value at deploy | What it controls |
|---|---|---|---|
| `REP_NO_SHOW_MODE` | `off`, `record`, `notify` | `off` (unset) | `off`: nothing is checked. `record`: bookings are checked and the results are stored, visible to admins and managers only; nothing is sent to the rep, the admin channel, Salesforce or webhooks. `notify`: rep no-shows are also messaged, posted to the admin channel, written to Salesforce (unless `REP_NO_SHOW_SF_TASK` is off) and sent to unscoped webhook endpoints |
| `REP_NO_SHOW_SINCE` | ISO instant, for example `2026-12-10T03:00:00Z` | empty | Required while the mode is not `off` (the panel refuses the combination, and the effective mode is `off` without it). Meetings that ended before this instant are never checked. When saved it may be at most 24 hours in the past, so turning the checks on never judges older meetings |
| `REP_NO_SHOW_SF_TASK` | `on`, `off` | `on` (unset) | In `notify` mode, whether the completed "BTC Scheduler: Rep No-Show" Task is written to the Lead. Turn it off if partner users can see the Leads (open question Q10) |
| `SF_LEAD_OWNER_SYNC` | `on`, `off` | `off` (unset) | Global kill switch of the Lead owner change after a host swap. Each page also needs its own setting "Change the Salesforce Lead owner when the host changes" (off by default) |
| `SF_LEAD_ID_MATCH` | `on`, `off` | `off` (unset) | Whether an API booking with a Lead Id sends that Id to Lead Create |

New environment variable: `N8N_LEAD_ACTION_WEBHOOK_PATH` (default `/webhook/btc-scheduler/lead-action`), the path of the Lead Actions workflow. It stays in Vercel with the other n8n URLs and is also checked by the Salesforce readiness notice.

What each switch stops, and what it does not:

- **`REP_NO_SHOW_MODE=off`.** The sweep selects nothing. Checks already queued end `not_evaluated: mode_off`. Rep no-show DMs and Salesforce Tasks already queued are skipped when they run (`mode_not_notify`, `no_task`). **The admin channel post of a rep no-show is a generic `slack_admin_alert` job whose text is built when the no-show is recorded, so a post that is already queued is not stopped by switching the mode.** Webhook deliveries already queued are still delivered. `record` stops new `notify` effects in the same way.
- **`REP_NO_SHOW_SF_TASK=off`.** Stops Task creation, including jobs already queued (`skipped: no_task`). Clearing a rep no-show still renames a Task that exists.
- **`SF_LEAD_OWNER_SYNC=off`.** No owner sync job is created for a swap (the REST answer says `salesforceOwner: not_applicable, disabled`), and a job already queued ends `skipped: disabled`. **The switch is partial:** Lead Create's shared writer still sets the Lead owner to the booking's current primary host on any later lead job (a reschedule, or a first lead job that is still retrying), exactly as it did before this release. Turning the switch on later does not reconcile swaps made while it was off; see "Swaps made while owner sync was off" below.
- **`SF_LEAD_ID_MATCH=off`.** The requested Lead Id is stored and used for lookup, but `leadId` never leaves the app: the booking is sent to Lead Create exactly like an API booking without the field. **It must be off before Lead Create is restored from a backup** (the older workflow ignores `leadId` and would match by email).
- **Deactivating the Lead Actions workflow** is the last resort. The Salesforce jobs of that workflow pause behind the circuit breaker and resume when it is active again; jobs that died are retried in bulk.

### Applying the migrations of this release

Eight files, applied by hand in the SQL editor before the feature code deploys, each followed by its `public.app_migrations` row. They are additive, so the earlier code (1958095 and 9dbd167) still runs on the new schema, with one intended exception: the cancel guard (below). `20261203180000_merchant_sms_default.sql` still goes in **after** the deploy. **Do not run `pnpm db:migrate` before the deploy:** it applies every unrecorded file in order and would apply `20261203180000` first, without a lock timeout.

| File | Contents | Lock handling |
|---|---|---|
| `20261209120000_sf_lead_link.sql` | `app.bookings.sf_lead_id_requested` and `sf_lead_matched_by`, their checks and grants; the two lookup indexes; `event_type_sf_settings.sync_owner_on_host_change`; `app.salesforce_user_links` | Columns and checks inside `lock_timeout`; indexes built by hand first (below) |
| `20261209120100_host_swap.sql` | `booking_hosts.assigned_at` and `assignment`; `app.swap_host_role`, `app.can_swap_booking_host`; role-aware `app.outlook_delete_superseded`; `audit_log_select` keeps `booking_swap` entries admin-only | `lock_timeout` |
| `20261209120200_cancel_after_start.sql` | `app.guard_cancel_after_start()` and its trigger | `lock_timeout` |
| `20261209120300_no_shows.sql` | `app.rep_no_show_checks`, `app.booking_no_shows`, RLS, the SECURITY DEFINER functions, the webhook trigger, `bookings_end_check_idx` | Index built by hand first; foreign keys to `app.bookings` inside `lock_timeout` |
| `20261209120400_webhook_no_show_events.sql` | The two webhook event checks, `webhook_endpoints_rep_events_unscoped`, the 4-argument `app.enqueue_booking_webhook` | `lock_timeout` |
| `20261209120500_sf_jobs.sql` | `app.sf_jobs`, `app.retry_sf_job`, `app.retry_sf_jobs`, `app.circuit_breakers` | None |
| `20261209120600_api_idempotency_keys.sql` | `app.api_idempotency_keys` | None |
| `20261209120700_launch_settings_keys.sql` | Lets `app.integration_settings` accept the five switch keys. **Apply it before the deploy:** without it, saving a switch in Admin > Settings fails | None |

Procedure:

1. Files that start with `set local lock_timeout = '3s';` must run **inside a transaction**: Supabase `apply_migration` does this, with `psql` use `-1`, and in the SQL editor wrap them as below. Outside a transaction Postgres warns and the timeout has no effect.

   ```sql
   begin;
   -- contents of the migration file (it starts with set local lock_timeout = '3s';)
   insert into public.app_migrations (name) values ('<file name>');
   commit;
   ```

   If a file fails with a lock timeout, nothing was applied: wait a minute and run it again.
2. Build the three `app.bookings` indexes by hand without blocking writes. `bookings_sf_lead_id_requested_idx` needs the new column, so add the two columns first, then build the indexes (each statement on its own, not in a transaction):

   ```sql
   begin;
   set local lock_timeout = '3s';
   alter table app.bookings
     add column if not exists sf_lead_id_requested text,
     add column if not exists sf_lead_matched_by text;
   commit;

   create index concurrently if not exists bookings_sf_lead_id_idx on app.bookings (sf_lead_id) where sf_lead_id is not null;
   create index concurrently if not exists bookings_sf_lead_id_requested_idx on app.bookings (sf_lead_id_requested) where sf_lead_id_requested is not null;
   create index concurrently if not exists bookings_end_check_idx on app.bookings (end_at)
     where import_source is null and status in ('confirmed', 'flagged', 'cancelled');
   ```

   If a concurrent build fails it leaves an invalid index: `drop index concurrently app.<name>;` and run the statement again. The migration files use `if not exists` for the columns and indexes, so they then skip them.
3. Apply the eight files in order, one at a time, each wrapped as above.
4. **Validation locks.** In `20261209120000` (two checks on `app.bookings`), `20261209120100` (the check on `app.booking_hosts`) and `20261209120400` (the check on `app.webhook_deliveries`), `validate constraint` runs in the same transaction as `add constraint ... not valid`, so the `ACCESS EXCLUSIVE` lock is held while the table is scanned. The tables are small, and the migration rehearsal times these files with production-like row counts. Record the timings here after the rehearsal: `20261209120000`: ____, `20261209120100`: ____, `20261209120400`: ____.
5. Check, read-only:

   ```sql
   select name from public.app_migrations where name >= '20261209' order by name;
   select relname, relrowsecurity from pg_class
   where relnamespace = 'app'::regnamespace
     and relname in ('booking_no_shows', 'rep_no_show_checks', 'salesforce_user_links', 'api_idempotency_keys', 'circuit_breakers');
   select indexrelid::regclass, indisvalid from pg_index
   where indexrelid::regclass::text in ('app.bookings_sf_lead_id_idx', 'app.bookings_sf_lead_id_requested_idx', 'app.bookings_end_check_idx');
   select tgname from pg_trigger where tgrelid = 'app.bookings'::regclass and not tgisinternal;
   ```

   The trigger list must include `bookings_guard_cancel_after_start`; every row of the second query must show `relrowsecurity = true`, and every index must be valid.

### Order of the release

1. Deploy with all switches off (`SF_LEAD_OWNER_SYNC`, `SF_LEAD_ID_MATCH` unset or `off`, `REP_NO_SHOW_MODE` unset or `off`) and the Lead Actions workflow inactive. Nothing new reaches Salesforce or Slack. **Project > Settings > Cron Jobs** in Vercel must list nine crons, including `/api/cron/salesforce-jobs`.
2. Release night, after the verification checks: activate Lead Create (the reviewed 50-node file, `docs/n8n-workflows.md` "Rollout in two steps") and Lead Actions; apply Salesforce settings (B4) on the hidden test pages only; set `REP_NO_SHOW_SINCE` to the current time, then `REP_NO_SHOW_MODE` to `record` (it only reads Salesforce, nothing is sent). `SF_LEAD_OWNER_SYNC` stays off.
3. Next morning, the end-to-end tests: turn `SF_LEAD_OWNER_SYNC` on immediately before test E7 (host swap with a free target). At that point only the test pages have Salesforce settings, and only they have "Change the Salesforce Lead owner when the host changes" on, so no real Lead can change owner. If E7 fails, turn it off again. When E7 and E12 (rep no-show in `record` mode) pass, give the pilot pages their Salesforce settings, then turn the per-page setting on for pilot pages only, then the waves.
4. `SF_LEAD_ID_MATCH` only after the `leadId` change of Lead Create (step 2) is applied and its tests and test E13 pass, possibly days later.
5. `REP_NO_SHOW_MODE=notify` only after the owner has reviewed at least five business days of `record` results (the pilot plus five business days), the reps have been told the rule, and the open questions Q7, Q9 and Q10 are answered.

### If Salesforce is not ready

Leave Lead Create and Lead Actions inactive and all three switches off. The release still delivers the new UI, the admin-only API and MCP, permissions, the SMS default, the all-day fix, host swaps (Outlook, emails, Slack, reminders, audit and webhooks; the owner sync answers `not_applicable: disabled`), reschedules that keep swapped hosts, the cancellation-after-start rule, merchant no-shows, the time off API, and Lead Id storage and lookup. It does not deliver Lead Create, the owner sync, Lead Id matching or rep no-shows (the mode stays `off`; in `record` every check would be `not_evaluated: no_lead`). Lead jobs of the few pages with settings pause behind the `n8n_lead_create` breaker without using attempts; after Lead Create is activated, retry the dead ones in bulk (below).

### Rollback of this release

1. **Switches off first** (Admin > Settings, about 30 seconds). This removes every new effect on Salesforce and Slack without a deploy.
2. Then Vercel Instant Rollback to the first deployment of the evening (9dbd167), or to 1958095; see [Rollback](#rollback). The release was pushed in two pushes so each half has a rollback target.
3. New job kinds (`sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`, `sf_rep_no_show_task`) stay pending under older code, which does not know them, and run after a re-promote. The older deployment has no `/api/cron/salesforce-jobs`; `sf_lead_create` runs in its main worker as before.
4. API bookings with a requested Lead Id made during the rollback are processed by the older handler as first bookings matched by email (the same as the switch off), because `sf_lead_id` is not set at insert. After a re-promote, list them for admin review. Nothing is re-sent automatically, because that would write the meeting to a second Lead:

   ```sql
   select id, created_at, start_at, sf_lead_id_requested, sf_lead_id, sf_lead_status
   from app.bookings
   where sf_lead_id_requested is not null
     and sf_lead_id is distinct from sf_lead_id_requested
     and created_at >= '<rollback start, UTC>'
   order by created_at;
   ```
5. The cancel guard (below) stays in place: older code shows an error for a host cancel after the start, which fails closed.
6. Do not subscribe webhook endpoints to the four new events until the rollback window closes.
7. Restoring Lead Create from a backup: turn `SF_LEAD_ID_MATCH` off first.
8. **After a rollback and re-promote, retry the dead notice jobs.** Older code rejects the templates this release added, so `email_send` and `slack_dm_send` jobs with the templates `booking_host_changed`, `host_booking_assigned`, `host_booking_removed`, `booking_removed` and `rep_no_show` that ran during the rollback went dead (an unknown template is a permanent failure). Nothing re-queues them. List them (read-only):

   ```sql
   select j.id, j.kind, j.payload ->> 'template' as template, j.booking_id, j.attempts,
          j.last_error, j.updated_at
   from app.jobs j
   where j.kind in ('email_send', 'slack_dm_send')
     and j.status = 'dead'
     and j.payload ->> 'template' in
         ('booking_host_changed', 'host_booking_assigned', 'host_booking_removed', 'booking_removed', 'rep_no_show')
     and j.updated_at >= '<rollback start, UTC>'
   order by j.updated_at, j.id;
   ```

   Retry the `email_send` rows with **Retry** in the "Dead jobs, last 7 days" list on `/admin` (see [Admin overview](#admin-overview); audited as `job.retry`). The list shows the 25 newest, so retry and reload until the query above is empty. The app has no retry for `slack_dm_send`: that button and `app.retry_dead_job` accept `graph_event_upsert`, `graph_event_delete` and `email_send` only. Decide per booking whether a late Slack message to the host or rep is still useful; if it is, ask an engineer to re-queue it, and do not edit `app.jobs` by hand.

### Verifying the release with the script

`scripts/verify-launch-apis.ts` checks the release without writing anything: that the launch migrations are recorded, the new tables, columns, views, indexes, functions and triggers exist with row-level security on, the switches are at their deploy values, no lane job is dead and no circuit breaker is open, and (with `BASE_URL`) that the API, MCP and cron routes answer as specified. Run it from the repository root:

```bash
DATABASE_URL=... pnpm exec tsx scripts/verify-launch-apis.ts
DATABASE_URL=... BASE_URL=... ADMIN_API_KEY=... pnpm exec tsx scripts/verify-launch-apis.ts
```

- `DATABASE_URL` (required): the database to check. All database checks run in one transaction set to read only, with SELECT statements only. Migrations are read from `supabase_migrations.schema_migrations` when that table exists (production), else `public.app_migrations` (local databases), else the check prints SKIP.
- `BASE_URL` (optional): the origin of the deployment, for example `https://scheduler.example.com`. Without it the HTTP checks print SKIP. The HTTP checks use GET requests, plus one POST to a random booking id that the API answers with 404 before it changes anything.
- `ADMIN_API_KEY` (required with `BASE_URL`): the API key of an admin. It is sent as a Bearer token and never printed. Keep both values in the environment, not on the command line or in a file that is committed.
- Output: one `PASS`, `FAIL` or `SKIP` line per check, then a summary line (`N passed, N failed, N skipped`). It prints counts and names of schema objects, never row contents, tokens, keys or connection strings.
- Exit code: `1` when any check fails, otherwise `0`. A SKIP does not fail the run, so read the SKIP lines: a skipped HTTP check means the API was not checked. Switch values set in Vercel instead of Admin > Settings are not visible to it; confirm those in the Vercel project settings.

### Host swap and Salesforce owner sync

A swap is available to admins on any booking and to team admins on their team's pages (Change host on the booking page, REST and MCP for admin keys). It is refused for imported, cancelled, rescheduled and started bookings, and while an admin is signed in as someone. Details: `docs/api-and-mcp.md`, `docs/PLAN.md` (4.6).

- **Assign anyway** (web) and `force: true` (REST) override Outlook busy, "Outlook could not be checked live" and working hours for admins and team admins, and time off and out of office for admins only. They need a reason. A BTC double booking and the other hard blocks can never be overridden. **MCP cannot force.** A swap to a rep whose Salesforce user is the parking owner proceeds; the Lead owner sync is skipped with `parking_owner`.
- Every forced swap, and every team admin assigning a booking to themselves, is posted to the admin Slack channel (booking link, kinds of conflict, no reason text). The reason and the conflict times are in the admin-only audit entry `booking_swap.detail` (Admin > Audit log, entity type `booking_swap`).
- The new host is not checked for a rep no-show on this meeting when the swap was forced or made less than 2 hours before the start; the Change host dialog says so.
- A swapped host is kept on reschedule, so the Lead owner stays consistent.

**Owner sync.** It runs only when the primary host changed, the page's owner mode is `assigned_host`, the page's setting "Change the Salesforce Lead owner when the host changes" is on, `SF_LEAD_OWNER_SYNC` is on and the booking is not imported. The job syncs the Lead to whoever is the primary host when it runs, so a chain A to B to C ends with C. It waits while a lead job of the booking is open, skips a Lead protected by the partner duplicate check, and changes the owner only when the current owner is someone who has been a host of the booking, a queue or the integration user.

The booking page's Salesforce card (admins) shows the last outcome. Skipped outcomes are successful jobs:

| Reason | Meaning and action |
|---|---|
| `disabled`, `page_setting_off`, `owner_mode` | The switch, the page setting or the page's owner mode is off. Turn it on and use Re-sync Salesforce owner if the change is still wanted |
| `owner_not_found`, `owner_ambiguous` | No, or more than one, active Standard Salesforce user matches the new host's email. Set an override (Admin > Users > More actions > Salesforce user…, a 005 Id), then Re-sync |
| `owner_changed_elsewhere` | Someone who was never a host owns the Lead (for example a manager reassigned it). Nothing was changed. Re-sync with "Override the Salesforce owner change" and a reason (3 to 500 characters, kept in the admin-only audit entry `booking_swap.owner_override`) only if the swap should win. The override skips only this check |
| `partner_protected` | The partner duplicate check protects this Lead's owner |
| `converted_lead`, `lead_not_found`, `lead_merged`, `hot_lead`, `parking_owner` | Never changed. A Hot Lead is not moved between reps |
| `superseded`, `booking_not_live`, `no_lead` | A newer sync of the booking will run; the booking was cancelled or rescheduled; the booking has no Lead yet |

Re-sync Salesforce owner is admin-only and web only. It is offered when the booking is live, the page setting and the switch are on and owner mode is `assigned_host`. After a failed job, use **Retry** on Admin > Salesforce jobs instead.

**Swaps made while owner sync was off.** No job exists for them. Admins can re-sync a booking; this lists the manual primary swaps that have no owner sync job:

```sql
select a.created_at, a.entity_id as booking_id, a.after ->> 'swapId' as swap_id, a.after ->> 'toUserId' as to_user_id
from app.audit_log a
where a.action = 'booking.reassign' and a.entity_type = 'booking'
  and a.after ->> 'manual' = 'true' and a.after ->> 'role' = 'primary'
  and not exists (
    select 1 from app.jobs j
    where j.kind = 'sf_lead_owner_sync' and j.idempotency_key = a.entity_id || ':sf_owner:' || (a.after ->> 'swapId'))
order by a.created_at;
```

**Per-page setting in bulk.** The checkbox is part of the template in **Admin > Lead routing > Apply settings in bulk**. Leave it off in the template: with **Replace existing settings** the template's value overwrites the setting of pages that already have it on. Turn it on per page, in the page's own Salesforce settings, only after tests E7 and E12 pass (Admin > Lead routing lists which pages have it on).

**Salesforce user overrides.** Before launch the active BTC users are compared with Salesforce users under both rules (the strict owner rule and Lead Create's plain-email rule) and the unmatched, ambiguous and rule-dependent people get an override. Lead Create and the shared writer do not use overrides: a rep whose email differs between the systems is not set as Lead owner when a booking is made, and the rep no-show check does not charge that rep unless an override is set.

### Salesforce lane, circuit breakers and retries

`/api/cron/salesforce-jobs` runs every minute (the ninth cron, `maxDuration` 60). It first runs the rep no-show sweep, then the jobs that call n8n: `sf_lead_create`, `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup` and `sf_rep_no_show_task`. The main worker never claims these, so a slow n8n (10 to 20 second timeouts) does not delay confirmation emails, Outlook or Slack. Without the cron route in the Cron Jobs list these jobs do not run.

- **Breakers.** Two, in `app.circuit_breakers`: `n8n_lead_create` (`sf_lead_create`) and `n8n_lead_actions` (the other four kinds), so an inactive Lead Actions workflow cannot pause Lead Create. Five consecutive transient failures (timeout, network error, 401, 404, 429, 5xx) open a breaker for 5 minutes. While it is open the lane does not claim that breaker's jobs: they stay pending and use no attempts. After the pause one job is tried, and a success resets the count. The Admin overview and Admin > Salesforce jobs show "Salesforce jobs paused until <time>". A 404 or 401 trips the breaker too, so a missing or inactive workflow looks like this.

  ```sql
  select name, consecutive_failures, open_until from app.circuit_breakers;
  ```
- **Retry.** On Admin > Salesforce jobs: **Retry** per dead or failed job (audited `sf_job.retry`; `sf_lead_job.retry` for lead creation), and **Retry dead jobs in bulk** for one kind and a date range, up to 500 jobs per run (`sf_job.retry_bulk`). Use the bulk retry after an n8n outage and after activating the workflows. Each job is checked as a single retry would be: an owner sync of a booking that is no longer live, a Task create of a cleared rep no-show, and a check that is no longer pending are refused. Skipped outcomes are successful jobs and are redone with Re-sync Salesforce owner, not Retry.
- **Dead jobs** of the new kinds are reported by the alerts cron like other dead jobs. Lead jobs retry for about 26.6 hours; rep no-show checks retry for about 74 hours, so a late answer is still correct (only changes inside the meeting window count).
- **Token cache.** The Salesforce Token Broker caches its access token in Redis (`sf:access_token`) for up to 50 minutes. After changing or re-authorizing the integration user, delete that Redis key, or calls keep failing with the revoked session until it expires. This affects Lead Create and Lead Actions alike.
- **Lead Actions executions.** The workflow keeps error executions during the pilot (`saveDataErrorExecution: all`; its requests hold Ids, picklist values, times and employee emails only) and no success data. Review that setting once `notify` is stable. The sub-workflow that reads a merchant's email keeps no execution data. Idempotency records for writes are in Redis under `btc-scheduler:lead-action:<key>` (30 days) and hold final outcomes only.

```sql
select kind, status, count(*) from app.jobs
where kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task')
  and created_at > now() - interval '1 day' group by 1, 2 order by 1, 2;
```

### Salesforce Lead Id on API bookings

`salesforceLeadId` on `POST /api/v1/bookings` is stored in `sf_lead_id_requested` and can be looked up at once (`GET /api/v1/bookings?salesforceLeadId=`). The Salesforce card shows the outcome: matched by Lead Id, or skipped with a plain reason ("The Lead Id does not match the invitee", "No Lead has this Id", "The Lead with this Id is converted"). In every skipped case nothing is written to Salesforce and no Lead is created. `lead_id_not_honoured` means Lead Create answered by email instead of by Id (an older workflow): the job failed permanently, `sf_lead_id` was not set, and Lead Create may already have written to the matched Lead, so turn `SF_LEAD_ID_MATCH` off and check the workflow version. Before retrying a booking after a wrong answer, delete its Redis key `btc-scheduler:lead:<bookingId>`, or n8n replays the stored answer.

### No-shows

**Merchant no-show.** An active host of a booking marks the merchant as a no-show on the booking page from the meeting's start until 7 days after its end; admins at any time. Team admins, page owners and managers cannot, and nobody can while signed in as someone. Undo is available to the same people. Marks are audited (`booking.merchant_no_show`, `booking.merchant_no_show_undo`), not written to Salesforce and not posted to Slack. Webhook endpoints can subscribe to `booking.no_show` and `booking.no_show_removed`.

**Rep no-show check.** The sweep creates one check for each booking whose meeting ended 30 minutes ago or more (and no more than 24 hours ago, and not before `REP_NO_SHOW_SINCE`), including bookings made before the release, reschedules and swaps. If the cron route is down for more than 24 hours, meetings that ended earlier are not checked (there is no backfill). Imported Calendly bookings are never checked.

Reading a check (also on the booking page: Salesforce card, admins):

```sql
select c.attempt, c.due_at, c.checked_at, c.mode, c.outcome, c.reason, c.evidence
from app.rep_no_show_checks c where c.booking_id = '<booking id>' order by c.attempt;

select outcome, reason, count(*) from app.rep_no_show_checks
where checked_at > now() - interval '1 day' group by 1, 2 order by 3 desc;
```

| Outcome | Meaning |
|---|---|
| `held` | The meeting counts as held: the Lead was converted (`converted`), or a user changed Status (`status_changed`) or Status Detail (`status_detail_changed`), or the Lead was stamped "Meeting No Show" (`no_show_stamped`) between the start and 30 minutes after the end |
| `rep_no_show` | The rep owned the Lead at the start, the Lead still said "Meeting Booked" and nothing changed in that window. A `booking_no_shows` row exists |
| `merchant_no_show` | A host or admin had marked the merchant as a no-show before the check. If the mark is undone later, the booking is checked again (attempt 2, same window) |
| `not_evaluated` | A deliberate non-decision, never a record. Reasons: `mode_off`, `booking_not_live`, `cancelled_after_start`, `flagged`, `no_host`, `forced_assignment`, `late_assignment`, `outlook_event_missing`, `no_lead`, `lead_pending`, `lead_not_found`, `lead_merged`, `history_unavailable`, `rep_not_in_salesforce`, `lead_owned_by_other`, `lead_meeting_time_differs`, `converted_outside_window`, `changed_before_start`, `multiple_records` (other open Leads or Contacts share the merchant's email). `lead_pending` means Lead Create had not finished; most checks are `not_evaluated` until Lead Create is live and the page has Salesforce settings |
| `error` | Salesforce or n8n could not be reached for about 74 hours (`attempts_exhausted`). Never a no-show. Retry the job on Admin > Salesforce jobs |

`history_unavailable` on many checks usually means Lead field history is off for Status, Status Detail or Owner, or the integration user cannot read `LeadHistory`; check `FieldDefinition` (`IsFieldHistoryTracked`) in Salesforce.

**Disputes, clearing and keeping.** A host who marks the merchant no-show after a rep no-show was recorded does not remove the record: it becomes "disputed", shown to admins and managers (and to the rep for `notify` records). Disputed records still count until an admin clears them (reason of 3 to 500 characters; the record stays visible as cleared, and a `notify` record's Salesforce Task is renamed "BTC Scheduler: Rep No-Show (cleared)", not deleted) or keeps them (web only). Admin > No-shows lists open disputes in their own column.

```sql
select n.booking_id, n.user_id, n.mode, n.created_at, n.disputed_at
from app.booking_no_shows n
where n.kind = 'rep' and n.undone_at is null and n.disputed_at is not null and n.dispute_closed_at is null;
```

**Visibility.** Rep records in `record` mode are visible to admins and managers only (database policy), in every query including the bookings list, the API and the team Distribution card. `notify` records are also visible to the charged rep, the team admins of the page's team and the booking's hosts. Admin > No-shows (`/admin/no-shows`) is the report for admins (managers read only).

**Late actions.** For every rep no-show a follow-up read at 24 hours after the due time stores the first later change by a user in the check's evidence (`lateAction`). In `record` mode this shows how many reps act after the window, to decide whether a longer window or an automatic clear is wanted before `notify`:

```sql
select count(*) filter (where jsonb_typeof(c.evidence -> 'lateAction') = 'object') as acted_later,
       count(*) filter (where jsonb_typeof(c.evidence -> 'lateAction') = 'null') as no_later_action,
       count(*) filter (where c.evidence -> 'lateAction' is null) as follow_up_pending
from app.rep_no_show_checks c where c.outcome = 'rep_no_show';
```

**Duplicate Salesforce alert.** Salesforce already messages the Lead owner and team lead 60 minutes after the start when Status Detail is still "Meeting Booked". For a 30-minute meeting the BTC check (end + 30 minutes) and Salesforce's fire at the same moment. Agree with the Salesforce administrator before `notify` whether to keep both. To test without a real Salesforce post, change the test Lead's Status Detail between BTC's check and Salesforce's, or warn that channel first.

### Cancelling after the start, and Outlook changes

Once a meeting has started, only an admin can cancel it, with a reason of at least 3 characters: the Cancel button is shown only to admins then, REST and MCP answer 409 `reason_required` without a reason, and a database trigger refuses a direct update by anyone else. A host who needs a started meeting cancelled asks an admin. Deleting or moving the Outlook event of a meeting that has started no longer cancels or flags the booking; changes before the start behave as before. Cancellations after the start are still selected by the rep no-show sweep and recorded as `not_evaluated: cancelled_after_start`, so the report shows a pattern.

### Time off API and webhooks

The time off API (`/api/v1/time-off`, MCP `list_time_off`, `add_time_off`, `remove_time_off`) applies the rules and limits of Admin > Time off (100 upcoming blocks per person) and is audited with `via` `api` or `mcp`. Its idempotency keys are kept in `app.api_idempotency_keys` for 30 days by the maintenance cron. The four no-show webhook events are described in `docs/webhooks.md`; do not subscribe endpoints to them until the rollback window of the release closes, and never a team-limited endpoint to the two rep events.

---

## Monitoring

In launch week one named person runs these checks every hour on launch day, then daily.

### Admin Slack alerts

The alerts cron (`/api/cron/alerts`, every 10 minutes) posts one message to the admin channel (`SLACK_ADMIN_NOTIFY_CHANNEL`) with what is new since its last run:

- new Admin > Errors entries, one line per new fingerprint. This includes the first failed attempt of a job that will retry, so an outage can add a few lines;
- jobs that went dead, except reminders cancelled with their booking and failed alert posts. A mailbox whose calendar syncs keep dying is reported once per failure streak;
- Outlook connections that turned broken (the rep also gets an email with a reconnect link);
- healthy Outlook connections whose calendar sync has not succeeded for more than an hour;
- queue sync alerts (`docs/queue-slack-sync.md`).

Each condition is posted once (`app.alert_state`). Setup: set `SLACK_ADMIN_NOTIFY_CHANNEL` and `SLACK_BOT_TOKEN` in Admin > Settings and invite the bot to the channel (`/invite @BTC Scheduler`). Without the invitation the post fails with `not_in_channel`, and the failure shows only in Admin > Errors. While the channel or the token is unset nothing is recorded, so the first run after both are set posts every condition of the last 24 hours. Host emails (reconnect, and "Outlook could not update your calendar") go out either way.

### Admin overview

`/admin`:

- **Dead jobs, last 7 days.** Counts per job kind (reminders cancelled with their booking are not counted) and a list of dead Outlook event and email jobs with **Retry**. Retry runs the job now with a full new set of attempts and is audited (`job.retry`). Fix the cause first, for example by asking the host to reconnect Outlook. Salesforce jobs (lead creation, owner sync, rep no-show checks and Tasks) are retried on Admin > Salesforce jobs. The overview also shows "Salesforce jobs paused until <time>" while a circuit breaker is open, the dead Salesforce lane jobs, and the Salesforce owner changes not applied in the last 7 days.
- **Broken Outlook connections.** Ask the rep to use **Reconnect Outlook** on their dashboard or the link in their email.
- Open sync alerts and Slack channels with problems.

Also check Admin > Users ("Sign-ins waiting for confirmation"), the Outlook coverage on Admin > Import, and failed or dead jobs on Admin > Salesforce jobs (lead jobs retry for about 26.6 hours before they are marked failed, so look at the attempt count, not only at dead jobs).

### Admin > Errors

Entries added for the launch:

| Entry | Meaning | Action |
|---|---|---|
| `TurnstileConfigurationError` | Turnstile verification failed for a reason that blocks every visitor of that form. The context has the action and the codes. | See [Turnstile failures](#turnstile-failures). |
| `DailyCapReached` | A daily cap refused requests: `book:global` (2000 completed public bookings), `book:page:<slug>` (300 per page) or `lookup:global` (1000 home page lookups; visitors then go to the new-business page). One entry per cap per UTC day. | Look for abuse in the bookings list. The caps reset at 00:00 UTC. |
| `SmsNotConfiguredError` (route `sms_send`) | A reminder text was held back because the active SMS provider is missing settings. The context names the provider and the missing keys. The jobs finish as `sms_not_configured`. | Complete the provider in Admin > Settings, or turn SMS off on the pages concerned. |
| `SlackUserNotFound` | A host's email matches no Slack account, so Slack messages to that host are skipped. The message names the host's page slug. | Make the Slack account's email match the BTC Scheduler email. |
| `EntraAccountGone` | Entra reported the account disabled or deleted. Sessions, API keys and OAuth tokens were revoked and the Outlook connection is broken. | Confirm the person has left, then follow [Offboarding](#offboarding). |

### Turnstile failures

Every refusal is logged in Vercel as `[turnstile] verification failed` with the action and codes. Codes caused by the visitor (`missing_token`, `missing-input-response`, `invalid-input-response`, `timeout-or-duplicate`, `action_mismatch`) stop there. The others are also recorded as `TurnstileConfigurationError`:

| Code | Cause | Fix |
|---|---|---|
| `hostname_mismatch`, `no_hostnames` | The token was issued on a hostname that is not in `TURNSTILE_HOSTNAMES` (Vercel; defaults to the hostname of `APP_BASE_URL`), or no usable hostname is configured. The context lists the accepted hostnames. | Correct `TURNSTILE_HOSTNAMES` and the widget's hostname list in Cloudflare (Turnstile > widget > Hostname management). |
| `invalid-input-secret`, `missing-input-secret` | Cloudflare rejected the secret key. | Set the widget's secret key in Admin > Settings and run **Check secret key**. |
| `settings_unavailable` | The saved secret cannot be read (marked **Unreadable** in Admin > Settings) and Vercel has none. | Set the secret again. |
| `site_key_missing` | The secret is set but the site key is not, so the forms show no widget and send no token. | Set `TURNSTILE_SITE_KEY`, or remove the secret. |
| `turnstile_unreachable` | Cloudflare's siteverify timed out or answered with an error status. | Check Cloudflare's status. Forms fail until it answers. |
| any other code | An unexpected answer from Cloudflare. | Look the code up in Cloudflare's Turnstile documentation. |

A site key from a different widget than the secret looks like a visitor failure (`invalid-input-response` on every request) and is not recorded. If every booking, cancel or lookup fails with `verification_failed` and Admin > Errors shows nothing, check that both keys belong to the same widget and that the widget's hostname list includes `book.bigthinkcapital.com`.

### Replies to booking emails

Replies to booking emails normally go to the rep: invitee emails set Reply-To to the booking's assigned host, and host emails set it to the invitee. Stray mail to `scheduling@bigthinkcapital.com` (for example replies to emails of a booking whose host was deactivated) lands in the shared mailbox "BTC Scheduling", which was created 2026-12-03 and has no members by design.

### End-of-day check

```sql
-- Today's jobs by kind and status
select kind, status, count(*) from app.jobs where created_at >= date_trunc('day', now()) group by 1, 2 order by 1, 2;

-- Emails that finished without being sent (no Resend key)
select id, payload ->> 'template' as template, created_at from app.jobs
where kind = 'email_send' and status = 'succeeded' and result ->> 'sent' = 'false' and created_at >= date_trunc('day', now());

-- Salesforce lead jobs that are not done
select status, count(*), max(attempts) from app.sf_lead_jobs where status <> 'succeeded' group by 1;

-- Salesforce lane jobs (owner sync, rep no-show checks, follow-ups, Tasks) that are not done, and the breakers
select kind, status, count(*), max(attempts) from app.sf_jobs where kind <> 'sf_lead_create' and status <> 'succeeded' group by 1, 2 order by 1, 2;
select name, consecutive_failures, open_until from app.circuit_breakers;
```

All clean means: no dead jobs except cancelled reminders, every new Admin > Errors fingerprint understood or ticketed, every `sf_lead_create` job succeeded or explained, every email job sent, and, once the launch APIs are on, no open circuit breaker, every Salesforce lane job succeeded or explained (a skipped owner change or a `not_evaluated` check is an explanation, not a failure), and no unexplained rep no-show (see [Launch APIs release](#launch-apis-release-host-swap-salesforce-owner-sync-no-shows)).

---

## Offboarding

When someone leaves, an admin deactivates them at **Admin > Users > More actions > Deactivate…**. In one audited transaction (`user.deactivate`, with the counts of what ended) it:

- signs them out everywhere and deletes their unused OAuth authorization codes;
- revokes their unexpired API keys and OAuth access and refresh tokens, so connected apps (such as Claude and the BTC MCP Gateway) stop working;
- blocks sign-in: an inactive user cannot sign in, and the REST API, MCP and OAuth token exchange refuse them;
- takes them out of round-robin, stops their personal pages from taking bookings, and skips reminders, booking notice emails and Slack messages addressed to them (`host_inactive`).

Deactivation does not move or cancel their bookings, and it does not disconnect their Outlook, so their busy time stays current until the bookings are reassigned. The dialog shows how many upcoming bookings they host, and the Users table marks an inactive user who still hosts bookings with **Reassign**.

1. Reassign their upcoming bookings. On team pages, pause them on the team while its removal policy is `reassign` (Teams > team), which queues reassignments. On personal pages, cancel the bookings and tell the invitees, or ask the invitees to book with another rep.
2. Remove them as a host of team pages, and point their Salesforce booking link to a current rep.
3. Deactivate them. An admin cannot deactivate themselves, and the last active admin cannot be deactivated.

The REST API (`PATCH /api/v1/users/{id}` with `{"isActive": false}`) and the MCP `update_user` tool do the same, in the same transaction, audited as `user.update` with the counts.

**Reactivate** on the same page makes the user active again. Revoked keys and tokens stay revoked: an admin signs in again and creates new API keys (only admins can have API keys and connected apps). A key or session that a request in flight created during the deactivation is revoked at reactivation.

**Entra account disabled or deleted.** When a background token refresh gets `AADSTS50057`, `AADSTS50034` or `AADSTS50053` from Entra, the app revokes the person's sessions, API keys and OAuth tokens, marks the Outlook connection broken and records an `EntraAccountGone` entry in Admin > Errors that names their page slug (also posted as an admin alert). The user stays active, so a mistaken or temporary Entra state does not take their pages offline. `AADSTS50053` is also returned for a locked account, so confirm with IT, then deactivate as above.

**Launch week.** The launch-readiness report (section 3.1) lists the users who are inactive in Salesforce and one email mismatch between Salesforce and the app. Reassign their bookings, deactivate them, and correct the email.

Requires migration `20261202130000_user_offboarding.sql`.

## Sign in as (support)

To see what an agent or manager sees and make changes for them, use **Admin > Users > Sign in as** on their row. It lasts at most 60 minutes and cannot be renewed; start again if needed. The banner at the top of every page shows who you are signed in as and the minutes left. **Return to admin** (or **Sign out**) ends it and returns to Admin > Users; you stay signed in.

- Only active agents and managers can be signed in as; never admins, deactivated users or yourself.
- The person is not notified. Their own views, including booking history, show the change as theirs.
- Not available while signed in as someone: connecting, reconnecting or disconnecting their Outlook, and every admin-only page and action, including Settings > Integrations (API keys, connected apps and approving an app are for admins only, and you can only sign in as agents and managers). Ask the person to do the Outlook ones themselves. Signed in as a manager, you still see the manager's read-only Audit log and Time off, as the manager does.
- Booking pages are admin-only, so signed in as a rep you see the rep's read-only Booking pages list. To change their page, return to admin first (see [Booking pages for reps](#booking-pages-for-reps)).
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

Open sessions: `select * from app.impersonations where ended_at is null and expires_at > now();`.

- **To stop one Sign in as at once** (the admin is still at their own device), run `update app.impersonations set ended_at = now(), end_reason = 'invalid' where id = '<id>';`. This does not sign the admin out: their next request is the admin again, with full admin rights.
- **Lost or stolen device.** Do not only end the Sign in as row: whoever holds the device would then be the admin. Revoke the admin's sessions instead, which also removes their Sign in as rows: `delete from app.sessions where user_id = '<admin id>';`. Another admin can instead deactivate the admin at **Admin > Users** (audited), which revokes sessions, API keys and OAuth tokens; reactivate them afterwards. Also follow the company's lost-device process for the Microsoft account.

Requires migrations `20261203120000_impersonation.sql` and `20261203150000_impersonation_one_open_per_session.sql`.

## Blocking time (agents)

Agents block time away in Outlook. BTC Scheduler reads every agent's Outlook calendar, so an Outlook event blocks every booking page the agent hosts, personal and team pages alike, when its status is one of the agent's **Outlook statuses that block time** (Availability > Booking preferences; by default Busy, Tentative and Out of office; Free never blocks).

- An Outlook change usually reaches the booking pages within a minute or two (change notification, then a delta sync). The 15-minute delta cron catches anything a notification missed, and every booking is checked against Outlook live just before it is confirmed.
- All-day Outlook events, such as out-of-office days and Rippling PTO, block the agent's whole local day in their profile time zone (`users.timezone`). See [All-day Outlook events on the wrong day](#all-day-outlook-events-on-the-wrong-day).
- **Time off** on the Availability page blocks the booking pages in the same way, but it is not written to Outlook, so colleagues do not see it there. An agent who adds time off in the app and also wants it in Outlook adds it in Outlook separately; the Outlook event alone is enough. Admins enter company holidays for everyone at **Admin > Time off**.
- Existing bookings inside newly blocked time are not cancelled or moved. The agent reschedules them; after time off is saved in the app, the Availability page lists the bookings inside it.

**An agent says their Outlook block is ignored.**

1. Check the event's status in Outlook against their Outlook statuses that block time. A Free event never blocks; Working elsewhere blocks only if they ticked it.
2. Check their Outlook connection on the Admin overview. If it is broken or stale, see [Graph subscriptions lapsed](#graph-subscriptions-lapsed) and [User token revoked](#user-token-revoked).
3. Check the cache:

   ```sql
   select b.start_at, b.end_at, b.show_as, b.is_all_day, u.timezone
   from app.busy_blocks b join app.users u on u.id = b.user_id
   where u.email = '<agent email>' and b.end_at > now() and b.start_at < now() + interval '14 days'
   order by b.start_at;
   ```

   A missing row means the sync has not seen the event yet; a row on the wrong day for an all-day event, see the next section.

## Booking pages for reps

Only admins create, edit, turn on or off and delete booking pages, personal and team pages alike. Everyone else sees **Booking pages** read-only: one card per page with its name, **Personal** or the team, duration, location, **Text reminders on** when merchant texts are on, the public link, **Copy link**, **View page** (opens the public page in a new tab) and **Copy Spanish link** while the Spanish variant is on (a variant that is off shows **ES off**, a page that is off shows **Off**). There are no editor links and no **New booking page** button:

- Agents, including team admins, see their own pages and the pages of every team where they are an active member or a team admin, the same teams they see on **Teams**. Pages of a team where they are pending or paused are not listed. The **Booking page** filter on **Bookings** follows the same rule and adds the pages of bookings they host, so a rep paused on a team can still filter their own bookings on its pages. On a team page, a member who is not its team admin sees only the upcoming bookings they host counted ("N upcoming with you"), because they can read only those bookings.
- Managers see every page, grouped by team and then by owner, like admins.

The editor URLs send them back to the list with "Only admins can create or change booking pages." Signed in as a rep you have the rep's role, so do this as yourself. Imported Calendly pages and Admin > Import go-live are unchanged.

To create a page for a rep:

1. **Booking pages > New booking page.**
2. **Owner:** choose the rep, or a team for a team page.
3. Fill in the name, URL slug, durations, location, schedule (the list offers the owner's schedules), questions and reminders, then **Create booking page**.
4. For a Spanish page, use **Add Spanish variant** on the new page and set what differs.
5. If the page sends bookings to Salesforce, give it Salesforce settings (the page's **Salesforce settings**, or **Admin > Lead routing > Apply settings in bulk**).
6. Turn on **Accepting bookings**, save, and send the rep the link from **Public links**. The rep can also copy it from Booking pages.

To change a rep's page, open **Booking pages**: admins see every user's personal pages, grouped by owner, and team pages. Every change is audited (`event_type.create` records the owner, `event_type.update` the changed fields) with the admin as the actor.

---

## Promoting a user to admin

API keys and connected apps (OAuth app grants) are checked against their owner's current role on every REST API and MCP request, not when they were created. A user who created keys or connected apps earlier (while they were an admin, or before Integrations became admin-only on 2026-12-03) keeps those tokens until they are revoked or expire: they are refused with `admin_only` while the user is not an admin, but promoting the user to admin re-enables every unrevoked, unexpired API key and app grant they created earlier, at once.

Before promoting someone at **Admin > Users**:

1. Open **Admin > Integrations > Active keys and connections** and find the person's rows in the **User** column.
2. Revoke every key and app connection that is no longer needed or whose purpose is unclear. A revoked key cannot be restored; the person creates a new one after the promotion if they need it.
3. Change the role at **Admin > Users** (audited as `user.promote_admin`).

An API key's **Last used** in that table changes only when a request made with it is admitted, so a key that was refused while its owner was not an admin keeps its earlier value (or **Never**).

On 2026-12-03, when Integrations became admin-only, production had no live (unrevoked, unexpired) API keys or app grants owned by non-admins, so the change disabled no token in use.

---

## Rollback

**Decision:** the launch owner. **Triggers:** public bookings failing (`verification_failed` or 5xx on `/api/public/book`); confirmation emails not delivered; Outlook events not created for more than 30 minutes; Salesforce lead jobs failing for more than an hour; data corruption.

Use the smallest level that removes the problem.

| Level | When | Action | Notes |
|---|---|---|---|
| 0. Feature switch | One launch feature misbehaves (owner changes or Tasks on the wrong Lead, rep no-shows recorded wrongly in bulk) | Set `REP_NO_SHOW_MODE` to `off`, `SF_LEAD_OWNER_SYNC` to `off` or `SF_LEAD_ID_MATCH` to `off` in Admin > Settings (about 30 seconds), or deactivate the n8n workflow "BTC Scheduler - SF Lead Actions". | No deploy. Fix forward. Limits of each switch: [Launch APIs release](#launch-apis-release-host-swap-salesforce-owner-sync-no-shows). |
| 1. Page or rep | One rep or team has a problem | **Pause** on the rep's or team's row in Admin > Import (audited, `import.calendly.pause`). Point that rep's Salesforce link back to Calendly. | Calendly links keep working. Invitees who booked on a paused page can cancel but not reschedule, so the rep handles reschedules by hand. |
| 2. Application | A regression in the deployed code | Vercel **Instant Rollback** to the recorded previous production deployment. Once the fix is deployed, **Promote** it (Deployments > the deployment > Promote, or `vercel promote <deployment>`). | After an Instant Rollback, new production deployments build but receive no traffic until one is promoted. See the rules below. |
| 3. Data | Data loss or corruption | [Restore](#restore). | Emails, Outlook events and Salesforce writes already made cannot be undone. |
| 4. Full fallback | The launch must be reversed | **Pause everything** in Admin > Import, point every Salesforce user link back to Calendly, and tell the reps. | The n8n Calendly flows stay active throughout the launch, so Calendly keeps working. Bookings already made in BTC Scheduler stay valid, are not in Calendly, and must be honored. |

Rules for an application rollback:

- **Never roll back to a deployment built before 2026-11-12.** Those deployments have `APP_BASE_URL=https://btcbookings.vercel.app`, so every booking posted from `book.bigthinkcapital.com` fails with 403, and they ignore the keys in Admin > Settings. A deployment built before 2026-11-20 also ignores time off.
- **Keep launch-week migrations additive** (new tables, columns, functions and indexes; nothing dropped or renamed that older code reads), so an older deployment still runs on the current schema. The schema has been additive since 2026-10-23. The one intended exception is the cancel guard of `20261209120200_cancel_after_start.sql`: older code gets an error when a host cancels a meeting after its start, which fails closed.
- Jobs of the kinds `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup` and `sf_rep_no_show_task` stay pending under a deployment built before 2026-12-09, which has no handler for them and no `/api/cron/salesforce-jobs`. Do not subscribe webhook endpoints to the four no-show events until the rollback window closes: the older Admin > Webhooks form rejects them.
- A deployment built before the launch fixes (commit `9dfebca` or older) has no admin alerts, offboarding, lead retry schedule or Slack booking notifications. Before rolling back that far, unset `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS` in Admin > Settings: the older code does not know the Slack booking notices or the host "Outlook could not update your calendar" email, and those jobs fail when they run. Jobs of kinds it has no handler for (`slack_channel_post`, `slack_admin_alert`, `outlook_reconnect_email`) stay pending until a newer deployment is promoted.
- A deployment built before the partner extras (migration `20261202180000_sf_partner_extras.sql`) runs on the current schema, but it does not send the partner options to n8n and has no handler for `partner_email` jobs, which stay pending until a newer deployment is promoted. Their handler checks the page's options and the booking again when it runs. See `docs/partner-extras.md`.
- Cron jobs follow the deployment's `vercel.json`. After a rollback and after a promote, check **Project > Settings > Cron Jobs**.

---

## Restore

Use this for data loss or corruption that cannot be fixed in place. **Decision:** the launch owner.

1. **Stop background work** so nothing is sent from a state that has not been checked: Vercel > **Project > Settings > Cron Jobs**, disable cron jobs. Note the time the problem started.
2. **Export what will be lost**, if the database is still readable: the rows of `app.bookings`, `app.audit_log` and `app.jobs` created after the intended restore point (Supabase SQL editor, download as CSV).
3. **Restore.** Supabase > Database > Backups: with PITR, restore to a time just before the problem; otherwise restore the latest daily backup (up to 24 hours old). A restore replaces the whole database, and the app is unavailable while it runs.
4. **Redo admin changes made after the restore point**, using the export: user deactivations (revocations made after the restore point are lost), role changes, and keys rotated in Admin > Settings.
5. **Re-import from Calendly** with a fresh pull (`docs/calendly-import.md`). This brings imported bookings and Calendly changes up to date.
6. **Reconcile bookings made after the restore point.** They are missing from `app.bookings`, but their Outlook events, emails and Salesforce updates exist. Find them in the export, in the hosts' Outlook calendars (the app's events have the invitee as attendee) and in the Resend logs. For each, remove the old event from the host's calendar (otherwise its busy time blocks the slot), then book it again for the invitee through the public page or the REST API, which sends a new confirmation and invitation; or contact the invitee.
7. **Check the outbox before turning the crons back on.** Jobs that were pending at the restore point run again. n8n answers a repeated lead request from its 30-day record, but an email or Slack message that already went out can be sent twice. List them and mark those already sent as done:

   ```sql
   select kind, status, count(*), min(run_at) from app.jobs
   where status in ('pending', 'running', 'failed') group by 1, 2 order by 1, 2;

   update app.jobs set status = 'succeeded', locked_until = null,
     result = jsonb_build_object('skipped', 'sent_before_restore')
   where id = any('{<job id>,<job id>}'::uuid[]);
   ```

8. **Re-enable cron jobs**, then check the Admin overview (ask reps with broken connections to reconnect; **Retry** dead jobs), use **Retry all failed jobs** on Admin > Salesforce jobs, and compare upcoming bookings with the hosts' calendars. The 15-minute `/api/cron/graph-delta` run re-queues the Outlook event of any confirmed future booking that has none, once its primary host's connection is healthy.

---

## Graph subscriptions lapsed

**Symptoms.** Busy time added in Outlook does not block slots until the 15-minute delta sync runs. Bookings deleted in Outlook are detected late. Admin overview shows connections with an expired subscription.

**Confirm.**

```sql
select u.email, c.status, c.subscription_id, c.subscription_expires_at, c.last_synced_at, c.last_error
from app.calendar_connections c join app.users u on u.id = c.user_id
where c.status = 'healthy' and (c.subscription_expires_at is null or c.subscription_expires_at < now() + interval '12 hours')
order by c.subscription_expires_at nulls first;
```

**Causes and fixes.**

1. *Renewal cron not running.* In Vercel, check **Project > Settings > Cron Jobs** for `/api/cron/graph-subscriptions` (every 6 hours) and its recent invocations. Cron jobs need the Pro plan and a correct `CRON_SECRET`. Run it by hand:
   `curl -H "Authorization: Bearer $CRON_SECRET" https://<host>/api/cron/graph-subscriptions`
2. *Notification URL unreachable.* Graph validates the notification URL when a subscription is created. It must be publicly reachable over HTTPS and answer the validation handshake within 10 seconds. Deployment protection (Vercel Authentication or password protection) on the production domain blocks this. Exclude `/api/graph/*` or turn off protection for production.
3. *Token problems.* A subscription cannot be renewed with a broken token. See "User token revoked" below.
4. *Missed notifications.* The delta cron (`/api/cron/graph-delta`, every 15 minutes) reconciles regardless, so a lapse delays updates by at most 15 minutes.

To force a fresh subscription for one user:

```sql
update app.calendar_connections set subscription_id = null, subscription_expires_at = null where user_id = '<user id>';
insert into app.jobs (kind, payload, idempotency_key) values ('graph_subscription_ensure', jsonb_build_object('userId', '<user id>'), 'manual:' || now());
```

---

## User token revoked

**Symptoms.** The user sees the "Reconnect Outlook" banner. Admins see the member flagged on the team page ("Skipped by round-robin until reconnected"). Outlook events for that user's new bookings fail with a "connection is broken" error.

**Confirm.**

```sql
select u.email, c.status, c.broken_at, c.last_error
from app.calendar_connections c join app.users u on u.id = c.user_id
where c.status <> 'healthy' order by c.broken_at desc;
```

**Causes.** Password reset with session revocation, consent revoked in My Apps or Entra, the Entra client secret expired (affects **everyone** at once), conditional access requiring MFA re-auth, or the account was disabled.

**Fix.**

1. Ask the user to click **Reconnect Outlook** (it signs them in again with a consent prompt). The connection returns to `healthy` and round-robin includes them again right away.
2. If many users broke at the same moment, check the Entra client secret expiry (**App registrations > BTC Scheduler > Certificates & secrets**) and the tenant-wide consent grant. Create a new secret, update `ENTRA_CLIENT_SECRET` in Vercel, redeploy, and ask users to reconnect.
3. Bookings made while the user was broken are still in the database. Their `graph_event_upsert` jobs are `dead`. After the user reconnects, the 15-minute `/api/cron/graph-delta` run re-queues the Outlook event of each confirmed future booking whose primary host has none (once per 6-hour window), and an admin can **Retry** the dead jobs on the Admin overview or the booking page. To requeue them all at once instead:

```sql
update app.jobs set status = 'pending', run_at = now(), max_attempts = attempts + 14
where kind = 'graph_event_upsert' and status = 'dead'
  and payload->>'bookingId' in (
    select b.id::text from app.bookings b join app.booking_hosts h on h.booking_id = b.id
    where h.user_id = '<user id>' and b.status = 'confirmed' and b.start_at > now());
```

## Outlook event job dead (host emailed)

When a `graph_event_upsert` or `graph_event_delete` job goes dead, the alerts cron (`/api/cron/alerts`, every 10 minutes) lists it in the admin Slack alert and emails the host whose calendar is now wrong the **Outlook could not update your calendar** email (template `host_outlook_failed`, English), whatever their notification settings. It names the meeting, its time in the host's zone, the invitee's name and what failed:

- **create**: a dead upsert on a live booking whose primary host has no Outlook event. The meeting is not on their calendar, and the invitee has no Outlook invitation.
- **update**: a dead upsert on a live booking whose primary host has an event. The event may show old details.
- **remove**: a dead delete after the booking was cancelled or rescheduled, or after the host was removed from a booking that goes ahead (round-robin reassignment or collective removal). The meeting is still on their calendar.

The email links to the booking (`/bookings/{id}`), which shows the failure next to the host with **Retry Outlook change** for admins. A host removed from the booking can no longer open it, so their email points to the Admin overview, which lists retryable dead jobs. One email goes out per booking, operation and host; none for bookings that have ended or hosts who are no longer active users. No email is queued while a later job of the same kind for the booking (and, for a removal, the same host) is still open or has succeeded, for example an upsert the reconcile cron re-queued; if that job dies, its own death is reported. If an admin retry of the job, or a later job, has succeeded before the email is sent, the email is skipped (`outlook_job_recovered`).

A removal no longer applies once its host is an active host of the live (confirmed or flagged) booking again, for example after a round-robin booking was reassigned back to them: their Outlook event may be the live one. The delete job then finishes as skipped (`host_active_again`) instead of deleting it, the booking page and the Admin overview no longer list the dead removal, and **Retry** refuses it (`app.outlook_delete_superseded`).

## All-day Outlook events on the wrong day

**Background (FB-04, fixed 2026-12-03).** All-day Outlook events used to be cached from UTC midnight to UTC midnight. The slot engine re-anchored them to the host's local day, but the database window filters and the live check before a booking used the UTC form. For a Los Angeles rep, an out-of-office day known only to Outlook left 16:00-17:00 bookable and refused the previous afternoon (likewise 19:00-22:00 for New York reps with late hours). Rippling PTO creates events of this form. The delta sync, the window sync and the live check now store and read all-day events from local midnight to local midnight in the host's profile time zone (`users.timezone`), and migration `20261203170000_busy_blocks_all_day_local_midnight.sql` corrects the rows cached earlier.

**Symptoms.** A rep with an all-day out-of-office day in Outlook still gets bookings late that day, or loses times on the afternoon before it.

**Confirm.**

1. Check that production runs the fix and that the migration is recorded: `select name from public.app_migrations where name = '20261203170000_busy_blocks_all_day_local_midnight.sql';`
2. Check that the rep's all-day rows start at local midnight in their zone (an empty result is correct):

   ```sql
   select b.start_at, b.end_at, u.timezone
   from app.busy_blocks b join app.users u on u.id = b.user_id
   where b.is_all_day and u.email = '<rep email>'
     and ((b.start_at at time zone u.timezone)::time <> '00:00' or (b.end_at at time zone u.timezone)::time <> '00:00');
   ```

   PostgreSQL reads the zone names `CET`, `MET`, `EET` and `WET` as fixed offsets without summer time, while the app reads them as zones with summer time. For a rep with one of these zones, put `'Europe/Brussels'` (CET, MET), `'Europe/Athens'` (EET) or `'Europe/Lisbon'` (WET) in place of `u.timezone`, as the migration does.

3. Check the rep's profile time zone (`select timezone from app.users where email = '<rep email>';`). It is set from the Outlook mailbox zone at first sign-in (or from Calendly on import) and is not updated afterwards; there is no screen to change it. All-day events block the local days of that zone.

**Fix.** If the migration is not recorded, apply it with `pnpm db:migrate`. A row that still starts elsewhere after it has run was usually stored before a change of the rep's time zone: the slot engine still anchors it to the rep's local days, and the next full delta round (at least daily, when the sync window moves) rewrites it. A wrong profile time zone is an engineering change; raise a ticket with the rep's actual zone.

---

## Queue sync stale or the safety rail tripped

**Symptoms.** The team admin page shows "Last synced" older than 10 minutes, sync health `stale` or `blocked`, or an open alert "Mass removal blocked". The admin Slack channel also gets a **Queue sync alerts** entry for each new alert, linking to the team's sync page.

**Stale (no snapshots arriving).**

1. In n8n (api.bigthinkcapital.com), open **BTC Scheduler - SF Queue Snapshot Poller** and check recent executions.
2. Common failures: the SF Token Broker returned no token (check the broker workflow and the JWT key file), SOQL errors (a queue ID that does not exist), or the app rejected the signature (`401`). The signature secret in n8n (`BTC_SCHEDULER_SIGNING_SECRET`) must equal the app's `SF_SYNC_SIGNING_SECRET` (shown at **Admin > Settings**, Salesforce and n8n, by its last four characters and source; a value set there overrides Vercel), and the n8n server clock must be within 5 minutes.
3. Use **Sync now** on the team page to trigger the poller once the cause is fixed.

**Safety rail tripped (`mass_removal_blocked`).** A snapshot would have paused more than the team's threshold (default 50%) of its active queue members, so nothing was applied.

1. Open the alert. It shows the counts.
2. Check the queue in Salesforce (**Setup > Queues > <queue>**). If the members really were removed (for example a reorganization), either lower the team's threshold temporarily, or pause the members by hand on the team page, then resolve the alert. The next snapshot then applies cleanly.
3. If the queue is intact, the snapshot was wrong (query failure, permission change on the n8n integration user, wrong queue ID). Fix the cause in n8n and resolve the alert. No membership changed, so nothing needs undoing.

---

## Slack removals blocked by workspace settings

<a id="slack-removals-blocked"></a>

**Symptoms.** A channel shows health `error` with "Workspace settings block removals by apps" (`restricted_action`). Invites still work.

**Cause.** The Slack workspace setting that controls who can remove members from channels does not allow the BTC Scheduler app to remove people.

**Fix.** A Slack Workspace Owner or Org Admin changes the setting: **Workspace settings > Permissions > Channel management > People who can remove members from public/private channels**. Allow the setting that includes apps (or "Everyone except guests" with the bot as a member). On Enterprise Grid this may be locked at the org level. After the change, open the channel on the team's Slack page and select **Full resync**.

If BTC does not want apps to remove members, switch the channel to **add only** mode instead.

Other per-channel states:

- `bot_not_in_channel`: private channels require the bot as a member. In Slack, open the channel and run `/invite @BTC Scheduler`, then select **Check health**.
- `missing_scope` / `invalid_auth`: the app was reinstalled with fewer scopes or the token changed. Reinstall from `slack/manifest.yml`, set the new bot token at **Admin > Settings** (Slack), and select **Check token**. No redeploy is needed.
- Rate limits are retried automatically using Slack's `Retry-After`.

---

## Salesforce lead jobs failing

**Symptoms.** Admin > Salesforce jobs shows `failed` or `dead` jobs, or pending jobs with several attempts. Bookings show "Lead: failed". The Salesforce admin pages show "Bookings cannot be sent to Salesforce yet" when the n8n signing secret is missing or unreadable, or the lead webhook URL is unusable.

**Confirm.**

```sql
select j.id, j.status, j.attempts, j.last_error, b.invitee_email, b.created_at
from app.sf_lead_jobs j join app.bookings b on b.id = j.booking_id
where j.status in ('failed', 'dead') order by j.created_at desc;
```

**By error.**

- `401` from n8n: the signature failed. The app's `N8N_SIGNING_SECRET` (**Admin > Settings**, else Vercel) must equal `BTC_SCHEDULER_N8N_SIGNING_SECRET` (n8n), and the clocks must be within 5 minutes. A 401 is retried on the lead schedule even though n8n marks it not retryable, so leads are not lost while the secrets are fixed.
- `404` from n8n: the workflow **BTC Scheduler - SF Lead Create** is inactive or the webhook path changed (`N8N_LEAD_WEBHOOK_PATH`). Five failures like this in a row open the `n8n_lead_create` circuit breaker: the jobs wait (no attempts used) and Admin > Salesforce jobs says "paused until <time>". After activating the workflow, retry the dead ones in bulk.
- `duplicate`: Salesforce duplicate rules or `DuplicateCheckHandler` matched an existing Lead. This is not retried. The booking stores the matched Lead ID when Salesforce returns one. Review the existing Lead. No retry is needed unless the rule was wrong.
- `REQUIRED_FIELD_MISSING` / `FIELD_CUSTOM_VALIDATION_EXCEPTION` / `INVALID_FIELD`: the booking page's field mapping does not satisfy Lead validation. Fix it in the page's **Salesforce settings** (from **Admin > Lead routing**), then select **Retry**.
- Token errors inside n8n: check the **SF Token Broker** workflow (`7wen5ULQg7DBlCvC`) and the Redis cache key `sf:access_token`.

**Retry.** Use **Retry** on a job, or **Retry all N failed jobs** at the top of Admin > Salesforce jobs once the cause is fixed (both audited: `sf_lead_job.retry` per job, `sf_lead_job.retry_bulk` per run). **Jobs of this booking** under a job filters the page to one booking (`?booking=<id>`), and the button then retries only that booking's jobs. A bulk retry handles at most 500 jobs per run (run it again for the rest) and spaces them 10 seconds apart, oldest first, so confirmation emails and calendar writes of new bookings are not held up: 500 jobs take about 83 minutes to drain. Each retried job gets a full new set of attempts and starts the retry schedule again. Retries are idempotent: the booking ID is the idempotency key, and n8n answers a repeated request from its 30-day record. The job of a booking that was rescheduled cannot be retried when the new booking has its own lead job ("This booking was rescheduled"; a bulk retry skips it); retry the new booking's job, which also takes over a first booking that never got its Lead.

A booking never fails because Salesforce is down. The lead job waits in the outbox and retries after 1 minute, 5 minutes, 30 minutes, 2, 4, 8 and 12 hours (up to 10% jitter), so the last of 8 attempts runs about 26.6 hours after the first. `SF_LEAD_MAX_ATTEMPTS` adds further 12-hour retries above 8; values below 8 are raised to 8. Details: `docs/n8n-workflows.md`.

---

## Integration key wrong, expired or leaked

**Symptoms.** Emails or texts stop sending (`Resend invalid_api_key`, `SendBlue http_401` in job errors), Slack channels show "token invalid or revoked", n8n or the sync endpoints answer `401`, or a key was exposed.

**Confirm.** Open **Admin > Settings**. Each key shows where its value comes from (**Set here**, **From Vercel**, **Default** or **Not set**) and, for secrets of 16 characters or more, the last four characters. A saved secret marked **Unreadable** does not decrypt, and the row says which value the app uses instead. Use the group's test button (email, text, Slack token, Turnstile secret); each reaches only you.

**Fix.**

1. Create a new key with the provider (Resend, SendBlue, Slack, Cloudflare), or a new shared secret for n8n and Salesforce.
2. Set it at **Admin > Settings** and run the test button. Other server instances pick it up within 30 seconds; no redeploy is needed. For Turnstile, the site key and secret must match; follow the order in `docs/settings.md` ("Turnstile keys").
3. For shared secrets, update the other side right away: `N8N_SIGNING_SECRET` and `SF_SYNC_SIGNING_SECRET` in the n8n environment (see `docs/n8n-workflows.md`), `SF_QUEUE_PUSH_BEARER` in the Salesforce External Credential, `SENDBLUE_WEBHOOK_SECRET` in the SendBlue webhook.
4. Wait at least 30 seconds, then revoke the old key with the provider. If the old value is also set in Vercel, remove or replace it there as well: the app falls back to the Vercel value when a panel value is removed or cannot be read.

Every change is in the audit log (`settings.update`, `settings.remove`, entity type `integration_setting`) without the value. Bootstrap variables (`DATABASE_URL`, `TOKEN_ENCRYPTION_KEYS`, `ENTRA_*`, `CRON_SECRET`, `IP_HASH_SALT`, base URLs, `ADMIN_EMAILS`, `ALLOWED_EMAIL_DOMAINS`, n8n URLs) can be changed only in Vercel, followed by a redeploy. Details: `docs/settings.md`.

If `TOKEN_ENCRYPTION_KEYS` loses the key id that encrypted a stored secret, that secret no longer decrypts. **Admin > Settings** marks it **Unreadable**, the app logs "integration setting could not be decrypted" with the key name, and the app uses the Vercel value. Without a Vercel value, email, text and Slack jobs are retried instead of being skipped, and Turnstile verification fails closed (`settings_unavailable`), so public bookings fail until the key is set again. Set the key again at **Admin > Settings**.

---

## Changing the main address

Production moved from `btcbookings.vercel.app` to `book.bigthinkcapital.com` on 2026-11-12. Use these steps for any later change of the public hostname.

**Order of steps.**

1. **DNS.** Add the new hostname to the Vercel project (**Project > Settings > Domains**) and create the CNAME record Vercel shows. Wait until Vercel reports the domain as valid and HTTPS answers.
2. **Entra.** Add `https://<new host>/api/auth/callback` as a Web redirect URI on the app registration (`docs/entra-setup.md`, section 2) before changing `APP_BASE_URL`; otherwise sign-in fails with a redirect URI mismatch.
3. **Vercel environment (Production).** Set `APP_BASE_URL` to `https://<new host>` and add the old hostname to `APP_LEGACY_HOSTS`. If Turnstile is on, make sure `TURNSTILE_HOSTNAMES` and the widget's hostname list in Cloudflare include the new hostname.
4. **Deploy.** Environment changes take effect only in a new deployment. Use **Deployments > Create Deployment** with the branch or commit to deploy. **Redeploy** on an existing deployment rebuilds that deployment's commit with the new environment, not the latest commit.
5. **BTC MCP Gateway.** Set `systems.upstream_url` for `btc_scheduler` to `https://<new host>/mcp` and reconnect your own account in the gateway admin panel. Gateway connections are per person: everyone who connected BTC Scheduler on the gateway must reconnect under **My connections**, and until then their calls get `401`.
6. **External callers (optional).** API routes keep answering on the old hostname, so these keep working, but move them when convenient: the SendBlue receive webhook (`/api/sms/inbound`), `BTC_SCHEDULER_BASE_URL` in the n8n environment, and the Salesforce Named Credential for queue pushes (`/api/sync/queue-membership`).

**Verify.**

```bash
# Issuer and MCP resource name the new host
curl -s https://<new host>/.well-known/oauth-authorization-server | jq -r .issuer
curl -s https://<new host>/.well-known/oauth-protected-resource/mcp | jq -r .resource
# Microsoft sign-in returns to the new host
curl -s -o /dev/null -D - https://<new host>/api/auth/login | grep -i '^location' | grep -o 'redirect_uri=[^&]*'
# Pages on the old host redirect (307); API routes do not
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://<old host>/login
curl -s -X POST 'https://<old host>/api/graph/notifications?validationToken=check' -w ' [%{http_code}]\n'
```

**What changes for users.**

- Pages on the old hostname (booking pages, manage links in earlier emails, the internal app) redirect to the same path and query on the new hostname. Files from `public/` redirect the same way, so the logo in emails sent before the change (`/brand/btc-logo.png`) loads through a `307`. API routes (`/api/*`, including webhooks and cron), `/mcp`, `/.well-known/*` and Next.js build assets (`/_next/*`) are not redirected (`next.config.ts`, `APP_LEGACY_HOSTS`).
- Session cookies are per hostname, so employees sign in once more on the new hostname.
- A tab opened on the old hostname before the change keeps working only until it calls an API route there:
  - Sign-in started from it fails with `state_expired`. The sign-in start route (`/api/auth/login`) is not redirected, so the browser-binding cookie is set on the old hostname, and the callback on the new hostname cannot read it.
  - Booking, reschedule and cancel forms fail with `403 forbidden`. They post to `/api/public/book` and `/api/public/manage` on the old hostname, which accept only an `Origin` equal to `APP_BASE_URL` (`src/server/booking/http.ts`). This check runs before Turnstile, so a former hostname in `TURNSTILE_HOSTNAMES` has no effect.

  All links in the app are relative and the pages that hold them redirect, so reloading the page fixes both.
- Existing Graph subscriptions keep the old notification and lifecycle URLs: renewal only extends the expiry, and the app never moves a subscription to a new URL. A subscription moves only when it is recreated (reconnect, or Graph removing it). Notifications keep arriving because the old hostname still serves `/api/graph/*`, so the old hostname must stay attached to the Vercel project, with working DNS, while any connection uses it. A `*.vercel.app` hostname always stays attached; do not remove a former custom domain. This does not depend on `APP_LEGACY_HOSTS`.
- The Graph 409 cleanup (`deleteStaleSubscriptions`) matches only the current notification URL. If a leftover subscription on the old URL exists for a user (for example after a disconnect whose Graph delete failed), creating that user's new subscription fails with `409` until the old one expires (at most about 7 days). The 15-minute delta sync covers changes meanwhile.
- MCP OAuth tokens are bound to the MCP resource URL, and the MCP endpoint and the authorization page accept only resources on the current `APP_BASE_URL` (or `MCP_BASE_URL`). A client that connected through the old URL gets `401`; a refreshed token keeps the old resource, and reconnecting with the old URL fails with "Unknown resource". Change the client's server URL to `https://<new host>/mcp` and connect again. REST API keys are not bound to a host and keep working.
- To see who must reconnect, count the live OAuth tokens on the old resource:

  ```sql
  select u.email, t.kind, t.client_id, t.last_used_at
  from app.api_tokens t join app.users u on u.id = t.user_id
  where t.kind in ('oauth_access', 'oauth_refresh') and t.revoked_at is null
    and (t.expires_at is null or t.expires_at > now()) and t.resource like 'https://<old host>/%';
  ```

  At the 2026-11-12 change this returned no rows: no MCP OAuth connection, direct or through the gateway, existed yet.

Sign-in always returns to `APP_BASE_URL`, so the old Entra redirect URI is unused after the change. Keep it while a rollback is possible: an Instant Rollback to a deployment built before the change also restores the old `APP_BASE_URL`, and sign-in on that deployment uses the old redirect URI. Keep the `APP_LEGACY_HOSTS` entry for as long as old links may be in use. The `*.vercel.app` hostname cannot be removed from the project, so the redirect can stay in place.
