# Partner extras

Per-page options for partner (ISO) booking pages. They reproduce three behaviors of the Calendly lead flows:

| Option | Column (`app.event_type_sf_settings`) | Calendly origin |
|---|---|---|
| **Log skipped converted Leads in Salesforce** | `log_skipped_converted` | Renaissance Growth flow, node "Log Skipped Submission" |
| **Email the partner when a new Lead is created** (Meeting Booked) | `partner_notify_lead_created` | Partner ISOs flow, node "Email Pono - Meeting Booked" |
| **Check for duplicates and email the partner** | `partner_duplicate_check` | Klendify flow, the four duplicate notices |
| Partner recipients, BCC, Reply-To | `partner_email_to`, `partner_email_bcc`, `partner_email_reply_to` | The legacy Outlook nodes' To, BCC and Reply-To |

Everything is **off by default** and changes nothing until an admin turns an option on for a page. The options live on the page's Salesforce settings (Admin > event type > Salesforce settings, section **Partner extras**) and in **Apply Salesforce settings in bulk**. They follow the rest of the Salesforce settings, with one exception: **Replace existing settings** in bulk keeps each page's own partner extras unless the bulk settings turn them on (the Skipped Converted log on its own; the two partner emails and the recipients as one group), because recipients differ per partner. A language variant inherits them from its parent unless it overrides the Salesforce settings, every change is audited (`sf_settings.update` with the changed fields, `sf_settings.bulk_apply` with the template), and only admins can read or change them (row level security). The audit log, which managers can also read (Admin > Audit, `GET /api/v1/audit` and the MCP tool `list_audit_log`), stores the partner addresses masked to their first character and domain (`p***@example.com`); a change of address is still recorded. They work on team pages and individual pages alike.

Migration: `supabase/migrations/20261202180000_sf_partner_extras.sql`. Code: `src/server/salesforce/partner-extras.ts` (decision), `src/server/salesforce/jobs.ts` (outcome and enqueue), `src/server/email/partner-jobs.ts` (the `partner_email` job), `src/server/email/templates/partner-notices.ts` (templates) and `n8n/sf-lead-create.json` (duplicate check and Skipped Converted row). The n8n side is described in [`docs/n8n-workflows.md`](n8n-workflows.md).

The public booking engine, the public pages, the REST API and MCP never read or return these fields.

## Settings and validation

| Field | Rule |
|---|---|
| Partner recipients (To) | 0 to 5 addresses, one per line in the form. At least 1 when either email option is on. |
| BCC | 0 to 3 addresses, separated by commas. An address already in To is dropped from BCC. |
| Reply-To | One address or empty. Empty means replies go to the `EMAIL_FROM` mailbox. |
| Email the partner when a new Lead is created | Never sent with "Update the invitee's Lead only", which never creates a Lead; the form shows a hint in that mode. The switch stays enabled there so the option can be turned off (while it is on, recipients are required). |
| Log skipped converted Leads | Requires the page's Lead source (ISO), because the log row records it. Stored but not used with "Always create a new Lead" (that mode never skips a converted Lead); there the switch is disabled and the ISO is not required, so clearing the ISO never blocks a save. Switching back to another mode with the option on requires the ISO again. |

Addresses are trimmed, lowercased and deduplicated. The database enforces the same limits with check constraints (`app.is_email_list()`: lowercase, at most 254 characters, one `@` and a dot in the domain), so a direct write cannot store an invalid list or turn an email option on without recipients. Recipient fields are always shown, so their values survive turning an option off.

Recipients are per page and are not hard-coded anywhere. Examples from the legacy flows: the Pono page sent to `mike@ponocapitalgroup.com` with a BTC mailbox in BCC and Reply-To; the Klendify pages sent to `btc@klendify.com`.

## How it works

