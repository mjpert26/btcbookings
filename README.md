# BTC Scheduler

Big Think Capital's scheduling platform, replacing Calendly. Employees sign in with Microsoft 365, their Outlook calendars drive availability, and every booking is written to Outlook. Individual and team booking pages (round-robin and collective), time off that blocks a person on every page they host, English and Spanish variants, Salesforce Queue-driven team membership, Slack channel sync, and optional per booking page Salesforce Lead updates (Meeting Booked, like the Calendly flow) and Lead creation.

The approved design is in [`docs/PLAN.md`](docs/PLAN.md).

## Contents

- [Architecture](#architecture)
- [Local setup](#local-setup)
- [Environment variables](#environment-variables)
- [Microsoft Entra app registration](#microsoft-entra-app-registration)
- [Slack app](#slack-app)
- [Availability and time off](#availability-and-time-off)
- [Queue to booking page to Slack sync](#queue-to-booking-page-to-slack-sync)
- [Reminders and SMS](#reminders-and-sms)
- [Public home page](#public-home-page)
- [Salesforce and n8n](#salesforce-and-n8n)
- [Deploying to Vercel](#deploying-to-vercel)
- [Cron jobs](#cron-jobs)
- [Operations](#operations)
- [Internal app navigation](#internal-app-navigation)
- [REST API and MCP server](#rest-api-and-mcp-server)
- [Outbound webhooks](#outbound-webhooks)
- [Integration settings](#integration-settings)
- [Importing from Calendly](#importing-from-calendly)
- [Adding an admin](#adding-an-admin)
- [Error log](#error-log)
- [Audit log](#audit-log)
- [Partner page branding](#partner-page-branding)
- [Security notes](#security-notes)
- [Testing](#testing)
- [Continuous integration](#continuous-integration)
- [Project layout](#project-layout)
- [Future work](#future-work)

## Architecture

```
Browser ──> Next.js (Vercel) ──> Postgres (Supabase, schema "app", RLS on every table)
               │    ▲
               │    └── inbound, verified: Graph change notifications (clientState),
               │        queue snapshot / push (HMAC or bearer), n8n,
               │        text replies (Twilio signature or SendBlue secret)
               └──────> outbound via the jobs outbox: Microsoft Graph, Resend,
                        Twilio or SendBlue, Slack Web API,
                        n8n (Salesforce through the SF Token Broker)
```

| Concern | Approach |
|---|---|
| Sign-in | Entra ID OIDC, authorization code + PKCE, single tenant. Server-side sessions in `app.sessions`; the browser holds only an opaque httpOnly cookie. |
| Graph tokens | Encrypted with AES-256-GCM (`TOKEN_ENCRYPTION_KEYS`), bound to the user id. Refreshed under a row lock. Revoked consent marks the connection `broken`, shows a "Reconnect Outlook" banner, and removes the user from round-robin until they reconnect. |
| Data access | `withUser()` runs queries as the `app_user` role with the user's id in `request.jwt.claims`, so RLS applies. Webhooks, cron and the public booking engine use the owner connection through a small set of server modules. |
| Availability | Busy blocks cached from Outlook (`app.busy_blocks`), kept current by Graph subscriptions plus delta queries every 15 minutes. A live `getSchedule` check runs just before each booking. Time off (`app.time_off`) blocks a person like an Outlook busy event. |
| Double booking | A Postgres exclusion constraint on each host's booked time range (buffers included), plus an advisory lock and row locks while assigning within the booking transaction. |
| Background work | `app.jobs` outbox with retries, backoff and per-attempt logs (`app.job_attempts`). A Vercel Cron route drains it every minute, one job at a time in `run_at` order (`FOR UPDATE SKIP LOCKED`), and starts no job in the last 15 seconds of its time limit. Outlook delta syncs have their own per-minute worker, so a slow mailbox cannot hold up emails and calendar writes. |
| Salesforce | The app never calls Salesforce. It posts HMAC-signed requests to n8n, and n8n uses the existing SF Token Broker. A 2-minute n8n poller sends Queue membership snapshots back to the app. |
| i18n | `next-intl`. Locales are configured in `src/i18n/locales.ts`, with catalogs in `messages/`. |
| Branding | One theme file: `src/theme/brand.ts` (plus the matching CSS tokens in `src/app/globals.css`). |

## Local setup

Requirements: Node 22, pnpm 10, Postgres 16 with `btree_gist`, `citext` and `pgcrypto` (the Supabase CLI's local stack also works).

```bash
pnpm install
scripts/local-db.sh start            # Postgres 16 on 127.0.0.1:54329, prints DATABASE_URL
cp .env.example .env.local           # fill in values (see below)
pnpm db:migrate                      # applies supabase/migrations in order
pnpm seed                            # demo users, teams, booking pages, bookings
pnpm dev                             # http://localhost:3000
```

Sign-in needs a real Entra app registration (see below) with `http://localhost:3000/api/auth/callback` registered. Without one, the public booking pages still work against the seed data: try `/demo-mike/intro-call` and `/t/demo-sdr/funding-consultation`.

## Environment variables

Every variable is documented in [`.env.example`](.env.example). Summary:

Variables marked **yes** under "Admin > Settings" can also be set, replaced and removed by a global admin at **Admin > Settings** (`/admin/settings`), without a redeploy. A value set there overrides the Vercel value; removing it falls back to Vercel. All other variables are bootstrap configuration and can be changed only in Vercel. Details: [`docs/settings.md`](docs/settings.md).

| Variable | Required | Admin > Settings | Purpose |
|---|---|---|---|
| `APP_BASE_URL` | yes | no | Public base URL (production: `https://book.bigthinkcapital.com`); used for OAuth redirects, Graph notification URLs and email links |
| `APP_LEGACY_HOSTS` | no | no | Former hostnames, comma separated (production: `btcbookings.vercel.app`). Page requests (and `public/` files) on them redirect to `APP_BASE_URL`; API routes, webhooks, cron, `/mcp`, `.well-known` and `/_next` build assets keep answering there |
| `MCP_BASE_URL` | no | no | Public origin of the MCP server; defaults to `APP_BASE_URL`. Leave unset in production: `mcp.bigthinkcapital.com` is the BTC MCP Gateway, which fronts this server |
| `DATABASE_URL` | yes | no | Postgres connection (Supabase transaction pooler, port 6543, in production) |
| `DATABASE_POOL_MAX` | no | no | Connections per instance (default 5) |
| `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET` | yes | no | Entra app registration |
| `ALLOWED_EMAIL_DOMAINS` | no | no | Default `bigthinkcapital.com` |
| `ADMIN_EMAILS` | no | no | Emails promoted to admin at sign-in |
| `TOKEN_ENCRYPTION_KEYS`, `TOKEN_ENCRYPTION_ACTIVE_KID` | yes | no | AES-256-GCM key ring for secrets at rest, including the keys saved in Admin > Settings |
| `IP_HASH_SALT` | yes | no | Salt for hashed client IPs |
| `CRON_SECRET` | yes | no | Vercel Cron bearer secret |
| `TURNSTILE_SITE_KEY`, `TURNSTILE_SECRET_KEY` | optional | yes | Cloudflare Turnstile bot check on the public booking, reschedule and cancel forms and the home page email lookup. Without them the check is skipped and the forms rely on the same-origin check, rate limits and daily caps |
| `TURNSTILE_HOSTNAMES` | with Turnstile | no | Comma-separated frontend hostnames whose Turnstile tokens are accepted (production: `book.bigthinkcapital.com`). Defaults to the hostname of `APP_BASE_URL`; `localhost` and `127.0.0.1` are ignored in production. The widget in Cloudflare must list the same hostnames. Former hostnames (`APP_LEGACY_HOSTS`) do not belong here: their pages redirect, and form posts from them fail the same-origin check before Turnstile runs |
| `RESEND_API_KEY`, `EMAIL_FROM` | production | yes | Transactional email; without a key, emails are logged instead of sent |
| `SLACK_BOT_TOKEN`, `SLACK_ADMIN_NOTIFY_CHANNEL` | optional | yes | Slack channel sync, agent reminder direct messages, and the admin channel for sync notices and operations alerts (`/api/cron/alerts`; invite the bot to the channel) |
| `SLACK_BOOKINGS_CHANNEL`, `SLACK_HOST_DMS` | optional | yes | Booking notifications: a channel id that gets a post for every booking created, rescheduled, cancelled or reassigned, and `on` / `off` for Slack messages to hosts at those moments and 5 minutes before each meeting. Unset by default. Set them in Admin > Settings, not Vercel: an invalid Vercel value makes every request fail. See `docs/slack-setup.md` |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` | optional | yes | Twilio text reminders (recommended). When `TWILIO_ACCOUNT_SID` is set, every text goes through Twilio from `TWILIO_FROM_NUMBER` and SendBlue is not used. The auth token also verifies `X-Twilio-Signature` on replies posted to `/api/sms/twilio` (STOP / START). See `docs/reminders.md` |
| `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET` | optional | yes | SendBlue text reminders, used only while `TWILIO_ACCOUNT_SID` is not set. Texts go out only when the active provider has all its settings (SendBlue: these two, `SENDBLUE_FROM_NUMBER` and `SENDBLUE_WEBHOOK_SECRET`); otherwise they are held back and recorded in Admin > Errors |
| `SENDBLUE_FROM_NUMBER` | with SendBlue | yes | The only SendBlue line the app texts from (E.164). Texts are not sent without it; STOP / START replies received on other lines are ignored |
| `SENDBLUE_WEBHOOK_SECRET` | with SendBlue | yes | Secret you choose and set on the SendBlue receive webhook; SendBlue sends it in `sb-signing-secret` to `/api/sms/inbound` (STOP / START replies). Required before SendBlue sends any text |
| `N8N_BASE_URL`, `N8N_LEAD_WEBHOOK_PATH` | for SF | no | Where the app sends signed requests to n8n. Kept out of the app on purpose |
| `N8N_LEAD_ACTION_WEBHOOK_PATH` | no | no | Path of the n8n Lead Actions workflow (Lead owner change, rep no-show check and Task; default `/webhook/btc-scheduler/lead-action`). Kept out of the app like the other n8n URLs |
| `N8N_HEADSHOT_WEBHOOK_PATH` | no | no | Path of the n8n SF User Headshots workflow (daily photo sync and Admin > Users > Sync headshots now; default `/webhook/btc-scheduler/user-headshots`). Same base URL and signing secret as the other n8n workflows |
| `REP_NO_SHOW_MODE` | no | yes | `off`, `record` or `notify`. Rep no-show checks: `off` checks nothing, `record` stores results visible to admins and managers only, `notify` also messages the rep and the admin channel, writes a Salesforce Task and sends webhooks. Unset: `off`. See `docs/runbook.md` |
| `REP_NO_SHOW_SINCE` | when the mode is not `off` | yes | ISO instant. Meetings that ended before it are never checked; at most 24 hours in the past when saved. Without it the checks stay off |
| `REP_NO_SHOW_SF_TASK` | no | yes | `on` or `off`: whether `notify` mode writes the completed "BTC Scheduler: Rep No-Show" Task to the Lead. Unset: `on` |
| `SF_LEAD_OWNER_SYNC` | no | yes | `on` or `off`: global kill switch of the Lead owner change after a host swap (a page also needs its own setting). Unset: `off` |
| `SF_LEAD_ID_MATCH` | no | yes | `on` or `off`: whether API bookings with a Salesforce Lead Id send that Id to Lead Create. Unset: `off` |
| `N8N_LOOKUP_WEBHOOK_PATH` | no | no | Path of the n8n account-manager lookup used by the home page (default `/webhook/btc-scheduler/lookup`). Kept out of the app like the other n8n URLs |
| `N8N_LOOKUP_TOKEN` | for the home page lookup | yes | Bearer token (at least 32 characters) the app sends to the n8n account-manager lookup; must equal the value of the Header Auth credential "BTC Scheduler lookup token" in n8n. Without it the home page skips the lookup and offers the new-business page. See `docs/home-page.md` |
| `N8N_SIGNING_SECRET` | for SF | yes | Signs outbound requests to n8n (Salesforce leads, Sync now) |
| `SF_SYNC_SIGNING_SECRET`, `SF_QUEUE_PUSH_BEARER` | for SF | yes | Inbound queue snapshot and push authentication |
| `SF_LEAD_MAX_ATTEMPTS` | no | no | Attempts per Salesforce lead job (default and minimum 8; lower values are raised to 8). Retries wait 1, 5 and 30 minutes, then 2, 4, 8 and 12 hours, so 8 attempts span about 26.6 hours; each attempt above 8 adds 12 hours |
| `QUEUE_POLL_STALE_MINUTES` | no | no | Minutes without a queue snapshot before a team is flagged stale (default 10) |

Generate a 32-byte key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`.

## Microsoft Entra app registration

Step-by-step instructions: [`docs/entra-setup.md`](docs/entra-setup.md). In short: single-tenant Web app, redirect URI `<APP_BASE_URL>/api/auth/callback` for each environment, a client secret, delegated Graph permissions `openid profile email offline_access User.Read Calendars.ReadWrite OnlineMeetings.ReadWrite`, and tenant-wide admin consent (recommended).

## Slack app

Manifest: [`slack/manifest.yml`](slack/manifest.yml). Install steps, scopes and workspace settings: [`docs/slack-setup.md`](docs/slack-setup.md). New channel and user group links start in dry-run mode with mode `add only`, which never removes anyone; set the mode to `add and remove` for reps who leave the queue to be taken out. A Slack user group can be linked to one team only.

The same bot token posts operations alerts to `SLACK_ADMIN_NOTIFY_CHANNEL` and, when `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS` are set, booking notifications to a channel and to hosts (the in-app replacement for the n8n "Calendly — Notifications" flow, for bookings made in BTC Scheduler). Invite the bot to the private channels it posts to.

The manifest now includes `usergroups:read` and `usergroups:write` (for a team's linked Slack user group). An app installed before this change must be updated from the manifest and reinstalled before a user group link is turned live; channel sync keeps working without them. Without `SLACK_BOT_TOKEN`, Slack jobs succeed with a `slack_not_configured` result and change nothing.

## Availability and time off

Each person sets their hours at **Availability** (`/availability`): weekly hours in a time zone, date overrides, booking preferences (which Outlook statuses block time, a daily limit) and time off. Outlook busy time is always subtracted from these hours.

**Time off** blocks a person on every booking page they host: personal pages on any schedule, and team round-robin and collective pages. It works exactly like an Outlook busy event: a round-robin page offers the other hosts, a collective page has no times while a required host is off, and a booking request for a blocked time is refused at booking time like any other conflict.

- A block is either **All day** (a start date and an end date, from 00:00 on the first day to 24:00 on the last day) or a **time window** (start date and time to end date and time, which may cross midnight). Input is read in the person's time zone (their default schedule's zone, else their profile zone) and stored as UTC instants, so all-day blocks cover the whole local day on 23- and 25-hour DST days.
- An optional note (up to 200 characters) is visible to the person and to admins only. It never appears on public pages or in the audit log.
- Blocks cannot end in the past, last more than 366 days, or exceed 100 upcoming blocks per person. There is no edit: delete a block and add a new one. Deleting restores availability immediately.
- Existing bookings inside a new block are not cancelled or moved. After saving, the page lists the confirmed upcoming bookings inside the block (time and invitee name) so they can be rescheduled; the time-off list keeps showing them under each block.
- Admins add and delete time off for any active user at **Admin > Time off** (`/admin/time-off`, also linked from each row on **Admin > Users**). Managers can view that page read-only, without notes. Agents manage only their own.
- Time off is not written to Outlook. For time away that colleagues should also see in Outlook, agents block the time in Outlook instead (an event shown as Busy, Tentative or Out of office, the statuses that block time by default): the app reads it and blocks every page they host. See `docs/runbook.md` ("Blocking time (agents)").
- All-day Outlook events (out-of-office days, Rippling PTO) block the host's whole local day in their profile time zone (`users.timezone`). Requires migration `20261203170000_busy_blocks_all_day_local_midnight.sql`, which corrects all-day events cached before this change (FB-04, `docs/graph-notes.md`).
- Every add and delete is audited (`time_off.create`, `time_off.delete`, entity type `time_off`). Requires migration `20261120120000_time_off.sql`.

## Queue to booking page to Slack sync

When a rep leaves a partner's Salesforce Queue, the next snapshot (or push) pauses their team membership, which takes them off every booking page of that team at once, including pages with their own host list. Their upcoming bookings follow the team's removal policy (`reassign` queues a reassignment; `keep_bookings` keeps them and lists them for review), and Slack jobs remove them from the partner's linked channels and user group. Adding a rep to the queue reverses it; a reassignment job that has not run yet then leaves the booking with the rep. Reassignments do not change the Salesforce Lead owner. Manual members are never changed by the sync, and teams without a linked queue or Slack link (such as the teams imported from Calendly) get no sync or Slack work. Status per team: **Admin > Sync status** (`/admin/sync`). Details: [`docs/queue-slack-sync.md`](docs/queue-slack-sync.md).

## Reminders and SMS

Each booking page sets its own reminders in the editor (**Reminders** section):

- Merchant (invitee) reminders by email and/or text message at the chosen times. Default: email and text message at 1 day and 1 hour before, on every page (texts only to merchants who check the consent box).
- Agent (host) reminders by email, Slack direct message and/or text message, at 5, 15, 30, 60 minutes or 1 day before. Default: off.

Team pages show the partner (team) name in merchant emails, texts, agent reminders and the Outlook event. Text messages go through Twilio when `TWILIO_ACCOUNT_SID` is set, and through SendBlue otherwise. Merchants get texts only when they enter a phone number and check the consent box that the booking form shows on pages with text reminders; they can reply STOP to opt out and START to opt back in. Agents set their own number under **Availability > Booking preferences**. Turning a channel or reminder time off also stops reminders already scheduled for existing bookings. New pages start with merchant texts on, and migration `20261203180000_merchant_sms_default.sql` turned them on for existing pages. Otherwise text messages can be turned on only while the active provider has every required setting (Twilio: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`; SendBlue: `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`, `SENDBLUE_WEBHOOK_SECRET`). Until then the booking form shows no SMS consent checkbox, and texts on pages that already have SMS are held back (`sms_not_configured`, an `SmsNotConfiguredError` entry in Admin > Errors). Merchant texts carry the reschedule or cancel link but no Teams link or partner name, so they fit in two segments; Spanish texts drop the accents GSM-7 lacks. Setup, the webhook and the job keys: [`docs/reminders.md`](docs/reminders.md).

## Public home page

The public root (`/`) asks visitors for their email ("Already applied or already a customer?"), looks it up in Salesforce through n8n and opens the right booking page at once: the account manager's page for an open opportunity or open lead, the renewal page of the customer's renewal book (or a renewal rep's own page) for funded and renewal deals, and otherwise the new-business page. "New here?" opens the new-business page directly. The page is in English and Spanish. The routing is instant, like Calendly's routing form, so the destination shows whether an email is known in Salesforce and who the person's rep is; this was accepted for launch (see `docs/home-page.md`). The response contains only the page path. The endpoint is protected by a same-origin check, Turnstile, per-IP and per-email rate limits and a daily lookup cap.

Configure it at **Admin > Home page routing** (`/admin/home-routing`): the new-business page, the renewal page per book and a default, and the Salesforce owners that never count as an account manager. The same page can test an email. Requires migration `20261116120000_home_routing.sql`, the n8n workflow `n8n/account-manager-lookup.json` and `N8N_LOOKUP_TOKEN`. Every page involved must be active and its reps must have connected Outlook. Details: [`docs/home-page.md`](docs/home-page.md).

## Salesforce and n8n

- n8n workflows (Salesforce leads, Lead Actions with its Lead Contact Count sub-workflow, queue snapshot poller, home page account-manager lookup), with importable JSON in [`/n8n`](n8n): [`docs/n8n-workflows.md`](docs/n8n-workflows.md). All BTC Scheduler workflows live in the n8n folder "book.bigthinkcapital.com" in Mike Perticone's personal project.
- Salesforce changes for BTC to apply (Named Credential, optional Flow HTTP Callout, `QueueManagementController` change): [`docs/salesforce-changes.md`](docs/salesforce-changes.md). Nothing is deployed to Salesforce by this repository.
- Sending bookings to Salesforce is off by default and is enabled per booking page by an admin. "Lead source" is the ISO (`csbs__ISO__c`).
- **Lead handling** per booking page: *Update the invitee's Lead, or create one* (`match_or_create`, the default for new pages, like the Calendly flow), *Update the invitee's Lead only* (`update_only`) or *Always create a new Lead* (`create`, the original behavior, kept by pages configured before lead modes). Updates go through the shared n8n writer "Calendly — SF Meeting Booked (shared)" (status, Meeting Booked fields, owner, note and task), and reschedules update the Lead in every mode except `create`. Importing the lead workflow requires that writer to accept calls from it; see [`docs/n8n-workflows.md`](docs/n8n-workflows.md).
- **Admin > Lead routing (ISO)** (`/admin/salesforce/lead-routing`) lists every booking page with its Salesforce switch, lead handling, ISO and lead owner mode, counts pages without Salesforce settings (their bookings never reach Salesforce), and links to each page's Salesforce settings and to **Apply settings in bulk** (`/admin/salesforce/bulk`), which applies one set of settings to many pages after a preview (audited as `sf_settings.bulk_apply`).
- Partner pages can turn on, per page, a Skipped Converted log row in Salesforce, a Meeting Booked email to the partner and a duplicate check with the four partner duplicate notices; all are off by default and add no environment variables. Details: [`docs/partner-extras.md`](docs/partner-extras.md).
- **Host swap and Lead owner (2026-12-09).** Admins, and team admins on their team's pages, can change the host of a future booking. When the page's owner mode is `assigned_host`, the page's setting "Change the Salesforce Lead owner when the host changes" is on (off by default) and `SF_LEAD_OWNER_SYNC` is on, the Lead owner follows the new host through the Lead Actions workflow. **Re-sync Salesforce owner** (admins) repeats it for one booking and can override the "owned by someone else" guard with a reason. Admin > Users has **Salesforce user…** for people whose email differs between the systems.
- **Lead Id on API bookings.** `salesforceLeadId` on `POST /api/v1/bookings` is stored, can be looked up (`GET /api/v1/bookings?salesforceLeadId=`) and, while `SF_LEAD_ID_MATCH` is on, makes Lead Create update only that Lead (nothing is written when the Lead's email or phone does not match the invitee).
- **No-shows.** Hosts and admins mark merchant no-shows; a check 30 minutes after a meeting's end records a rep no-show when the rep owned the Lead and nothing changed (`REP_NO_SHOW_MODE`: `off`, `record`, `notify`). Admin > No-shows reports them, and Admin > Salesforce jobs retries the jobs behind them. Only admins can cancel a meeting after it has started.
- Jobs that call n8n (`sf_lead_create`, `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`, `sf_rep_no_show_task`) run on their own cron route, `/api/cron/salesforce-jobs`, behind two circuit breakers (five transient failures in a row pause that workflow's jobs for 5 minutes, without using attempts), so a slow n8n never delays confirmations. Details: [`docs/runbook.md`](docs/runbook.md) ("Launch APIs release").
- Lead jobs retry for about 26.6 hours (see `SF_LEAD_MAX_ATTEMPTS`), including on an n8n 401, so a secret mismatch fixed the same day loses no leads. **Admin > Salesforce jobs** retries one job or every failed job (spaced 10 seconds apart, at most 500 per run), and the Salesforce admin pages warn while the n8n signing secret or lead URL is missing. Details: [`docs/n8n-workflows.md`](docs/n8n-workflows.md).

## Deploying to Vercel

1. Create a Supabase project (BTC Org; production uses `us-west-2`). Functions run in the matching Vercel region, `pdx1`, set in `vercel.json`; keep the two together, because every request makes several database round trips. Under **Project > Connect**, copy the **Transaction pooler** connection string into `DATABASE_URL`.
2. Apply migrations: `DATABASE_URL=<pooler url> pnpm db:migrate` (or paste the files in `supabase/migrations/` into the SQL editor, in order).
3. Import the GitHub repository into Vercel (framework: Next.js). The Vercel team must be on **Pro** for per-minute cron jobs.
4. Set every environment variable for Production and Preview. Use a separate `APP_BASE_URL` and Entra redirect URI per environment; Preview needs a stable alias (see `docs/entra-setup.md`). The integration keys marked in the table above can instead be set after the first deploy at **Admin > Settings**.
5. Production must not sit behind Vercel deployment protection, or at least `/api/graph/*`, `/api/sync/*` and the public booking pages must be excluded. Graph cannot validate a protected webhook URL.
6. Optional but recommended: add a Vercel Firewall rate-limit rule for `/api/public/*`.
7. Deploy, sign in as an admin, and check **Admin** for connection health.

### Employee sign-in

The public root (`/`) is the visitor home page (see [Public home page](#public-home-page)); it does not describe internal features and has no sign-in link. Employees sign in at `<APP_BASE_URL>/login` with their Big Think Capital Microsoft 365 account; signed-in employees who open `/` are sent to their dashboard. The first sign-in creates their account automatically (any address in `ALLOWED_EMAIL_DOMAINS`) and connects their Outlook calendar. Grant tenant-wide admin consent for the Entra app so employees are not prompted for consent individually.

## Cron jobs

Defined in [`vercel.json`](vercel.json). Each route checks `Authorization: Bearer $CRON_SECRET`.

| Route | Schedule | Purpose |
|---|---|---|
| `/api/cron/jobs` | every minute | Drain the jobs outbox one job at a time in `run_at` order (Outlook event writes, email, Slack, SMS, webhooks); never runs Outlook delta syncs or the Salesforce lane jobs |
| `/api/cron/graph-delta-jobs` | every minute | Run Outlook delta sync jobs only, on their own worker |
| `/api/cron/salesforce-jobs` | every minute | Run the rep no-show sweep, then the jobs that call n8n (`sf_lead_create`, `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`, `sf_rep_no_show_task`) on their own worker, behind two circuit breakers |
| `/api/cron/graph-subscriptions` | every 6 hours | Renew Graph subscriptions expiring within 48 hours; create missing ones |
| `/api/cron/graph-delta` | every 15 minutes | Queue a delta sync for every healthy calendar connection, spread over the next 10 minutes, and re-queue the Outlook event write of confirmed future bookings that have no event and no open job |
| `/api/cron/reminders` | every 5 minutes | Safety net for reminders (email, SMS and Slack direct messages) |
| `/api/cron/queue-sync-health` | every 10 minutes | Flag teams whose queue snapshot is stale |
| `/api/cron/alerts` | every 10 minutes | Post new errors, dead jobs, broken Outlook connections, stalled calendar syncs and queue sync alerts to `SLACK_ADMIN_NOTIFY_CHANNEL`, each once; email reconnect links to reps whose connection broke and Outlook failure notices to hosts |
| `/api/cron/maintenance` | daily 04:17 UTC | Record the end of expired Sign in as sessions, purge expired sessions, OAuth state, codes and tokens, nonces, rate-limit windows, succeeded jobs (after 90 days; delta syncs after 7 days), old job attempts, old error log entries, and API request log entries, API idempotency keys and finished webhook deliveries older than 30 days |

The per-minute crons need the Vercel Pro plan. After a deploy that changes `vercel.json`, check **Project > Settings > Cron Jobs**.

## Operations

[`docs/runbook.md`](docs/runbook.md) covers the launch cutover, monitoring, offboarding, rollback, restore and incident procedures. In short:

- **Monitoring.** Operations alerts arrive in the admin Slack channel. The Admin overview counts dead jobs of the last 7 days and retries dead Outlook event and email jobs (audited as `job.retry`); a booking's page shows a failed Outlook change next to the host. Admin > Errors lists errors with their context.
- **Offboarding.** **Admin > Users > More actions > Deactivate…** ends the person's sessions and revokes their API keys and connected apps in the same audited transaction; their bookings must be reassigned. **Reactivate** restores the account, not the keys. Requires migration `20261202130000_user_offboarding.sql`.
- **Sign in as.** **Admin > Users > Sign in as** opens the app as an active agent or manager for up to 60 minutes, for support. Their Outlook, API keys, connected apps and admin-only pages and actions are blocked (a manager's read-only Audit log and Time off stay available); the person is not notified; every change is recorded in the audit log as "Admin Name as User Name". Requires migrations `20261203120000_impersonation.sql` and `20261203150000_impersonation_one_open_per_session.sql`. See [`docs/runbook.md`](docs/runbook.md) ("Sign in as (support)").
- **Rollback.** Pause a rep or team on Admin > Import, or use Vercel Instant Rollback and then Promote the fix. Never roll back to a deployment built before 2026-11-12, and keep migrations additive.
- **Migrations** are applied before the code deploys; the runbook explains how to apply the launch migrations without blocking bookings.

## Internal app navigation

- **Sidebar.** Every internal page has a left sidebar (below 1024 px, a drawer opened with the menu button in the top bar): Dashboard, Bookings, Booking pages, Availability and Teams ("My teams" for agents). Admins also get **Admin** (the overview) and the People, Booking flow, Connections and System groups; managers get Time off and Audit log under a plain "Admin" heading. The items come from `navFor(role)` in `src/lib/nav.ts`, which uses `src/lib/permissions.ts`. The sidebar only hides what a role cannot open; every page still checks access on the server.
- **Top bar.** The breadcrumb (for example "Admin / People / Users"), the quick search button and **Copy my link** (copies `<APP_BASE_URL>/<slug>`).
- **Quick search.** Ctrl+K (Cmd+K on macOS) or the search button. Results: Go to (the pages in your sidebar), People (admins only; opens Admin > Users for that person) and Booking pages (the pages on your Booking pages list; Enter opens the editor for admins and the page's card on the list for everyone else, Shift+Enter copies its public link). It reads `GET /api/search?q=` (signed-in users only, under row-level security, never cached).
- **Account menu** (bottom of the sidebar): your name and email, **View my booking page**, **API keys and apps** (admins only; Settings > Integrations, `/settings/integrations`) and **Sign out**. **Integrations** in the sidebar is Admin > Integrations.
- **Booking pages** (`/event-types`). Admins manage pages: cards that open the editor, **New booking page** and **Variants**. Everyone else sees cards with the page name, **Personal** or the team, duration, location, **Text reminders on** when merchant texts are on, the public link, **Copy link**, **View page** and, while the Spanish variant is on, **Copy Spanish link**.
- **Admin > Users.** Role filter chips (All, Agents, Managers, Admins, Needs attention) combine with the search. Each row has one visible action (Sign in as, or Reactivate for an inactive user) and a **More actions** menu with Add time off, the role changes and Deactivate….

No migration or environment variable is involved. Details: [`docs/internal-ui.md`](docs/internal-ui.md) ("Navigation").

## REST API and MCP server

AI assistants connect to the MCP server at `<APP_BASE_URL>/mcp`, usually through the BTC MCP Gateway (`https://mcp.bigthinkcapital.com/mcp`, system `btc_scheduler`), signing in with Microsoft through OAuth 2.1. Scripts use the REST API at `<APP_BASE_URL>/api/v1` with an API key. Both are for admins only and act as the signed-in admin. Besides bookings, pages, teams and users they cover changing a booking's host (MCP cannot assign anyway over a conflict), time off, merchant no-shows, clearing rep no-shows and looking up bookings by Salesforce Lead Id.

**Admins only.** Only admins can create API keys, connect apps (OAuth consent) or open **Settings > Integrations** (**API keys and apps** in the account menu); agents and managers do not get that menu item, the page sends them to the dashboard, and the consent screen tells them only admins can connect apps. Every REST API and MCP request made with a token whose user is not currently an active admin gets HTTP 403 with error code `admin_only`. The role is read on every request, so demoting an admin stops their keys and connected apps at once. No migration or environment variable is involved.

Every change is audited with its channel. Each authenticated request is recorded in `app.api_request_log` (caller, key or app, route, JSON-RPC methods, status and duration; never bodies) for 30 days. Admins manage their own API keys and connected apps, and see their recent requests, under **Settings > Integrations** (account menu > API keys and apps). Admins manage the allowed OAuth callback URLs and clients, and see all recent requests, under **Admin > Integrations**. For setup (including the gateway registration), the tool list and the endpoints, see [`docs/api-and-mcp.md`](docs/api-and-mcp.md).

## Outbound webhooks

Admins send signed booking events (`booking.created`, `booking.rescheduled`, `booking.cancelled`, `booking.reassigned`, and the no-show events `booking.no_show`, `booking.no_show_removed`, `booking.rep_no_show` and `booking.rep_no_show_cleared`, the last two only to endpoints that are not limited to one partner) to HTTPS endpoints from **Admin > Webhooks** (`/admin/webhooks`), optionally limited to one partner's pages. Deliveries go through the jobs outbox with retries, private addresses are refused, and imported Calendly bookings never produce events. No environment variables are needed. Receiver guide and signature check: [`docs/webhooks.md`](docs/webhooks.md).

## Integration settings

Global admins manage the keys for Resend, Twilio, SendBlue, Slack, Turnstile and the Salesforce / n8n shared secrets at **Admin > Settings** (`/admin/settings`), without Vercel access or a redeploy. A value set there overrides the Vercel variable of the same name and applies within 30 seconds; removing it falls back to Vercel. Secrets are encrypted with the app key ring and are write-only (only the last four characters of secrets of 16 or more characters are shown), every change is audited without the value, and each service has a test button that reaches only the signed-in admin. Bootstrap variables (database, encryption keys, Entra, cron, base URLs, admin and domain lists, n8n URLs) stay in Vercel; the page shows only whether each is set. Requires migrations `20261112120000_integration_settings.sql`, `20261113120000_twilio_settings.sql` (Twilio keys) and `20261116120000_home_routing.sql` (`N8N_LOOKUP_TOKEN`). Details: [`docs/settings.md`](docs/settings.md).

## Importing from Calendly

**Admin > Import** (`/admin/import`) copies the Calendly organization from a JSON snapshot built by `scripts/calendly-snapshot.py`. The runbook covers pulling the data, building the snapshot, the dry run, going live and keeping in sync: [`docs/calendly-import.md`](docs/calendly-import.md). In short:

- **Nothing changes in Calendly and nobody is notified.** Imported bookings never create outbox jobs (`jobs_skip_imported_bookings` trigger), and hosts cannot cancel them in the app.
- **Imported pages start inactive.** An admin takes them live per rep or per team on the same page; **Take everything live** skips pages without a host who has connected Outlook. During the launch, go live per rep, then per team (see `docs/runbook.md`). Until then, only admins can activate them (`event_types_guard_imported` trigger).
- **What is copied.** Members get their default Calendly schedule as working hours and are linked to their Microsoft account at first sign-in by email or user principal name. A sign-in that matches an imported account only by display name is held until an admin confirms it under **Admin > Users** (see [`docs/calendly-import.md`](docs/calendly-import.md)). Calendly team profiles become teams. Upcoming meetings hold the host's time, including buffers.
- **Re-runs are safe.** They apply Calendly cancellations, moves and reassignments. Older or apparently incomplete snapshots are refused.

## Adding an admin

Roles are global, one per person, and set at **Admin > Users**:

| Role | Bookings | Booking pages | Teams | Integrations, REST API and MCP |
|---|---|---|---|---|
| Agent (`user`) | Their own | Their own pages and every page of the teams where they are an active member or a team admin, read-only, with **Copy link** | Only the teams where they are an active member or a team admin; any other team is not found | No |
| Manager (`manager`) | All, read-only | All, read-only, with **Copy link**, grouped by team and owner | All, read-only | No |
| Admin (`admin`) | All | Create, edit, turn on or off and delete every page, for any active user or team | All; create teams, link queues and Slack, assign team admins | Yes |

Everyone manages their own availability and time off. While an admin is signed in as someone (**Sign in as**), that person's role applies. The rules are in `src/lib/permissions.ts` (capabilities and `canUseIntegrations()`) and `src/server/teams/access.ts` (team visibility); see also [`docs/api-and-mcp.md`](docs/api-and-mcp.md#roles) and [`docs/internal-ui.md`](docs/internal-ui.md). To make someone an admin, any of these works:

- Add the email to `ADMIN_EMAILS` in Vercel. It applies at that person's next sign-in.
- Insert into the seed table (applies at next sign-in): `insert into app.admin_seeds (email) values ('name@bigthinkcapital.com');`
- An existing admin uses **Admin > Users** to change the role (audited).

Team admins (manage one team's members and settings, but not its booking pages, Salesforce, Slack or queue links) are assigned on the team page.

Only admins create, edit, turn on or off and delete booking pages, personal and team pages alike (**Booking pages > New booking page** has an Owner picker for any active user or team). On **Booking pages**, agents (team admins included) see their own pages and the pages of the teams they see on **Teams**, and managers see every page; both get **Copy link** and **View page** and no editor links, and the editor URLs send them back to the list with a notice. Reps ask an admin for a new page or a change (`docs/runbook.md`, "Booking pages for reps"). The REST API and MCP page tools follow the same rule.

To remove someone's access, deactivate them at **Admin > Users** (or `PATCH /api/v1/users/{id}` with `{"isActive": false}`). See [Operations](#operations).

## Error log

Server errors from pages, route handlers, server actions, cron routes, the REST API, the MCP server and failed jobs are recorded in `app.error_log` and listed at **Admin > Errors** (`/admin/errors`, admins only). Repeats of the same error are grouped and counted. Messages, stacks and context are redacted before they are stored (tokens, cookies, email addresses, phone numbers and long digit runs). Admins resolve or reopen entries; both actions are audited. Resolved entries are purged after 90 days and all entries after 180 days.

Entries that need action during operations (for example `TurnstileConfigurationError`, `DailyCapReached`, `SmsNotConfiguredError`, `SlackUserNotFound` and `EntraAccountGone`) are explained in `docs/runbook.md` ("Monitoring"). New entries are also posted to the admin Slack channel.

Request errors are captured by the `onRequestError` hook in `src/instrumentation.ts`. Other modules record errors they handle with `logError(err, { source, route, method, context })` from `src/server/errors/log.ts`, which never throws. No environment variables are needed. Details: [`docs/error-log.md`](docs/error-log.md).

## Audit log

Settings changes and booking activity are recorded in `app.audit_log` with the actor, the channel (`web`, `api`, `mcp`, `sync`, `system`, `public`) and only the fields that changed. Every booking create, reschedule, cancel, reassign and flag writes exactly one `booking.*` entry, whichever path made it (public page, invitee link, host, REST, MCP, Outlook conflict, reassignment job). Agents see the history of the bookings in their name on the booking page; managers and admins see everything at **Admin > Audit log** (`/admin/audit`), which managers can open read-only. Changes an admin makes while signed in as someone (**Admin > Users > Sign in as**) read "Admin Name as User Name". Secrets are never stored; phone numbers and webhook URLs are masked. No new environment variables. Details: [`docs/audit-log.md`](docs/audit-log.md).

## Partner page branding

Admins and a team's team admins can customize the team's public pages at **Teams > {team} > Branding** (`/teams/{id}/branding`): display name, logo (PNG, JPEG or WebP up to 512 KB; no SVG), accent color (falls back to BTC blue below 4.5:1 contrast with white), heading, intro, and whether to show the partner logo, BTC logo, host photo, host name, meeting length and description. Logos are served from `/api/public/team-logo/{teamId}`. Changes are audited. No new environment variables. Details: [`docs/partner-branding.md`](docs/partner-branding.md).

## Security notes

- Public booking, reschedule, cancel and lookup requests must come from `APP_BASE_URL` (same-origin check), pass Turnstile when it is configured, and stay within per-IP and per-email rate limits. Per-email limits apply after Turnstile, so unverified requests cannot use up an email's allowance.
- Daily caps: 300 public bookings per page and 2000 overall per UTC day. They count completed bookings, not attempts, so refused requests cannot use them up. The home page lookup cap (1000 per day) counts lookups. Reaching a cap records a `DailyCapReached` entry in Admin > Errors once per day.
- `/robots.txt` disallows all crawling: booking pages are shared by link and manage links carry tokens.
- Sign-in returns only to safe same-origin paths (`safeReturnTo()`).
- The MCP endpoint rejects JSON-RPC batches (HTTP 400, error `-32600`).
- API keys expire within 365 days; there is no never-expiring key.
- Deactivating a user revokes their sessions, API keys and OAuth tokens at once.

## Testing

```bash
scripts/local-db.sh start
pnpm test:unit          # pure logic: slots, DST, round-robin, variants, crypto, payloads
pnpm test:integration   # real Postgres: RLS, booking races, sync, Slack, Salesforce outbox, Graph (mocked)
pnpm test:e2e           # Playwright booking flow (Chromium)
pnpm test:e2e:internal  # internal UI smoke tests against a running app (see docs/internal-ui.md)
pnpm typecheck && pnpm lint
```

Integration tests rebuild the `btc_scheduler_test` database from the migrations on every run. Set `TEST_DATABASE_URL` to use another database. Both e2e suites fail a test when the page logs a browser console error (`tests/e2e/fixtures.ts`); a test that expects one lists it with `test.use({ allowedConsoleErrors })`.

Coverage added for the launch includes the Entra sign-in routes (`tests/integration/auth-routes.test.ts`), the public booking routes (`public-booking-routes.test.ts`), the live Outlook check before booking and rescheduling (`booking-live-busy.test.ts`), the rescheduled email, Spanish manage flow and collective bookings (`booking-manage-flows.test.ts`), the n8n queue poller workflow (`tests/unit/n8n-queue-poller-workflow.test.ts`) and the job registry (`tests/unit/job-registry.test.ts`). A new job kind needs an entry in `src/server/jobs/kinds.ts`, a handler in `src/server/jobs/registry.ts` and an entry in `tests/unit/job-registry.test.ts`.

### Notes for contributors

- `app_user` has column-level SELECT on `app.bookings` (the encrypted manage token is excluded), so code running under `withUser()` must list columns explicitly; `select *` on `app.bookings` fails.
- Reserved first path segments (`t`, `b`, `api`, `login`, `dashboard`, ...) cannot be used as user slugs.
- The e2e suite seeds `btc_e2e_booking` and starts the app on port 3417 (`E2E_PORT` overrides).
- The internal UI e2e suite needs a running app and a database from `scripts/e2e-internal-db.sh` (seed: `tests/e2e/internal-seed.sql`).
- Admin and roster server actions delegate to `src/server/{sync,slack,salesforce}/admin.ts`, which authorize and audit; see `docs/internal-ui.md`.
- Read integration keys (Resend, SendBlue, Slack, Turnstile, n8n and Salesforce secrets) with `integrationSettings()` from `src/server/settings/integrations.ts`, never with `env()`: a value set in Admin > Settings overrides the environment. See `docs/settings.md`.

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request, with read-only repository access and no secrets:

1. **Typecheck, lint, unit and integration tests**: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` and `pnpm test:integration` against a `postgres:16` service on `127.0.0.1:54329` (trust authentication, UTF-8 with the `C.UTF-8` locale, matching the byte-order sorting of the local test cluster).
2. **Public booking end-to-end tests**, after the first job passes: installs Chromium and runs `pnpm test:e2e` against its own `postgres:16` service. Playwright traces are uploaded when it fails.

Vercel deploys on push whatever the result. Make both checks required on the production branch (branch protection), or agree that nothing is pushed without a green run. To reproduce locally: `scripts/local-db.sh start`, then `pnpm typecheck && pnpm lint && pnpm test:unit && pnpm test:integration && pnpm test:e2e`.

## Project layout

```
src/app/(public)        public booking pages (/{user}, /{user}/{event}, /t/{team}/{event}, /b/{token})
src/app/(app)           employee and admin UI
src/app/api             auth, Graph webhooks, sync endpoints, public API, cron
src/proxy.ts            lowercase page paths, <html lang> and sign-in return path headers
src/lib/nav.ts          sidebar, breadcrumb and quick search navigation per role
src/server/search.ts    quick search (GET /api/search): people for admins, booking pages per role
src/server/alerts       operations alerts cron, admin Slack alert and reconnect email jobs, dead job retry
src/server/auth         Entra OIDC, sessions, first-login provisioning, deactivation and token revocation
src/server/graph        Graph client, busy cache, subscriptions, delta, event writes
src/server/scheduling   pure slot engine, round-robin, variant resolution
src/server/booking      booking transaction, manage links, reassignment
src/server/time-off     time off: create, delete and list under RLS, overlapping bookings, engine ranges
src/server/sync         Salesforce Queue snapshot diffing, safety rail, run history and sync status
src/server/slack        Slack channel and user group sync, booking notifications, agent reminder direct messages
src/server/sms          Twilio and SendBlue clients, provider selection, SMS reminders, opt-outs
src/server/teams        partner page branding and logos
src/server/webhooks     outbound booking webhooks (dispatch, signed delivery, admin)
src/server/salesforce   Lead payload mapping, outbox handler, retry schedule, bulk settings, n8n readiness, Lead owner sync, rep no-show Task, circuit breakers, Lead Actions client
src/server/no-shows     merchant and rep no-shows: sweep, check job, decision rule, summaries, clear and keep
src/server/api          REST and MCP services, including host swap, time off and no-shows
src/server/email        Resend sending and templates
src/server/jobs         outbox, worker, job contracts
src/server/errors       error log: redaction, fingerprinting, logError(), admin queries
src/server/settings     Admin > Settings integration keys: resolver, admin functions, test buttons
src/server/home         public home page: Salesforce lookup through n8n, routing rules, destinations, Admin > Home page routing
supabase/migrations     schema and RLS
n8n/                    importable n8n workflows
docs/                   plan, setup guides, runbook
.github/workflows/      CI (typecheck, lint, unit, integration, public e2e)
```

## Future work

Not in v1: payments, Google Calendar, routing forms beyond the home page email lookup, pre-booking qualification, languages beyond English and Spanish (adding one is configuration plus a message catalog).
