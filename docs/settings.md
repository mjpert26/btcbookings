# Admin > Settings: integration keys

Global admins can set, replace and remove the keys for third-party integrations at **Admin > Settings** (`/admin/settings`), without Vercel access or a redeploy. Bootstrap configuration stays in the Vercel environment.

## How values are resolved

For each managed key the app uses, in order:

1. the value set in Admin > Settings (table `app.integration_settings`),
2. the Vercel environment variable of the same name,
3. nothing (or the built-in default, for `EMAIL_FROM`).

Removing a value in the panel falls back to the Vercel value. Code reads these keys only through `integrationSettings()` in `src/server/settings/integrations.ts`, never through `env()`.

Each server instance caches the panel values for 30 seconds. A change made in the panel applies at once on the instance that handled it and within 30 seconds everywhere else.

Each read is bounded: a 1-second lock timeout, a 2-second statement timeout and a 2.5-second overall deadline that also covers the wait for a database connection. If a read fails or times out, the instance keeps using the values of its last successful read and tries again after 5 seconds. Only an instance that has not read the table yet falls back to the Vercel values. Warnings contain only an error code, never values.

A key counts as unavailable when it may be set in the panel but its value cannot be determined: the instance has not read the table yet, or the stored secret does not decrypt with the current key ring. An unavailable key uses its Vercel value. When Vercel has no value either, the app does not treat the key as deliberately not set:

- Email, text message and Slack jobs fail and are retried (`IntegrationSettingUnavailableError`) instead of finishing without sending.
- Turnstile verification fails closed with `settings_unavailable`, as it does when Cloudflare cannot be reached.
- The webhook and sync endpoints already refuse requests when their secret is missing.

## Managed keys

| Group | Key | Kind |
|---|---|---|
| Email (Resend) | `RESEND_API_KEY` | secret |
| Email (Resend) | `EMAIL_FROM` | plain |
| Text messages (Twilio) | `TWILIO_AUTH_TOKEN` | secret |
| Text messages (Twilio) | `TWILIO_ACCOUNT_SID`, `TWILIO_FROM_NUMBER` (E.164) | plain |
| Text messages (SendBlue) | `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_WEBHOOK_SECRET` | secret |
| Text messages (SendBlue) | `SENDBLUE_FROM_NUMBER` (E.164) | plain |
| Slack | `SLACK_BOT_TOKEN` | secret |
| Slack | `SLACK_ADMIN_NOTIFY_CHANNEL`, `SLACK_BOOKINGS_CHANNEL` (channel id), `SLACK_HOST_DMS` (`on` or `off`) | plain |
| Bot protection (Turnstile) | `TURNSTILE_SECRET_KEY` | secret |
| Bot protection (Turnstile) | `TURNSTILE_SITE_KEY` | plain |
| Salesforce and n8n | `N8N_SIGNING_SECRET`, `N8N_LOOKUP_TOKEN` (at least 32 characters), `SF_SYNC_SIGNING_SECRET`, `SF_QUEUE_PUSH_BEARER` | secret |
| Salesforce owner sync and no-shows | `REP_NO_SHOW_MODE` (`off`, `record`, `notify`), `REP_NO_SHOW_SINCE` (ISO instant), `REP_NO_SHOW_SF_TASK` (`on` or `off`), `SF_LEAD_OWNER_SYNC` (`on` or `off`), `SF_LEAD_ID_MATCH` (`on` or `off`) | plain |

Values are validated with the same rules `src/server/env.ts` applies to the variable (`integrationValueRules`), after trimming. Empty values, values longer than 4096 characters and values with line breaks or other control characters are refused. In production, Cloudflare's Turnstile test keys (site and secret keys that start with `1x`, `2x` or `3x` followed by zeros) are refused as well: they either let every request pass or block every booking.