1. The lead payload carries three options (`buildLeadPayload`): `options.logSkippedConverted` (the flag, off in `create` mode) and `options.partnerDuplicateCheck` (the flag, off for reschedule jobs), both always sent as booleans, and `options.partnerProtectLeadId` (reschedule jobs only, otherwise `null`; see Recent Lead protection below).
2. With the duplicate check on, n8n looks up the invitee **before any Salesforce write**, in every lead mode, and returns the result as `partnerCheck` with the usual response. A transient lookup failure answers `error`, `retryable: true` (HTTP 503) before anything is written, so the app retries the whole request.
3. The app records the lead outcome (`created`/`existing`, `updated`, `skipped` or `duplicate`) and, **in the same transaction**, enqueues one `partner_email` job per email the page's options and the outcome call for (`decidePartnerEmails`). Jobs are keyed `partner_email:<bookingId>:<family>` (`lead_created` or `duplicate`), so an outcome that is recorded again (for example an admin retry that n8n answers from Redis) sends nothing twice.
4. The `partner_email` job (default 8 attempts, standard backoff) reads the page's options, recipients and the booking fresh, renders the template and sends it through Resend. A failed send never blocks or undoes the Lead.

### Decision table

Checked in this order:

1. The booking was cancelled (before the send, or while n8n was working): no email (`booking_cancelled`). For a booking that was rescheduled meanwhile, the newest booking of the reschedule chain counts: rescheduled and then cancelled is cancelled.
2. A reschedule job: no email (`reschedule`). The partner was notified at the first booking. A reschedule job that takes over the intent of an original booking that never got its Lead is sent as a first booking and is not a reschedule here.
3. **Meeting Booked**: sent for `created` and `existing` only. Otherwise `no_new_lead`.
4. **Duplicate notice**, by `partnerCheck.kind` and the outcome:

| `partnerCheck.kind` | created / existing | updated | skipped | duplicate |
|---|---|---|---|---|
| missing | skip `no_partner_check` | skip | skip | skip |
| `none` | skip `no_match` | skip | skip | skip |
| `unavailable` | skip `check_unavailable` | skip | skip | skip |
| `lead_recent` | Lead Not Accepted | Lead Not Accepted only when the updated Lead is the one the check matched (it kept its owner and ISO); otherwise skip `reattributed` | Lead Not Accepted | Lead Not Accepted |
| `lead_stale` | Lead Accepted | Lead Accepted | skip `not_attributed` | skip `not_attributed` |
| `opp_recent` | Opportunity Not Accepted | Opportunity Not Accepted | Opportunity Not Accepted | Opportunity Not Accepted |
| `opp_stale` | Opportunity Accepted | skip `not_attributed` | skip `not_attributed` | skip `not_attributed` |

"Accepted" notices say the record was merged under the partner, so they are sent only when BTC Scheduler put the Lead under the partner. "Not Accepted" notices say the record stays with its owner, which holds whatever BTC Scheduler did.

Never emailed: imported Calendly bookings (early return, and the `jobs_skip_imported_bookings` trigger drops any job carrying their booking id); bookings cancelled before the lead job ran; jobs superseded by a reschedule (they never call n8n); reschedule jobs; outcomes `error` and `failed`; and jobs that end before n8n is called (`already_has_lead`, `lead_creation_disabled`, `reschedule_in_create_mode`).

When the email job runs it skips (job succeeds with `result.skipped`) when the booking no longer exists (`booking_not_found`), is imported (`imported_booking`) or cancelled (`booking_cancelled`; for a rescheduled booking, when the newest booking of the reschedule chain is cancelled), when the matching option was turned off since the job was queued (`partner_email_disabled`), or when there are no recipients (`no_recipients`). Turning an option off therefore stops emails that are still queued, as with reminders. When the booking was rescheduled before the email went out, the Meeting Booked email shows the newest booking's time and host, because reschedule jobs send no email of their own.

## Partner duplicate check (n8n)

Runs in **BTC Scheduler - SF Lead Create** right after Get SF Token, when `options.partnerDuplicateCheck` is true:

- **Lead:** `SELECT Id, Email, Phone, Last_Note__c, CreatedDate FROM Lead WHERE IsConverted = false AND (Email = '<email>' OR Phone = '<phone>') ORDER BY CreatedDate DESC, Id DESC LIMIT 200`. Any status counts. An email match is preferred over a phone-only match; among equals the newest wins. Find Existing Lead uses the same order (`CreatedDate DESC, Id DESC`, the Id breaking ties within a second), so an email match is the Lead that the match path then updates. The limit of 200 keeps newer phone-only matches from crowding the email match out of the result; with 200 or more newer open Leads on the same phone the check falls back to the newest phone match.
- **Opportunity** (used only when no Lead matched): `SELECT OpportunityId, Opportunity.Last_Note_Days__c, Opportunity.CreatedDate FROM OpportunityContactRole WHERE Contact.Email = '<email>' OR Contact.Phone = '<phone>' ORDER BY Opportunity.CreatedDate DESC LIMIT 1`. Any stage counts.
- The email is the invitee's (`lead.Email`, lowercased). The phone is the invitee's phone (`mobilePhone`), compared exactly. The phone condition is left out when the phone is blank, has fewer than 10 national digits or is one repeated digit (for example `+10000000000`). Both values are escaped for SOQL (backslash first, then the quote).
- **Thresholds** (Merge Engine windows, inclusive): a Lead whose `Last_Note__c` is 3 days or less is `lead_recent`, otherwise `lead_stale` (a missing value counts as stale). An Opportunity whose `Last_Note_Days__c` is 7 days or less is `opp_recent`, otherwise `opp_stale`. No match is `none`.
- **Failures:** 5xx, 429, network errors and `UNABLE_TO_LOCK_ROW`, `REQUEST_LIMIT_EXCEEDED`, `SERVER_UNAVAILABLE`, `INVALID_SESSION_ID` answer HTTP 503 `retryable: true` before any write. Any other failure (for example `MALFORMED_QUERY`) gives `unavailable`: the booking continues without a notice and `problems[]` gets "Partner duplicate check unavailable: ...".
- The classified result is stored in Redis `btc-scheduler:partner-check:<bookingId>` (30 days). A retry or a replay reuses it instead of querying again. When that write fails, `problems[]` gets "Redis partner check record not saved": a retry would then run the check again and could find the booking's own new Lead.
- **Recent Lead protection:** when the check finds a recent Lead (`lead_recent`) and that same Lead is the one matched for the update, the Meeting Booked writer still marks it Meeting Booked and adds the note and task, but keeps its owner and ISO (`set_owner: false`, empty `iso_id` and `existing_iso`). Its `Matched Existing` Lead_Log_Detail__c row then carries no `Sending_ISO__c` or `Prior_ISO__c`.
- **Reschedules keep the protection.** A reschedule job runs no check (D7), and a fresh check would find the note the first booking just added. Instead the app looks back through the reschedule chain to the job that handled the first booking (`chainProtectedLeadId`). When that job's outcome was `updated` and its `partnerCheck` was `lead_recent` for the same Lead, the reschedule sends that Lead's Id as `options.partnerProtectLeadId`, and n8n keeps the Lead's owner and ISO again when the reschedule matches it. Otherwise the reschedule moves the Lead to the host and ISO as before. This holds even if the duplicate check was turned off after the first booking, because the partner was already told the Lead stays with its current owner. The reschedule's job result records `partnerProtectLeadId`, shown on Admin > Salesforce jobs.

Response field:

```json
"partnerCheck": { "kind": "lead_stale", "recordType": "lead", "recordId": "00Q...", "noteDays": 21, "matchedBy": "email" }
```

`kind` is one of `lead_recent`, `lead_stale`, `opp_recent`, `opp_stale`, `none`, `unavailable`. `partnerCheck` is `null` when the option is off. The app ignores a malformed value (no email; the lead outcome is still recorded).

## Emails

Sent through the existing Resend sender (`src/server/email/send.ts`), English only, from `EMAIL_FROM`. Headers: **To** the page's recipients, **BCC** the page's BCC list, **Reply-To** the page's Reply-To when set (otherwise replies go to the `EMAIL_FROM` mailbox). The Resend idempotency key is `partner_email:<job idempotency key>`. The job log records the template and the number of recipients only, never addresses or merchant data.

| Template | Subject | Content |
|---|---|---|
| `partner_lead_created` | `Meeting Booked - {invitee name} ({company})` | The legacy Pono "Meeting Booked" email: lead, business, host and the meeting time in Eastern Time (for example `Monday, October 5, 2026 at 10:00 AM ET`). |
| `partner_duplicate_lead_recent` | `Duplicate Lead Notification - Lead Not Accepted` | Activity within the last 3 days; the lead stays with its current owner. |
| `partner_duplicate_lead_stale` | `Duplicate Lead Received - Lead Accepted` | No activity within 3 days; merged under the partner's account. |
| `partner_duplicate_opp_recent` | `Duplicate Opportunity Received - Opportunity Not Accepted` | Exists as an opportunity with activity within 7 days; stays with its current owner. |
| `partner_duplicate_opp_stale` | `Duplicate Opportunity Received - Opportunity Accepted` | Exists as an opportunity without activity within 7 days; merged under the partner's account. |

