# Reminders, SMS and partner names

This page covers booking reminders for merchants (invitees) and agents (hosts), text messages through Twilio or SendBlue, SMS opt-outs, and the partner name shown in notifications.

## Booking page settings

Each booking page has a **Reminders** section in the editor (`/event-types/<id>`).

| Setting | Column on `app.event_types` | Choices | Default |
|---|---|---|---|
| Merchant reminders | `merchant_reminder_channels` | Email, Text message (SMS) | Email and Text message (SMS) |
| Merchant reminder times | `reminder_offsets_min` | 1 week, 2 days, 1 day, 4 hours, 2 hours, 1 hour, 30 minutes, 15 minutes before | 1 day and 1 hour before |
| Agent reminders | `agent_reminder_channels` | Email, Slack direct message, Text message (SMS) | None |
| Agent reminder times | `agent_reminder_offsets_min` | 5, 15, 30, 60 minutes, 1 day before | 15 minutes before |

Merchant text reminders are on by default on every booking page (decided 2026-12-03). They go at the same times as the email reminders, and only to merchants who check the consent box on the booking form (see below). Agent reminders stay off until a channel is turned on.

- New pages start with Email and Text message for merchants on every create path: the editor (personal and team pages), the REST API and the MCP `create_booking_page` tool, and the Calendly import (`DEFAULT_MERCHANT_CHANNELS` in `src/lib/reminders.ts`). The column default is the same (`'{email,sms}'`). A Spanish variant copies its parent's channels. In the editor the creator can untick Text message before saving.
- Existing pages: migration `20261203180000_merchant_sms_default.sql` added `sms` to every page that did not have it, keeping its other channels (`{email}` became `{email,sms}`; a page with no merchant reminders, `{}`, became `{sms}`) and leaving `reminder_offsets_min` unchanged. It writes one summary audit entry (`event_type.update_reminders_bulk`, no actor, via `system`, with the number of pages changed) and changes nothing when run again. Apply it after the code that sets the default deploys, at low traffic or with `set local lock_timeout`, because changing the column default takes a brief `ACCESS EXCLUSIVE` lock on `app.event_types` (see "Applying migrations that lock busy tables" in `docs/runbook.md`). If it was applied first, run its `update` once more after the deploy (it is idempotent), because pages created in between by the old editor are saved as `{email}`. Check with `select count(*) from app.event_types where not ('sms' = any(merchant_reminder_channels))`, which should return 0.
- An admin can still turn merchant texts off for a page in the editor.

Reminder settings belong to each booking page row, like `reminder_offsets_min` always has; they are not an inheritable variant group. A Spanish variant copies the English page's reminder settings when it is created and can be changed on its own afterwards.

Changes to reminder settings are recorded in the audit log as `event_type.update_reminders`, with only the fields that changed. The migration that turned merchant texts on for every page wrote one `event_type.update_reminders_bulk` entry instead of one per page.

Changes also apply to bookings that already exist. Reminder jobs are created when the booking is made, but every handler reloads the booking's event type settings before sending and skips the job when its channel is no longer enabled (`channel_disabled`) or its time is no longer selected (`offset_disabled`). Turning a channel or time on does not add reminders to existing bookings; only new bookings get them.

## What is sent

| Audience | Channel | Content | Language |
|---|---|---|---|
| Merchant | Email | Existing reminder email, plus the partner name on team pages | Booking language (English or Spanish) |
| Merchant | SMS | Meeting name, date and time in the merchant's time zone, reschedule or cancel link, "Reply STOP to opt out". No partner name or Teams link (the manage page shows the join link), so a text fits in two GSM-7 segments. Spanish texts are written without the accents GSM-7 lacks (á, í, ó and ú become a, i, o and u; é, ñ and ü are kept), because those letters would switch the whole text to UCS-2 | Booking language |
| Agent | Email | Meeting time in the agent's time zone, partner, merchant name, email and phone, the merchant's answers, meeting link, booking link | English |
| Agent | Slack | The same details as a direct message from the BTC Scheduler Slack app | English |
| Agent | SMS | Meeting, merchant, partner, time, phone, meeting link, booking link | English |