These stay in Vercel and cannot be changed in the app: `DATABASE_URL`, `TOKEN_ENCRYPTION_KEYS`, `TOKEN_ENCRYPTION_ACTIVE_KID`, `ENTRA_*`, `CRON_SECRET`, `IP_HASH_SALT`, `APP_BASE_URL`, `MCP_BASE_URL`, `ADMIN_EMAILS`, `ALLOWED_EMAIL_DOMAINS`, `N8N_BASE_URL`, `N8N_LEAD_WEBHOOK_PATH`, `N8N_LEAD_ACTION_WEBHOOK_PATH` and `N8N_LOOKUP_WEBHOOK_PATH`. The n8n URLs are excluded on purpose: the app sends signed payloads and the lookup bearer token to them, so an editable URL would let anyone with admin access redirect those requests. The page lists these variables as Set or Missing, never with their values.

## Storage and access

- Secrets are encrypted with the app key ring (`encryptSecret`, AES-256-GCM) with the encryption context `integration_setting:<KEY>`, so a ciphertext copied to another key's row does not decrypt.
- For secrets of 16 characters or more, the last four characters (`last4`) are stored in clear for display and the audit log. For shorter secrets, `last4` is null and no characters are shown anywhere, because four characters would give away too much of the value. The same rule applies to Vercel values shown on the page.
- `app_user` can read `key`, `is_secret`, `value_plain`, `last4`, `updated_by` and `updated_at`, and can write `value_enc`, but can never read `value_enc`. Row-level security limits every read and write to global admins, and a write must name the acting admin in `updated_by`.
- Decryption happens only in the resolver, on the service connection.
- Check constraints allow only the managed key names and require `value_enc` for secrets and `value_plain` for plain keys.

Migrations: `supabase/migrations/20261112120000_integration_settings.sql`; `supabase/migrations/20261113120000_twilio_settings.sql` adds `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` and `TWILIO_FROM_NUMBER` to the allowed keys. Saving a Twilio key fails until it is applied. `supabase/migrations/20261116120000_home_routing.sql` adds `N8N_LOOKUP_TOKEN` (secret) and creates the home page routing table; saving `N8N_LOOKUP_TOKEN` fails until it is applied. `supabase/migrations/20261202150000_slack_booking_notices.sql` adds `SLACK_BOOKINGS_CHANNEL` and `SLACK_HOST_DMS`. `supabase/migrations/20261209120700_launch_settings_keys.sql` adds the five launch switches below; saving one fails until it is applied, so apply it before the release deploys. The key check lists every key, so a migration that adds keys must list all earlier ones too (`tests/unit/integration-settings.test.ts` compares the list with `MANAGED_KEYS`).

## Notes per key

### Slack settings

- `SLACK_ADMIN_NOTIFY_CHANNEL`: the channel for sync notices of linked channels that have no notice channel of their own, and for the operations alerts of the alerts cron (new errors, dead jobs, broken Outlook connections, stalled calendar syncs, queue sync alerts). Invite the bot to it.
- `SLACK_BOOKINGS_CHANNEL`: the channel id (`C...` or `G...`) that gets a post for every booking created, rescheduled, cancelled or reassigned in the app. Unset: no posts. Invite the bot to a private channel.
- `SLACK_HOST_DMS`: `on` sends hosts a Slack message for the same changes and 5 minutes before each meeting; `off` or unset sends none.

Set the two booking keys here rather than in Vercel. Like the Twilio keys, they have a strict format, and an invalid Vercel value (for example `SLACK_HOST_DMS=true` or a channel name) makes the environment check fail, so every request to the app fails until it is corrected; this page refuses invalid values instead. Setup and message content: `docs/slack-setup.md` (sections 9 and 10).

### Salesforce owner sync and no-shows

Five plain keys, one group, for features that write to Salesforce or judge reps. Each can be changed at any time without a deploy; a change applies within 30 seconds. Values are stored in lower case. All are unset at deploy, which means the values in the second column. Details, order of turning them on and what each one does and does not stop: `docs/runbook.md` ("Launch APIs release").