The HTML is the legacy markup, kept verbatim, with a plain-text version. The duplicate notices show the company and the invitee's email. Values:

- Company: the Lead payload's `Company` (field mapping, static value, a `company`/`company_name`/`business_name`/`business` answer, then `Unknown`).
- Email: the booking's invitee email, lowercased.
- Host: the booking's BTC Scheduler host name.

Every value is HTML-escaped, and line breaks are removed from subjects. The Meeting Booked header logo is the legacy hosted image (a WebP); a self-hosted PNG under `/brand/` would render better in desktop Outlook and is a follow-up.

## Skipped Converted log

With `log_skipped_converted` on (and a lead mode other than `create`), n8n inserts one `Lead_Log_Detail__c` row when it skips a booking because the invitee only has a converted Lead (`reason = converted_lead`). The mapping mirrors the Renaissance Growth node:

| Lead_Log_Detail__c | Value |
|---|---|
| `Lead_Id_Text__c` | The converted Lead (`matchedConvertedId`) |
| `Sending_ISO__c` | The page's ISO (`lead.csbs__ISO__c`) |
| `Full_Name__c` | `FirstName LastName`, at most 121 characters |
| `Email__c` | The invitee's email, trimmed and lowercased |
| `Phone__c` | `lead.Phone`, at most 40 characters |
| `Company__c` | `lead.Company`, else `Unknown`, at most 255 characters |
| `Date_Received__c` | America/New_York business date of the execution |
| `Received_At__c` | Execution time (ISO 8601) |
| `Outcome__c` | `Skipped Converted` |
| `Is_Reschedule__c` | `true` for a reschedule job |

Empty values are left out. `Lead__c`, `Prior_ISO__c` and `OwnerId` are not set (OwnerId defaults to the integration user; a converted Lead cannot be referenced). The insert sends `Sforce-Auto-Assign: FALSE`, is not retried inside n8n, and Redis `btc-scheduler:lead-log:<bookingId>` (30 days) prevents a second row on a retry. The booking outcome stays `skipped` either way; a failed insert appears only in `problems[]` ("Lead Log (Skipped Converted) insert failed").

## Deliberate differences from the Calendly flows

| # | Difference | Reason |
|---|---|---|
| D1 | Email and phone are SOQL-escaped (backslash first, then the quote). | The legacy queries are not escaped; an apostrophe breaks them. |
| D2 | No phone condition for a blank, short or placeholder phone. | Legacy `Phone = ''` matches tens of thousands of open Leads, `LIKE ''` is invalid SOQL, and some Leads carry placeholder numbers. |
| D3 | Deterministic choice: newest first (`CreatedDate DESC, Id DESC`, up to 200 rows), email match preferred over phone-only. | Legacy `LIMIT 1` without ORDER BY picks an arbitrary row. Find Existing Lead uses the same order, so the email match equals the Lead the match path updates. |
| D4 | The phone is compared with `=` to the invitee's phone. | BTC Scheduler has no positional answers; `LIKE` without wildcards behaves the same. |
| D5 | The lookups select only the fields the decision needs. | Data minimization. |
| D6 | The notice is sent after the lead outcome is recorded, through the outbox with retries. A failed send never blocks or undoes the Lead. | Legacy sent before Create Lead, and a failed send stopped the run before the Lead was created. |
| D7 | No duplicate notice and no Meeting Booked email for reschedule jobs. | The partner was notified at the first booking. |
| D8 | "Accepted" notices are suppressed when BTC Scheduler did not put a Lead under the partner (skipped or duplicate). | The text ("merged ... under your account") would be false. |
| D9 | A recent matched Lead keeps its owner and ISO when the duplicate check is on, also on later reschedules of the booking (`options.partnerProtectLeadId`). | Otherwise match_or_create re-attributes every match to the partner, and "will remain with its current owner" would be false. |
| D10 | From is `EMAIL_FROM` (Resend); Reply-To and BCC are per page. | The app has no Outlook send path. Per-page values reproduce the legacy headers. |
| D11 | Values are HTML-escaped; subjects have no line breaks. | Invitee-controlled text goes into partner email. |
| D12 | Company is the Lead payload's Company, the email is the booking's (lowercased), the rep is the BTC Scheduler host. | Same meaning as legacy, without positional answers. |
| D13 | The missing period after "merged this opportunity under your account" is added. | Typo in the source. |
| D14 | Meeting Booked is also sent for `existing` (a Redis replay of `created`) and when the writer reported problems on a created Lead. | The outcome is recorded once per booking, and the Lead exists in both cases. |
| D15 | The Skipped Converted row is written only for `reason = converted_lead`, is not retried inside n8n, and a Redis guard prevents a second row. | The legacy flow also labels a reschedule without a Lead "Skipped Converted" and retries the insert, which can duplicate rows. |