Agent reminders go to every active host of the booking (one per host for collective pages). Merchant texts go to the phone number entered on the booking form, and only with consent (see below). Agent texts go to `app.user_settings.sms_phone` (E.164). Each agent sets it under **Availability > Booking preferences**, in the **Mobile number for text reminders** field; the number is normalized to E.164 when saved and the change is recorded in the audit log with the number masked. Hosts without a number are skipped.

## Merchant consent for text messages

On a page whose merchant reminders include text messages, and only while the SMS provider is ready (`smsChannelsAvailable()`: every required setting is present and readable), the public booking form shows an unchecked checkbox under the phone field ("Send me text message reminders about this meeting at this number.") with a disclosure: consent is optional and not required to book, texts are automated reminders for this meeting, message and data rates may apply, and replying STOP opts out. Both are shown in English and Spanish.

- Checking the box and entering a phone number stores the time in `app.bookings.sms_consent_at`. Without a phone number nothing is stored.
- A reschedule copies `sms_consent_at` to the new booking.
- Bookings made through the REST API or the MCP `schedule_meeting` tool record consent only when the caller sends `invitee.smsConsent: true`, which it must do only when the invitee agreed.
- Merchant `sms_send` jobs are created only for bookings with consent, so a booking without consent gets its email reminders and no text jobs. The job also checks consent again before sending and skips bookings without it (`no_consent`). Bookings made before consent was recorded, including all imported bookings, have no consent and get no merchant texts.

## Scheduling and cancellation

Reminder jobs are created in the same transaction as the booking (`src/server/booking/side-effects.ts`), one job per booking, channel, recipient and offset. Merchant text jobs are created only when the booking has SMS consent:

| Job kind | Idempotency key |
|---|---|
| `email_send` (merchant) | `<bookingId>:reminder:<offset>` |
| `email_send` (agent, template `host_booking_reminder`) | `<bookingId>:host_reminder:<userId>:<offset>` |
| `sms_send` (merchant) | `<bookingId>:sms:invitee:<offset>` |
| `sms_send` (agent) | `<bookingId>:sms:<userId>:<offset>` |
| `slack_dm_send` | `<bookingId>:slack_dm:<userId>:<offset>` |

Agent reminder keys do not include an assignment counter. When a host is removed from a booking, their pending reminders are marked dead with `last_error = 'host removed'`. If the same host is assigned to the booking again (for example a round-robin booking reassigned A to B and back to A), those rows are reset to pending with the new send time instead of being inserted again. Rows that are dead for any other reason (a cancelled booking, `booking cancelled`, or failed sends) are never revived.

- Offsets whose send time has already passed are skipped.
- Cancelling (by the merchant or a host) marks every pending reminder job for the booking as dead. Rescheduling does the same for the old booking and creates new reminders for the new booking.
- Reassigning a round-robin booking to another host moves the agent reminders to the new host. Removing a host from a collective booking cancels that host's reminders.
- A manual host change (Change host on the booking page, REST or MCP) does the same: the removed host's pending reminders end dead with `host removed` and the new host's are created. Merchant reminders are unchanged, because they load the current host when they are sent.
- An Outlook change that cancels the booking (conflict policy `auto_cancel`) also cancels its pending reminders. This applies only before the meeting starts: deleting or moving the Outlook event of a meeting that has started no longer cancels or flags the booking.
- Every handler reloads the booking before sending and skips cancelled bookings, meetings that already started, starts that moved later (`start_moved`), hosts that are no longer assigned, and channels or times that were turned off.
- Messages to a host who has been deactivated (Admin > Users) are skipped (`host_inactive`): reminder emails, texts and Slack messages, booking notice emails and Slack booking notices. Deactivation does not move their bookings; until an admin reassigns them, the merchant still gets their reminders.
- A reminder that runs late is dropped as `stale` once it is more than half its offset, or 10 minutes if that is longer, past its send time: 12 hours for a 1 day reminder, 30 minutes for a 1 hour reminder. A backlog or a long retry therefore does not deliver several reminders at once or a "1 day" reminder minutes before the meeting.
- Agent email and Slack reminders state the time actually left ("starts in 35 minutes") when they run more than 10 minutes late.
- Merchant reminder emails reply to the booking's current primary host, and only while that host is an active user; agent reminder emails reply to the merchant (`docs/PLAN.md`, section 4.3).
- Imported (Calendly) bookings never produce reminder jobs: every job carries `payload.bookingId`, and the `jobs_skip_imported_bookings` trigger drops it.

