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

Contents: [Launch cutover](#launch-cutover), [Applying migrations](#applying-migrations-that-lock-busy-tables), [Monitoring](#monitoring), [Offboarding](#offboarding), [Sign in as](#sign-in-as-support), [Blocking time (agents)](#blocking-time-agents), [Booking pages for reps](#booking-pages-for-reps), [Promoting a user to admin](#promoting-a-user-to-admin), [Rollback](#rollback), [Restore](#restore), then incident procedures, including [All-day Outlook events on the wrong day](#all-day-outlook-events-on-the-wrong-day).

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
| 8 | Apply the launch migrations (next section), then deploy a commit with a green CI run. | Production runs the new commit; **Project > Settings > Cron Jobs** in Vercel lists the eight crons in `vercel.json`, including `/api/cron/graph-delta-jobs` and `/api/cron/alerts` |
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

- **Dead jobs, last 7 days.** Counts per job kind (reminders cancelled with their booking are not counted) and a list of dead Outlook event and email jobs with **Retry**. Retry runs the job now with a full new set of attempts and is audited (`job.retry`). Fix the cause first, for example by asking the host to reconnect Outlook. Salesforce lead jobs are retried on Admin > Salesforce jobs.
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
```

All clean means: no dead jobs except cancelled reminders, every new Admin > Errors fingerprint understood or ticketed, every `sf_lead_create` job succeeded or explained, and every email job sent.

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
| 1. Page or rep | One rep or team has a problem | **Pause** on the rep's or team's row in Admin > Import (audited, `import.calendly.pause`). Point that rep's Salesforce link back to Calendly. | Calendly links keep working. Invitees who booked on a paused page can cancel but not reschedule, so the rep handles reschedules by hand. |
| 2. Application | A regression in the deployed code | Vercel **Instant Rollback** to the recorded previous production deployment. Once the fix is deployed, **Promote** it (Deployments > the deployment > Promote, or `vercel promote <deployment>`). | After an Instant Rollback, new production deployments build but receive no traffic until one is promoted. See the rules below. |
| 3. Data | Data loss or corruption | [Restore](#restore). | Emails, Outlook events and Salesforce writes already made cannot be undone. |
| 4. Full fallback | The launch must be reversed | **Pause everything** in Admin > Import, point every Salesforce user link back to Calendly, and tell the reps. | The n8n Calendly flows stay active throughout the launch, so Calendly keeps working. Bookings already made in BTC Scheduler stay valid, are not in Calendly, and must be honored. |

Rules for an application rollback:

- **Never roll back to a deployment built before 2026-11-12.** Those deployments have `APP_BASE_URL=https://btcbookings.vercel.app`, so every booking posted from `book.bigthinkcapital.com` fails with 403, and they ignore the keys in Admin > Settings. A deployment built before 2026-11-20 also ignores time off.
- **Keep launch-week migrations additive** (new tables, columns, functions and indexes; nothing dropped or renamed that older code reads), so an older deployment still runs on the current schema. The schema has been additive since 2026-10-23.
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
- `404` from n8n: the workflow **BTC Scheduler - SF Lead Create** is inactive or the webhook path changed (`N8N_LEAD_WEBHOOK_PATH`).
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