## Operations

- **Where results appear.** Admin > Salesforce jobs lists, under each lead job's Lead status, the skip reason, the problems n8n reported (including a failed Skipped Converted row), what the duplicate check found and one line per partner email note. They come from the job `result`: with the duplicate check on it holds `partnerCheck` (what n8n found), and with an email option on it holds `partnerEmails`: one note per enabled option, either `{family, template, jobId}` (an email was queued; `jobId` is null when it had already been queued) or `{family, skipped}` with the reason from the decision table. The `partner_email` job itself ends with `{sent, providerId}` or `{skipped}`. A dead `partner_email` job is counted on the Admin overview as "Partner email", recorded in the error log and reported by the alerts cron; the overview does not offer a retry for it.
- **Test send.** Before pointing a page at a partner:
  1. Use a test page that partners and merchants do not use, with the same Salesforce settings as the partner page. Give it a temporary static value `Testing__c` = `true`, so that the Leads its bookings create are test Leads.
  2. Set the recipients to an internal address and turn the option on.
  3. Book with a test email address. For **Meeting Booked**, that address must have no Lead in Salesforce: the email is sent only when the booking creates a Lead (`created`), not when it updates an existing one. For a **duplicate notice**, book once to create the test Lead, then book again with the same address; the second booking gets the notice that matches the Lead's last note (usually Lead Not Accepted, because the first booking just added a note).
  4. Confirm the email, then delete the test Leads with their notes, tasks and `Lead_Log_Detail__c` rows and the Redis keys ([`docs/n8n-workflows.md`](n8n-workflows.md), Import and test, step 7), and remove the static value.
  5. On the partner page, set the partner's recipients and turn the option on.

  Without `RESEND_API_KEY` the job logs a redacted line and succeeds without sending.
- **Turning off.** Turning an option off stops emails still queued for that page. Emptying the recipients requires turning both email options off first.
- **Integration user access.** The user behind the SF Token Broker needs read access to `Lead.Last_Note__c`, `OpportunityContactRole`, `Contact.Email`/`Phone` and `Opportunity.Last_Note_Days__c`, and create access on `Lead_Log_Detail__c`.

## Rollout

1. Deploy the app and the migration. With every option off, nothing changes.
2. The operator reviews the `n8n/sf-lead-create.json` change and, with the owner's approval, updates the live workflow (`f53rD8OvnumcQXXU`) in place from the file, keeping its id, as described in [`docs/n8n-workflows.md`](n8n-workflows.md), "Updating the live workflow": back up the current version, replace the nodes, connections and settings, check the Redis credentials, the token broker and shared writer ids and the settings, check the integration user's field access (above), run the import tests for both branches (Import and test, steps 4 to 7) through the test URL, then activate. The backup is the rollback. Either side can be deployed first: the current workflow ignores the new options, the new workflow treats absent options as false, and a response without `partnerCheck` sends no duplicate notice.
3. Admins enable the options per page (audited):
   - Pono: Meeting Booked, first with an internal recipient; confirm the email; then the partner address.
   - Klendify pages (including Video Call and Canada, each with its own ISO): duplicate check plus recipients.
   - Renaissance Growth pages: Skipped Converted log.
4. Turn off the matching Calendly flows only after their event types stop receiving bookings. Until then a merchant who books through both could be notified twice. The other Klendify and partner webhook flows are out of scope and may also notify for the same merchant.

Owner follow-ups: a Merge Engine admin confirms its 3-day and 7-day windows use the same inclusive boundary; a Salesforce admin confirms that `Lead_Merged_Deleted__c` does not flag log rows without `Lead__c` (the Renaissance Growth rows already look like this).