The main worker (`/api/cron/jobs`) sends reminders. `/api/cron/reminders` is a safety net that drains every `email_send`, `sms_send` and `slack_dm_send` job, so it also sends confirmation, reschedule, cancellation and host notice emails that are due.

## Text message provider

Texts go through **Twilio** when `TWILIO_ACCOUNT_SID` is set, and through **SendBlue** otherwise (`smsProvider()` in `src/server/sms/readiness.ts`). Once the Twilio Account SID is set, SendBlue is never used, even while Twilio's other settings are missing. Both providers send only from their configured sending number, and replies to either provider update the same opt-out list.

**Provider readiness** (`smsReadiness()` in `src/server/sms/readiness.ts`). Texts go out only when the active provider has every required setting, including what verifies its reply webhook, so that STOP replies are recorded:

- Twilio: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`.
- SendBlue: `SENDBLUE_API_KEY`, `SENDBLUE_API_SECRET`, `SENDBLUE_FROM_NUMBER`, `SENDBLUE_WEBHOOK_SECRET`.

While the provider is not ready:

- the event type editor does not let anyone turn on a text message channel (merchant or agent), and the server refuses a save that would turn one on. Channels already saved stay on, so unrelated edits still save. A new page counts the default channels as saved, so it is created with merchant texts on; agent texts still cannot be turned on;
- the public booking form does not show the SMS consent checkbox;
- reminder texts (merchant and agent) are held back: the job finishes with `result.skipped = "sms_not_configured"` (with the provider and the missing settings) and records one `SmsNotConfiguredError` entry (route `sms_send`) in Admin > Errors. A setting that cannot be read makes the job retry instead.

Any of these settings can be set in Admin > Settings or in Vercel.

Twilio is the recommended provider. SendBlue holds back links until the recipient has replied, and every merchant reminder carries the booking's manage link.

## Twilio setup

1. In the Twilio Console, buy a toll-free number with SMS capability and complete **toll-free verification** for it (Messaging > Regulatory Compliance > Toll-Free Verification). Until Twilio approves the verification, the number cannot text US and Canadian numbers. The use case is appointment reminders; the opt-in is the optional consent checkbox on the booking form (`booking.smsConsent` and `booking.smsDisclosure` in `messages/en.json`), and every merchant text ends with "Reply STOP to opt out". Prepared answers for the verification form: `docs/twilio-toll-free-verification.md`.
2. On the number's configuration page, set **A message comes in** to Webhook, `POST`, `<APP_BASE_URL>/api/sms/twilio` (production: `https://book.bigthinkcapital.com/api/sms/twilio`). If the number is in a Messaging Service's sender pool, incoming messages follow that service's integration setting instead of the number's webhook, so STOP and START replies never reach the app. Remove the number from the sender pool (Messaging > Services > the service > Senders). The app sends from the number directly, not through a Messaging Service.
3. At **Admin > Settings > Text messages (Twilio)**, set `TWILIO_AUTH_TOKEN` (32 characters, Console > Account Info) and `TWILIO_FROM_NUMBER` (the toll-free number in E.164, for example `+18885551234`) first, and `TWILIO_ACCOUNT_SID` (starts with `AC`) last. Saving the Account SID switches every text to Twilio at once; while the auth token or sending number is missing, texts are held back (`sms_not_configured`) and not retried. The keys can also be set in Vercel (all three in one deployment). The settings need migration `20261113120000_twilio_settings.sql`. Then press **Send test text**, which texts only your own number from Availability > Booking preferences.
4. Reply STOP to the test text and press **Send test text** again. It should answer "Your number ***-NNNN replied STOP. Text START to the sending number, then try again.", which shows the reply reached `/api/sms/twilio` and was recorded. Then reply START and press **Send test text** once more; the test text is sent again.