| Key | Values | Unset means | Notes |
|---|---|---|---|
| `REP_NO_SHOW_MODE` | `off`, `record`, `notify` | `off` | `record`: bookings are checked 30 minutes after their end and the results are visible to admins and managers only; nothing is sent. `notify`: rep no-shows are also messaged to the rep and the admin channel, written to Salesforce (when the Task key is on) and sent to webhook endpoints for all bookings |
| `REP_NO_SHOW_SINCE` | ISO date and time with a zone, for example `2026-12-10T03:00:00Z` | no check | Labelled "Check meetings that end after". Required before the mode can be `record` or `notify`, and while it is missing the effective mode is `off`. When saved it may be at most 24 hours in the past. The panel refuses to turn the mode on without it, and to remove it while the mode is on |
| `REP_NO_SHOW_SF_TASK` | `on`, `off` | `on` | In `notify` mode, whether the completed "BTC Scheduler: Rep No-Show" Task is added to the Lead |
| `SF_LEAD_OWNER_SYNC` | `on`, `off` | `off` | Global kill switch of the Lead owner change when an admin or team admin changes a meeting's host. A page also needs its own setting "Change the Salesforce Lead owner when the host changes". Turning it off stops these changes but not Lead Create, which still sets the owner on later lead jobs |
| `SF_LEAD_ID_MATCH` | `on`, `off` | `off` | Whether an API booking with a Salesforce Lead Id sends that Id to Lead Create. Turn on only after the updated Lead Create workflow passed its tests, and off before Lead Create is restored from a backup |

