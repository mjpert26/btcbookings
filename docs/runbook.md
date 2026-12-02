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

---

## Applying migrations that lock busy tables

Migrations run before the code deploys, while bookings are live. Plain `create index` holds a lock on `app.jobs` that blocks every booking transaction (each one inserts jobs) and the job worker for the whole build, and `alter table ... add column` on `app.calendar_connections` waits for, and then blocks, every reader of that table, including slot computation for public pages. For the launch migrations:

1. Before applying `20261202100000_jobs_worker_indexes.sql` and `20261202110000_ops_alerts.sql`, build their `app.jobs` indexes by hand without blocking writes. Run each statement on its own (not in a transaction). The migrations use `create index if not exists`, so they then skip them.

   ```sql
   create index concurrently if not exists jobs_running_lock_idx on app.jobs (locked_until) where status = 'running';
   create index concurrently if not exists jobs_delta_open_idx on app.jobs ((payload ->> 'userId'))
     where kind = 'graph_delta_sync' and status in ('pending', 'running', 'failed');
   create index concurrently if not exists jobs_dead_updated_idx on app.jobs (updated_at) where status = 'dead';
   ```

   If a concurrent build fails, it leaves an invalid index: drop it (`drop index concurrently app.<name>;`) and run the statement again.
2. Apply `20261202100000_jobs_worker_indexes.sql` and `20261202100100_audit_history_reschedule_lookup_reapply.sql` in the SQL editor, each followed by `insert into public.app_migrations (name) values ('<file name>');`. (`pnpm db:migrate` would go straight on to `20261202110000` without a lock timeout.)
3. Apply `20261202110000_ops_alerts.sql` at low traffic in the SQL editor, wrapped so that it gives up instead of queueing behind a long lock:

   ```sql
   begin;
   set local lock_timeout = '3s';
   -- contents of 20261202110000_ops_alerts.sql
   insert into public.app_migrations (name) values ('20261202110000_ops_alerts.sql');
   commit;
   ```

   If it fails with a lock timeout, nothing was applied: wait a minute and run it again.
4. Apply the remaining migrations with `pnpm db:migrate`, which skips the recorded files.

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
3. Bookings made while the user was broken are still in the database. Their `graph_event_upsert` jobs are `dead`. After reconnecting, requeue them:

```sql
update app.jobs set status = 'pending', run_at = now(), max_attempts = attempts + 8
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

**Symptoms.** Admin > Salesforce jobs shows `failed` or `dead` jobs. Bookings show "Lead: failed".

**Confirm.**

```sql
select j.id, j.status, j.attempts, j.last_error, b.invitee_email, b.created_at
from app.sf_lead_jobs j join app.bookings b on b.id = j.booking_id
where j.status in ('failed', 'dead') order by j.created_at desc;
```

**By error.**

- `401` from n8n: the signature failed. The app's `N8N_SIGNING_SECRET` (**Admin > Settings**, else Vercel) must equal `BTC_SCHEDULER_N8N_SIGNING_SECRET` (n8n), and the clocks must be within 5 minutes.
- `404` from n8n: the workflow **BTC Scheduler - SF Lead Create** is inactive or the webhook path changed (`N8N_LEAD_WEBHOOK_PATH`).
- `duplicate`: Salesforce duplicate rules or `DuplicateCheckHandler` matched an existing Lead. This is not retried. The booking stores the matched Lead ID when Salesforce returns one. Review the existing Lead. No retry is needed unless the rule was wrong.
- `REQUIRED_FIELD_MISSING` / `FIELD_CUSTOM_VALIDATION_EXCEPTION` / `INVALID_FIELD`: the event type's field mapping does not satisfy Lead validation. Fix it under **Admin > Event types > Salesforce**, then select **Retry**.
- Token errors inside n8n: check the **SF Token Broker** workflow (`7wen5ULQg7DBlCvC`) and the Redis cache key `sf:access_token`.

**Retry.** Use **Retry** in the admin UI (audited). Retries are idempotent: the booking ID is the idempotency key, and n8n skips bookings it already created a Lead for. The job of a booking that was rescheduled cannot be retried when the new booking has its own lead job ("This booking was rescheduled"); retry the new booking's job, which also takes over a first booking that never got its Lead.

A booking never fails because Salesforce is down. The lead job waits in the outbox and retries with exponential backoff up to `SF_LEAD_MAX_ATTEMPTS`.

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