Production (configured 2026-12-03):

- Sending number: +1 888-718-3826, an existing toll-free number on the company Twilio account. Its toll-free verification was approved on 2023-07-11 under the business name Big Think Capital, so no new verification was needed. It was previously used by a retired CRM. Its incoming-message webhook now points to `https://book.bigthinkcapital.com/api/sms/twilio`, and it was removed from the "Default Messaging Service for Conversations" sender pool.
- Verified on 2026-12-03 with Send test text: the text was delivered, a STOP reply was recorded in `app.sms_opt_outs`, and START removed it. The carrier network also answers STOP and START itself on toll-free numbers ("NETWORK MSG"), so opt-outs are enforced even if a reply did not reach the app.
- Open item: that verification describes the number's earlier use. Update its use case and sample messages to the appointment reminder wording in `docs/twilio-toll-free-verification.md` so that they match what is sent.

How it works:

- The client (`src/server/sms/twilio.ts`) calls `POST https://api.twilio.com/2010-04-01/Accounts/{AccountSid}/Messages.json` with basic authentication and the form fields `To`, `From` and `Body`. Requests time out after 15 seconds. HTTP 429 and error 20429 retry later; 5xx responses, timeouts and network failures retry with the worker's backoff; other 4xx responses (for example 21211 invalid number, 21610 recipient replied STOP, 20003 wrong credentials) and messages created as `failed` fail the job without retrying. Error messages contain only the HTTP status and Twilio error code.
- The webhook (`src/app/api/sms/twilio/route.ts`, `src/server/sms/twilio-inbound.ts`) verifies the `X-Twilio-Signature` header with the auth token: HMAC-SHA1 over the request URL followed by the sorted form parameters. Twilio signs the URL configured on the number, so the route accepts a signature for the URL as received or for the same path on `APP_BASE_URL`, each with or without an explicit default port (`:443`). Without the auth token it answers 503; with a wrong signature, 401.
- Replies are matched like SendBlue replies (stop and start keywords below). Twilio's Advanced Opt-Out field `OptOutType` (`STOP`, `START`) is honoured too. Replies to another number than `TWILIO_FROM_NUMBER` are ignored. The webhook answers with an empty TwiML response, so the app never replies; Twilio answers STOP and HELP itself and refuses later sends to a number that replied STOP (error 21610).
- Twilio has no idempotency key either, so a send that times out after Twilio accepted it can be delivered twice when the job retries.

## SendBlue setup

1. In the SendBlue dashboard, create an API key. Set `SENDBLUE_API_KEY` (key ID) and `SENDBLUE_API_SECRET` (secret key) at **Admin > Settings** (Text messages), or in Vercel. A value set in Admin > Settings overrides Vercel and needs no redeploy; **Send test text** sends one text to your own number from Availability > Booking preferences (see `docs/settings.md`).
2. Set `SENDBLUE_FROM_NUMBER` to the line the scheduler texts from, in E.164. It is required: without it, texts are logged instead of sent, because SendBlue would otherwise pick any line on the account. Replies are read only from this line (step 3).
3. Choose a signing secret of at least 16 random characters (for example from a password manager). In the SendBlue dashboard (**Developer > Webhooks**), **add** a receive webhook with the URL `<APP_BASE_URL>/api/sms/inbound` and that secret, limited to the sending line if the form offers it. Add it next to any existing receive webhooks; do not replace them (through the API, `POST /api/account/webhooks` appends, `PUT` replaces the whole list). Set the same secret as `SENDBLUE_WEBHOOK_SECRET`. SendBlue sends it in the `sb-signing-secret` header (SendBlue docs, "Security"); requests without a matching header get HTTP 401, and the route returns 503 until the secret is configured.
4. Receive webhooks can cover every line on the SendBlue account. The app acts only on replies whose receiving line (`sendblue_number`, else `to_number`) is `SENDBLUE_FROM_NUMBER`; replies on other lines get `200` with `ignored_other_line`. A reply without a receiving line is still acted on.