The code reads them through `launchSwitches()` (job handlers, cron routes and pages; it throws `IntegrationSettingUnavailableError` while Admin > Settings cannot be read yet, so a job retries instead of acting on a guess) and `launchSwitchesIn(db)` (inside an open transaction, for the service connection or an admin's transaction), both in `src/server/settings/switches.ts`.

### SMS settings

New booking pages start with merchant text reminders on (see `docs/reminders.md`). Otherwise, text reminders can be turned on in the event type editor only while the active provider has every setting it needs, and reminder texts are held back until it does:

- Twilio (used when `TWILIO_ACCOUNT_SID` is set): `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`.
- SendBlue (otherwise): `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`, `SENDBLUE_WEBHOOK_SECRET`.

The reply webhook secret is required so STOP replies are recorded. A held-back text finishes as `sms_not_configured` and records one `SmsNotConfiguredError` entry in Admin > Errors with the provider and the missing keys. Pages that already have SMS turned on keep it, so unrelated edits still save; their texts are held back until the provider is complete. See `docs/reminders.md`.

### Lookup token

`N8N_LOOKUP_TOKEN` is the bearer token the app sends to the n8n account-manager lookup used by the public home page. It must equal the value of the Header Auth credential **BTC Scheduler lookup token** in n8n (`Bearer <token>`). Without it, the home page skips the lookup and offers the new-business page. See `docs/home-page.md`.

## The page

Each group shows, per key: the source (**Set here**, **From Vercel**, **Default** or **Not set**), the last four characters of a secret or the full value of a plain key, who changed it and when, a form to set or replace it, and **Remove**. Secret fields are password fields and are cleared after a save. Secrets are never sent back to the browser.

On each page load the server tries to decrypt every saved secret on the service connection and reports only whether it worked. A saved secret that does not decrypt (for example after a key id was removed from `TOKEN_ENCRYPTION_KEYS`) is marked **Unreadable**, with the value the app uses instead (the Vercel value, or none). Set it again to fix it. **Not loaded** means the settings could not be read on that server just now.

Test buttons reach only the signed-in admin, or no one:

| Group | Test | What it does |
|---|---|---|
| Email | Send test email | Sends one email to the admin's own address. |
| Text messages (Twilio) | Send test text | Sends one text through the Twilio Messages API from `TWILIO_FROM_NUMBER` to the admin's own mobile number (Availability > Booking preferences). A number that replied STOP is not texted. |
| Text messages (SendBlue) | Send test text | The SendBlue client has no read-only request, so this sends one text to the admin's own mobile number (Availability > Booking preferences). A number that replied STOP is not texted. |
| Slack | Check token | Calls `auth.test`. Nothing is posted. |
| Turnstile | Check secret key | Calls `siteverify` with the secret and a dummy token. `invalid-input-secret` means the secret is wrong; `invalid-input-response` means the secret is valid. A secret that accepts the dummy token is a Cloudflare test key that lets every request pass, so the check fails. |

Set both Turnstile keys or neither. With only the secret, public forms cannot pass the check; with only the site key, the check is shown but not verified. The page warns when only one is in use, counting an unreadable secret as not set.

## Audit

Every change is written in the same transaction as the change, with entity type `integration_setting` and the key as entity id:

- `settings.update`: set or replace. `before` and `after` are `{ key, source, last4 }`.
- `settings.remove`: remove. `after` shows the source that applies now.
- `settings.test`: a test button was used. `after` is `{ service, ok }`.

`last4` is null for plain keys and for secrets shorter than 16 characters. Values are never written to the audit log.

## Rotating a key

1. Create the new key with the provider.
2. Set it in Admin > Settings and use the test button where there is one. Other server instances keep using the old value for up to 30 seconds.
3. For shared secrets (`N8N_SIGNING_SECRET`, `N8N_LOOKUP_TOKEN`, `SF_SYNC_SIGNING_SECRET`, `SF_QUEUE_PUSH_BEARER`, `SENDBLUE_WEBHOOK_SECRET`), update the other side (n8n, Salesforce or SendBlue) right after. Requests signed with the old value fail until both sides match, including on instances that still hold the old value. For `N8N_LOOKUP_TOKEN`, update the n8n Header Auth credential "BTC Scheduler lookup token" (value `Bearer <token>`) at the same time. A mismatch does not show an error to visitors: n8n rejects every lookup and the home page quietly routes every visitor as new (see `docs/home-page.md`).
4. Wait at least 30 seconds, then revoke the old key with the provider. If the old value is also in Vercel, remove or replace it there too: the app falls back to the Vercel value when the panel value is removed or cannot be read.

### Twilio auth token

`TWILIO_AUTH_TOKEN` both sends texts and verifies `X-Twilio-Signature` on `/api/sms/twilio`. Twilio signs webhooks with the primary auth token only, and promoting the secondary token replaces the old primary. Rotate at a quiet time:

1. Create the secondary auth token in the Twilio Console.
2. Set it as `TWILIO_AUTH_TOKEN` in Admin > Settings and run **Send test text** for Twilio (the secondary token is accepted for sending).
3. Wait 30 seconds so every instance uses the new token, then promote the secondary token in Twilio straight away.

Replies that arrive between saving and promoting fail with 401 and are not recorded (a STOP or START in that window is lost). Do not promote before saving: texts sent with the replaced token fail permanently (Twilio error 20003). If the old token is also in Vercel, replace it there too.

### Turnstile keys

The site key and the secret key belong to one Cloudflare widget and must match. Each is saved on its own, and every instance picks up a change within 30 seconds, so the order matters:

- **New secret for the same widget.** Only the secret changes. Save it, run the test button, and keep the old secret valid at Cloudflare for at least a minute if Cloudflare offers that. If the old secret stops working at once, verifications on instances that still hold it fail for up to 30 seconds.
- **Switch to a different widget.** Saving one key before the other makes public bookings, reschedules, cancellations and home page email lookups fail with `verification_failed` until both match everywhere. To switch without failures (assuming Vercel has no Turnstile keys; otherwise removing the panel value falls back to the Vercel secret):
  1. Remove `TURNSTILE_SECRET_KEY` and wait 30 seconds. Verification is now skipped everywhere.
  2. Replace `TURNSTILE_SITE_KEY` with the new widget's site key and wait 30 seconds. Every public page now shows the new widget.
  3. Set `TURNSTILE_SECRET_KEY` to the new widget's secret key and run the test button. Verification is on again within 30 seconds.

  Bot protection is off for about a minute. Alternatively, save both keys back to back at a quiet time and expect up to 30 seconds of failed verifications.

### Turnstile checks

The public forms send a Turnstile token with a fixed action: the booking form sends `book`, the reschedule form `reschedule`, the cancel form `cancel`, and the home page email form `lookup` (`src/components/public/Turnstile.tsx`). When `TURNSTILE_SECRET_KEY` is set, `verifyTurnstile()` (`src/server/http/turnstile.ts`) accepts a token only when Cloudflare's siteverify reports success, the token's action equals the form's action, and the token was issued on a hostname in `TURNSTILE_HOSTNAMES` (Vercel only; defaults to the hostname of `APP_BASE_URL`, and `localhost` and `127.0.0.1` are ignored in production). Tokens are single-use: a replayed token is refused (`timeout-or-duplicate`). Siteverify errors, non-2xx answers and timeouts (10 seconds) refuse the request.

Every refusal is logged as a console warning (`[turnstile] verification failed`) with its action and reason codes. Refusals caused by the visitor (no token, an invalid, expired or replayed token, or a token solved on another form, `action_mismatch`) stop there. Refusals that point at the deployment are also recorded in Admin > Errors as `TurnstileConfigurationError`, which the alerts cron posts to the admin Slack channel. One entry per route, action and code; hostname problems also list the accepted hostnames.

| Code | Meaning | Fix |
|---|---|---|
| `hostname_mismatch` | The token was issued on a hostname not in `TURNSTILE_HOSTNAMES`. | Add the hostname to `TURNSTILE_HOSTNAMES` (Vercel) and to the widget's hostname list in Cloudflare, or remove a wrong value. |
| `no_hostnames` | No usable hostname is configured (`localhost` and `127.0.0.1` do not count in production). | Set `TURNSTILE_HOSTNAMES`, or unset it to use the hostname of `APP_BASE_URL`. |
| `invalid-input-secret`, `missing-input-secret` | Cloudflare does not accept the secret key. | Set the widget's secret key here and run **Check secret key**. |
| `settings_unavailable` | The saved secret cannot be read and Vercel has none. | Set the secret again. |
| `site_key_missing` | The secret is set but the site key is not, so the forms send no token. | Set `TURNSTILE_SITE_KEY`, or remove the secret. |
| `turnstile_unreachable` | Siteverify timed out or answered with an error status. | Check Cloudflare's status; requests fail until it answers. |
| other codes | An unexpected siteverify answer. | Look the code up in Cloudflare's documentation. |

A site key from another widget than the secret cannot be told apart from a forged token (`invalid-input-response`), so it is logged as a visitor failure only, and **Check secret key** does not detect it either. If every form fails with `verification_failed` and Admin > Errors has nothing, check that both keys belong to the same widget.

Every hostname in `TURNSTILE_HOSTNAMES` must also be listed under Hostname management on the widget in the Cloudflare dashboard, or the widget does not issue tokens there.

## Code

- `src/server/settings/keys.ts`: key list, groups, validation, bootstrap list.
- `src/server/settings/integrations.ts`: resolver, cache, `turnstileSiteKey()` (the only setting public pages read).
- `src/server/settings/admin.ts`: list, set and remove (RLS, admin check, audit).
- `src/server/settings/checks.ts`: test buttons.
- `src/app/(app)/admin/(admin-only)/settings/page.tsx` and `src/app/(app)/admin/_actions/settings.ts`: page and server actions.
- Tests: `tests/unit/integration-settings.test.ts`, `tests/integration/integration-settings.test.ts`.