`SENDBLUE_FROM_NUMBER` and `SENDBLUE_WEBHOOK_SECRET` can also be set at **Admin > Settings**.

Without the provider's credentials, sending number or webhook secret, text jobs are held back as described under "Provider readiness".

The client (`src/server/sms/sendblue.ts`) calls `POST https://api.sendblue.com/api/send-message` with the `sb-api-key-id` and `sb-api-secret-key` headers. Each request times out after 15 seconds (Slack Web API calls use the same limit), so a stalled request fails and is retried with backoff instead of the 60 second function being stopped while the job is running. Rate limits (HTTP 429 and line capacity declines) are retried later; validation errors, blacklisted numbers and `ERROR` or `DECLINED` statuses fail the job without retrying. SendBlue has no idempotency key, so a send that times out after SendBlue accepted it can be delivered twice when the job retries.

## Phone numbers and opt-outs

- Numbers are normalized to E.164 before sending. Numbers without a country code are treated as US numbers. Invalid numbers are skipped (`invalid_phone`).
- Stop keywords are STOP, STOPALL, UNSUBSCRIBE, CANCEL, END, QUIT, REVOKE, OPT OUT (or OPTOUT), and the Spanish ALTO, PARAR, BAJA, CANCELAR and DETENER. Case, accents and punctuation are ignored. A reply adds the number to `app.sms_opt_outs` when:
  - it is only a stop keyword (`STOP`, `Opt-out`, `stop all`),
  - it contains STOP, STOPALL, UNSUBSCRIBE, REVOKE or OPT OUT as a whole word (`Please stop texting me`), or
  - it has at most 6 words and its first or last word is a stop keyword (`cancel please`, `dar de baja`).

  This follows the FCC revocation rule (47 CFR 64.1200(a)(10)) and errs towards opting out: a reply such as `Please stop by at 3` also opts out, and the merchant can reply START to receive texts again.
- A reply of exactly START, UNSTOP, SUBSCRIBE or OPTIN removes the number. A webhook payload with `opted_out: true` is also recorded. Other replies are ignored.
- No text is sent to a number on the opt-out list, for merchants or agents.
- SendBlue also detects opt-out replies itself (stop, unsubscribe, cancel, opt out, revoke, end, quit; start opts back in) and declines later sends to that number with `error_key` `OPTED_OUT` (SendBlue docs, "Security"). The app's own list does not depend on that: it skips the number before calling SendBlue, and a declined send fails the job without retrying.
- Admins can read the opt-out list; only the service role writes it.
- Message text and full phone numbers are never logged. Job logs show a redacted number such as `+1******0142`.

## Slack direct messages

Agent Slack reminders use the existing bot token (`SLACK_BOT_TOKEN`) and the `chat:write` and `users:read.email` scopes. The host's Slack user is found by email and cached in `app.slack_identities`. The manifest enables the app's read-only Messages tab, which is where the reminders appear. Without a bot token, Slack reminder jobs complete as skipped. Hosts without a Slack account are skipped (`no_slack_account`) and recorded once per host in Admin > Errors as `SlackUserNotFound`, so the email can be fixed.

With `SLACK_HOST_DMS` on (Admin > Settings), every host also gets a Slack message 5 minutes before each meeting, on every page; a page with its own Slack agent reminder at 5 minutes sends one message, not two. See `docs/slack-setup.md` (section 10).

## Partner name

For booking pages that belong to a team (a partner or ISO), the partner name appears in:

- merchant confirmation, reschedule, cancellation and reminder emails (a "Partner" row; "Socio comercial" in Spanish),
- agent text messages (merchant texts leave it out to stay within two segments),
- agent reminder emails and Slack messages,
- the Outlook event subject (`<page name> (<partner>): <merchant>`) and body.

The Outlook event body is written in the booking's language (`calendarEvent` in `messages/en.json` and `messages/es.json`) and names Big Think Capital. The host's event and the invitee's invitation share it, so hosts see Spanish labels on Spanish bookings.

The name comes from `partnerDisplayName()` in `src/server/email/partner.ts`, which returns the team name. It accepts an optional configured display name, which takes precedence when it is not empty. Individual (non-team) pages show no partner.
