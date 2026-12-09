# n8n workflows

BTC Scheduler talks to Salesforce only through n8n on api.bigthinkcapital.com. All BTC Scheduler workflows authenticate to Salesforce through the existing SF Token Broker sub-workflow (`7wen5ULQg7DBlCvC`). Importable JSON is in `/n8n`.

All BTC Scheduler workflows live in the n8n folder **book.bigthinkcapital.com** in Mike Perticone's personal project (`tPYBDOQFrX8Bp1vZ`), the project that owns the SF Token Broker. Import new workflows there. Update a workflow that already exists in place, keeping its id (see [Updating the live workflow](#updating-the-live-workflow)); importing a new version would create a second workflow.

| Workflow | File | Webhook or trigger | n8n id (api.bigthinkcapital.com) |
|---|---|---|---|
| BTC Scheduler - SF Lead Create | `n8n/sf-lead-create.json` | `POST /webhook/btc-scheduler/lead` (HMAC) | `f53rD8OvnumcQXXU` |
| BTC Scheduler - SF Lead Actions | `n8n/sf-lead-actions.json` | `POST /webhook/btc-scheduler/lead-action` (HMAC) | assigned at import |
| BTC Scheduler - SF Lead Contact Count | `n8n/sf-lead-contact-count.json` | none (called by Lead Actions) | assigned at import |
| BTC Scheduler - SF Queue Snapshot Poller | `n8n/sf-queue-snapshot-poller.json` | every 2 minutes, and Sync now | `kNNgM3xJmKC4C3LL` |
| BTC Scheduler - Account Manager Lookup | `n8n/account-manager-lookup.json` | `POST /webhook/btc-scheduler/lookup` (Header Auth) | `qlZV2sZbpq5cs7Pi` |

Status on 2026-11-16: all three were imported through the n8n API into Mike Perticone's personal project and are **inactive**. The API cannot place workflows in folders, so moving them into **book.bigthinkcapital.com** is a step in the n8n UI. Before activation:

- Lead Create and the poller read `BTC_SCHEDULER_N8N_SIGNING_SECRET`, `BTC_SCHEDULER_SIGNING_SECRET` and `BTC_SCHEDULER_BASE_URL` from the n8n server environment, which needs a restart of the n8n instance.
- The lookup needs the Header Auth credential "BTC Scheduler lookup token" selected on its webhook node (the imported placeholder credential id is not valid) and the same token set as `N8N_LOOKUP_TOKEN` in Admin > Settings. No restart is needed.

The partner extras change to `n8n/sf-lead-create.json` (partner duplicate check and Skipped Converted log, [`docs/partner-extras.md`](partner-extras.md)) is in the repository file only. The operator updates the live workflow `f53rD8OvnumcQXXU` in place from the file after review and with the owner's approval, following [Updating the live workflow](#updating-the-live-workflow).

## Salesforce leads

Workflow file: `n8n/sf-lead-create.json` (name "BTC Scheduler - SF Lead Create"). Instance: `https://api.bigthinkcapital.com`. Salesforce: `https://bigthink.my.salesforce.com`, REST API v60.0.

BTC Scheduler never calls Salesforce directly. When a booking is confirmed on an event type whose effective Salesforce settings have `create_sf_lead = true` (the "Send bookings to Salesforce" switch), the booking transaction marks the booking `sf_lead_status = 'pending'` and enqueues one `sf_lead_create` job keyed by the booking id. The job handler (`src/server/salesforce/jobs.ts`) posts the payload below to this workflow and records the outcome on the booking. Depending on the event type's lead mode, the workflow updates the invitee's existing Lead the way the Calendly lead flow does, creates a Lead, or skips the booking.

### Lead modes

`event_type_sf_settings.lead_mode`, set under "Lead handling" on the event type's Salesforce settings page (`/admin/event-types/<id>/salesforce`) and shown on Admin > Lead routing:

| Mode | Admin label | Calendly mapping | Behavior |
|---|---|---|---|
| `match_or_create` (default for new settings) | Update the invitee's Lead, or create one | `mode: "create"` | An open Lead with the invitee's email is updated. When the only matches are converted Leads, the booking is skipped. With no Lead, a Lead is created and then updated by the shared writer. |
| `update_only` | Update the invitee's Lead only | `mode: "update"` | An open Lead is updated. Otherwise the booking is skipped. Never creates a Lead. |
| `create` | Always create a new Lead | none (original BTC Scheduler behavior) | Always inserts a new Lead through the original path. Reschedules do not call Salesforce. |

Settings rows that existed before migration `20261023110000_sf_lead_modes.sql` were given `create`, so their behavior did not change. Switch a page to `match_or_create` to get the Calendly behavior.

"Updated" means the shared writer **Calendly — SF Meeting Booked (shared)** (`yVjvBOx5E3Zc36rX`) ran on the Lead. It resolves the rep's User by email and:

- patches the Lead (header `Sforce-Auto-Assign: false`): Status `Working - Contacted`, `csbs__Status_Detail__c` `Meeting Booked`, `Meeting_booked_time__c` (meeting start), `Meeting_Booked__c = true`, `Do_Not_Contact__c = false`, plus `OwnerId` (the rep; owner mode `assigned_host` only), `csbs__ISO__c` (when the page has an ISO) and `MobilePhone` (when known);
- creates a ContentNote "Meeting Booked" (or "Meeting Booked - Rescheduled") with the time in America/New_York, the agent, the source label and the invitee's notes (HTML-escaped), linked to the Lead;
- creates a Task "Meeting Booked" (Status Open, `WhoId` the Lead, `OwnerId` the rep, `rcsfl__call_start_time__c` the meeting start);
- for a matched Lead only (not one this workflow just created), inserts a `Lead_Log_Detail__c` row (Outcome `Matched Existing`, `Is_Reschedule__c`, and `Prior_ISO__c` when the ISO changed).

### Reschedules

A reschedule, through the invitee's manage link or through the REST API and MCP reschedule (which use the same code path, `rescheduleByInvitee`), creates a new booking that carries the original booking's `sf_lead_id`.

- `create` mode: no Salesforce call, as before. The original booking's job, if it has not run yet, still runs; it uses the hosts the booking had at the time of the reschedule, and its outcome is copied to the new booking.
- Other modes: inside the reschedule transaction, one `sf_lead_create` job for the new booking with payload `{ "bookingId": "<new id>", "isReschedule": true }`, keyed by the new booking's id, and `sf_lead_status = 'pending'` on the new booking. n8n treats a reschedule as update only: the open Lead gets the new meeting time and a "Meeting Booked - Rescheduled" note and task; with no open Lead the job ends as `skipped`.
- If the original booking's own job has not run yet (pending, or waiting for a retry) and the booking has no Lead, that job is superseded: it is marked succeeded with `result.skipped = "superseded_by_reschedule"`, the original booking gets `sf_lead_status = 'skipped'`, and the new booking's job takes over its intent (no `isReschedule`), so the invitee is matched or created once, with the new time.
- The newest booking's job owns the Salesforce work for the invitee. When an earlier booking's job runs after the reschedule (a retry, or a job that was already running when the invitee rescheduled), it ends with `result.skipped = "superseded_by_reschedule"` without calling n8n, and only the earlier booking's own status changes.
- A job never overtakes the job of an earlier booking in the same reschedule chain. When it runs, it first supersedes earlier jobs that are still waiting (pending, or waiting for a retry). While an earlier job is running, the new job waits and checks again every 60 seconds; waiting does not use up its attempts.
- If the original booking's first-booking job never produced a Lead (it was superseded, or it is dead after failing, but not as a `duplicate`), a reschedule job takes over its intent: it drops `isReschedule` from its payload, is sent as a first booking, and records `result.tookOverOriginal = true`. This is decided when the reschedule is queued and again when the job runs.
- An outcome is copied only to later bookings in the chain that have no `sf_lead_create` job of their own (for example a reschedule in `create` mode). A later booking with its own job keeps its own outcome.
- If the mode changes to `create` after a reschedule job was queued, the job ends with `result.skipped = "reschedule_in_create_mode"`.

### Host reassignments

Two kinds of host change reach this workflow's subject differently:

- **Automatic reassignments** by the `booking_reassign` job (queue removal or admin pause on a team with removal policy `reassign`) send nothing to Salesforce, in every lead mode and owner mode. The Lead's `OwnerId` and its "Meeting Booked" Task stay with the rep who was removed, even with owner mode `assigned_host`. Change the owner in Salesforce if the new rep should own the Lead. A later reschedule of the booking sends the usual update, which moves the Lead to the booking's host at that time (`set_owner`, owner mode `assigned_host` only).
- **Manual swaps** by an admin or team admin (Change host, REST, MCP) do sync the owner, through the Lead Actions workflow (`change_owner`, [below](#lead-actions)), when the page's owner mode is `assigned_host`, the page's setting "Change the Salesforce Lead owner when the host changes" is on and `SF_LEAD_OWNER_SYNC` is on. A swapped host is kept when the booking is rescheduled, so the reschedule's update (`set_owner`) sets the same owner.

**Lead Create still resolves the host by plain email** (`Email = x AND IsActive = true LIMIT 1`, no ordering) and does not use Salesforce user overrides. A rep whose email differs between the systems, or whose address belongs to two active Salesforce users, can therefore be set as owner differently at booking time than by the owner sync, which resolves the new owner strictly (Username first, then Email, active Standard users only) and uses overrides.

Imported Calendly bookings never produce Salesforce work: the `jobs_skip_imported_bookings` trigger drops every job that carries their booking id, the reschedule rule refuses an imported original, and the handler ignores a job whose booking is imported.

### Settings and inheritance

Settings live in `app.event_type_sf_settings` (admin only via RLS) and are edited through `src/server/salesforce/admin.ts`. Every save is audited in the same transaction: `sf_settings.update` records only the fields that changed (no entry when nothing changed), and `sf_settings.toggle` records turning Salesforce on or off. A bulk apply (below) writes the same two entries for each page it changes, plus one `sf_settings.bulk_apply` entry for the run.

- A language variant uses its parent's row, including the lead mode, unless `sf_settings` is listed in the variant's `overrides`. `saveSfSettings(..., { overrideParent })` adds or removes that key. Turning the override off keeps the variant's own row for later reuse but stops using it.
- `leadMode` in the admin input is optional: when omitted, an existing row keeps its mode and a new row gets `match_or_create`.
- **Lead source (ISO).** In BTC's org "lead source" means the ISO: `csbs__ISO__c`, a lookup to Account. The admin input `isoAccountId` (an Account Id starting `001`) is stored as `static_values.csbs__ISO__c`. The standard `LeadSource` picklist is still available as an ordinary static value (for example `{"LeadSource": "BTC Lead Engine"}`).
- `field_mapping` maps a source key to a Lead field API name. Source keys are `q:<question_key>` for booking questions, or one of: `invitee_name`, `invitee_first_name`, `invitee_last_name`, `invitee_email`, `invitee_phone`, `invitee_timezone`, `booking_id`, `booking_start` (ISO 8601 UTC), `booking_end`, `booking_start_local` (America/New_York, for example `Mon, 10/05/2026, 10:00 AM EDT`), `event_type_name`, `language` (`en`/`es`), `language_name` (`English`/`Spanish`), `assigned_host_email`, `assigned_host_name`. Manage tokens and other secrets are never available as sources. Mapped and static values are used when a Lead is inserted; the update of an existing Lead sets only the shared writer's fields.
- Do not map `language_name` to `Customers_Preferred_Language__c`: that picklist has no "English" value. Map `language_name` only to a text field, or to a picklist whose values include both `English` and `Spanish`.
- Precedence per Lead field, lowest to highest: defaults (`FirstName`/`LastName` split from the invitee name, `Email`, `Phone`), then mapped values, then static values. **Static values override mapped values.** Empty answers and null static values are skipped.
- Name split: the first word is `FirstName`, the rest is `LastName` (keeps compound Spanish surnames together). A one-word name becomes `LastName` only.
- `Company` is required by Salesforce. If nothing sets it, the answer to a question keyed `company`, `company_name`, `business_name` or `business` is used, otherwise `Unknown`.
- Field names must match `^[A-Za-z][A-Za-z0-9_]*(__c)?$`. `Id`, `OwnerId`, `Name` and system fields cannot be mapped or set statically. Ids are checked for 15 or 18 characters and their key prefix (ISO `001`, owner `005`/`00G`, campaign `701`).
- Owner modes: `assigned_host` sends the booking's primary host email and n8n resolves the active User by email; `fixed` sends a User (`005`) or Queue (`00G`) Id; `assignment_rules` sends no owner and `autoAssign: true`. When an existing Lead is updated, only `assigned_host` moves it to the rep (`set_owner`); with the other owner modes the Lead keeps its owner.
- Optional follow-up steps (all default off): `create_task`, `create_note`, `set_meeting_booked_fields`. In `create` mode they run after the insert. In the other modes the shared writer always sets the Meeting Booked fields and adds the note and task, so `create_note` and `create_task` are not used (`set_meeting_booked_fields` still applies to the insert).
- Partner extras (all default off, [`docs/partner-extras.md`](partner-extras.md)): `log_skipped_converted` (a Lead_Log_Detail__c row for a converted-Lead skip; needs the ISO; not used in `create` mode), `partner_notify_lead_created` (Meeting Booked email to the partner), `partner_duplicate_check` (duplicate check in n8n and one of four duplicate notices), and the partner recipients `partner_email_to` (1 to 5 when an email option is on), `partner_email_bcc` (at most 3) and `partner_email_reply_to`.

A page without a settings row (its own, or its parent's for an inheriting variant) never sends its bookings to Salesforce. Admin > Lead routing counts these pages ("without Salesforce settings"). The Salesforce admin pages (Lead routing, Salesforce jobs, bulk settings and each page's Salesforce settings) show "Bookings cannot be sent to Salesforce yet" while `N8N_SIGNING_SECRET` is missing or unreadable, or `N8N_BASE_URL` and `N8N_LEAD_WEBHOOK_PATH` do not form a usable http(s) URL (`src/server/salesforce/readiness.ts`).

### Bulk settings

**Admin > Lead routing > Apply settings in bulk** (`/admin/salesforce/bulk`, global admins) applies one set of settings to many pages (`previewSfSettingsBulk()` and `applySfSettingsBulk()` in `src/server/salesforce/admin.ts`):

1. **Settings.** The same fields and validation as a page's own Salesforce settings, except booking-question (`q:`) mappings, which are refused because question keys differ per page. Set those on each page afterwards.
2. **Pages.** One target: pages without Salesforce settings; personal pages (all, or one owner's); team pages (all, or one team's); or a pasted list of up to 2000 entries, each an event type id, an admin URL that contains one, or a booking page link (`/t/rgrowth/intro-call`, `/jane-doe/consult/es`, with or without the host name).
3. **Preview.** Lists the pages that would change, with their current settings (including the partner extras badges "Skip log", "Partner email" and "Duplicate check"), how many question mappings each keeps and whether it keeps its partner extras; inheriting language variants (never changed) and list entries that match no page are listed separately.
4. **Apply.** Changes only the pages confirmed in the preview that still match the target, in one transaction. Pages that already have settings are kept unless **Replace existing settings** is ticked. A replace keeps each page's question mappings: a question mapping wins over a template mapping to the same Lead field, and is dropped when the template sets that field as a static value (the static value would overwrite it). A replace also keeps each page's partner extras ([`docs/partner-extras.md`](partner-extras.md)), which are page-specific like question mappings: the Skipped Converted log unless the template turns it on, and the partner emails (both switches and the recipients, as one group) unless the template turns either email on. A kept log still needs the Lead source (ISO) outside create mode, so a template without an ISO is refused when it would leave such a page without one; the error names the pages. The result message counts the replaced pages that kept their own partner extras. Language variants that inherit from their parent are never changed; they follow the parent. A variant that overrides its parent's settings is treated as a page of its own.

A run over several hundred pages writes more than a thousand audit rows in one transaction and has not been timed against the production pooler; for the first large run, apply to one team's pages first and check the result.

Audit: `sf_settings.bulk_apply` (entity id null) records the target, whether existing settings were replaced, the template (with the ISO), and the ids of the pages created, replaced, kept and no longer in the target, and of the replaced pages that kept their own partner extras (`keptPartnerExtras`). Each changed page also gets `sf_settings.update` and, when Salesforce turns on or off, `sf_settings.toggle`.

### Request

`POST {N8N_BASE_URL}{N8N_LEAD_WEBHOOK_PATH}` (default `https://api.bigthinkcapital.com/webhook/btc-scheduler/lead`), `Content-Type: application/json`, 20 second client timeout.

Headers:

| Header | Value |
|---|---|
| `X-BTC-Timestamp` | Unix seconds |
| `X-BTC-Signature` | `sha256=` + hex HMAC-SHA256 of `"<timestamp>.<raw body>"` |
| `Idempotency-Key` | The booking id |

The secret is `N8N_SIGNING_SECRET` in the app and `BTC_SCHEDULER_N8N_SIGNING_SECRET` in n8n (same value). It is the app-to-n8n secret, also used by the poller's "Sync now" check. `BTC_SCHEDULER_SIGNING_SECRET` in n8n is the other direction (n8n to the app) and equals the app's `SF_SYNC_SIGNING_SECRET`. n8n rejects timestamps more than 300 seconds from its clock. Signing code: `src/server/crypto/hmac.ts`.

Body:

```json
{
  "idempotencyKey": "<bookingId>",
  "bookingId": "<bookingId>",
  "mode": "match_or_create",
  "isReschedule": false,
  "lead": { "FirstName": "Ana", "LastName": "Ruiz", "Email": "ana@example.com", "Phone": "+13055550100", "Company": "Ruiz Bakery", "csbs__ISO__c": "001..." },
  "owner": { "mode": "assigned_host", "ownerEmail": "rep@bigthinkcapital.com" },
  "autoAssign": false,
  "campaignId": "701...",
  "meeting": {
    "startUtc": "2026-10-05T14:00:00Z",
    "endUtc": "2026-10-05T14:30:00Z",
    "eventTypeName": "Consult",
    "hostEmail": "rep@bigthinkcapital.com",
    "hostName": "Rep One",
    "isReschedule": false
  },
  "options": {
    "createTask": false,
    "createNote": false,
    "setMeetingBookedFields": false,
    "logSkippedConverted": false,
    "partnerDuplicateCheck": false,
    "partnerProtectLeadId": null
  },
  "noteText": "We have two trucks and a second location.",
  "sourceLabel": "Acme Partners BTC Scheduler",
  "mobilePhone": "+13055550100",
  "isoName": "Acme Partners",
  "source": "btc-scheduler"
}
```

`owner` is one of `{mode: "assigned_host", ownerEmail}`, `{mode: "fixed", ownerId}`, `{mode: "assignment_rules"}`. `campaignId` is omitted when not configured.

| Field | Meaning |
|---|---|
| `mode` | `match_or_create`, `update_only` or `create`. A body without `mode` (an app version before lead modes) is treated as `create`. |
| `isReschedule` | `true` for the job of a rescheduled booking; the same value is in `meeting.isReschedule`. A reschedule is always update only. |
| `noteText` | The answer to the first free-text (text or textarea) question, in question order, whose key (underscores read as spaces) or English label contains "help prepare", "anything that will help", "additional" or "notes" (case-insensitive, the Calendly patterns). Answers to questions that were deleted are matched by key, after the others. At most 5000 characters; `null` when nothing matches. |
| `sourceLabel` | `<partner display name> BTC Scheduler` for a team (partner) page, using `teams.page_settings.displayName` or else the team name; `BTC Scheduler - <event type name>` for an individual page. |
| `mobilePhone` | The invitee's phone, which is also the number merchant text reminders go to; `null` when none. |
| `isoName` | The partner display name, when the page belongs to a team and has an ISO; otherwise `null`. |
| `options.logSkippedConverted` | `true` when the page logs skipped converted Leads and its lead mode is not `create`. n8n then writes a `Lead_Log_Detail__c` row (Outcome `Skipped Converted`) when it skips the booking because of a converted Lead. |
| `options.partnerDuplicateCheck` | `true` when the page has the partner duplicate check on and the job is not a reschedule. n8n then runs the partner duplicate check before any write and returns `partnerCheck`. Requires `lead.Email` in every mode. |
| `options.partnerProtectLeadId` | Reschedule jobs only, otherwise `null`: the Lead whose owner and ISO the first booking's duplicate check kept (a recent Lead that the match path updated). When the reschedule matches that Lead, n8n keeps its owner and ISO again. A Lead Id (`00Q...`) or `null`. |

Both options are always sent as booleans. A workflow version before partner extras ignores them, and the current workflow treats an absent option as `false`, so either side can be deployed first.

In `match_or_create` and `update_only`, `lead.Email` (the invitee's email) and `meeting.hostEmail` (the rep) are required. The app fails the job permanently, with an "Invalid Salesforce settings" error, when such a booking has no assigned host.

**Lead Id request (contract 2).** An API booking that names its Lead (`salesforceLeadId`) is sent with two more top-level fields, `leadId` (a 00Q Id, 15 or 18 characters) and `contract: 2`, but only while the switch `SF_LEAD_ID_MATCH` is on (read when the job runs, so turning it off also stops jobs already queued). `contract: 2` requires `leadId`, `meeting.hostEmail` and the invitee's email, and `leadId` is refused without `contract: 2`. In every lead mode the workflow then reads the Lead by Id and never creates one:

- **Check Lead Contact** requires the Lead's Email (trimmed, case-insensitive) to equal the invitee's email; when the Lead has no Email, the last 10 digits of Phone or MobilePhone must equal the invitee's phone. Otherwise the answer is `skipped` with `reason: "lead_contact_mismatch"` and nothing is written (no phone, note, Task, Status or owner).
- A Lead that does not exist: `skipped`, `lead_id_not_found`. A converted Lead: `skipped`, `converted_lead`, and no Skipped Converted log row is written for a Lead requested by Id. An open Lead whose contact matches is updated by the shared writer, as in `update_only`.
- The partner duplicate check classifies the Lead found by Id (its recency and ISO under the partner rule); Opportunities are still looked up by email.
- Every answer carries `matchedBy` (`lead_id`, `email`, `created` or null) and echoes `contract`. Remember Result and Remember Update store both in Redis and Replay Stored Result returns them, so a replay after the app's 20 second timeout is accepted.

The app accepts the answer to such a request only when it is `updated` with `matchedBy: "lead_id"` and the returned `leadId` equals the one sent (it then sets `sf_lead_id` and `sf_lead_matched_by`), or `skipped` with `lead_id_not_found`, `converted_lead` or `lead_contact_mismatch` (then `sf_lead_id` stays empty and `sf_lead_status` is `skipped` with the reason). Anything else fails the job permanently with `lead_id_not_honoured` and links no Lead. Older workflows ignore unknown keys, so `contract: 2` alone does not protect against them: the switch does.

### Response

Always JSON:

```json
{ "status": "updated", "leadId": "00Q...", "matchedRecordId": null, "error": null, "retryable": false, "problems": [], "partnerCheck": null }
```

| `status` | HTTP | Meaning | App behavior |
|---|---|---|---|
| `created` | 200 | Lead inserted (any mode; in `match_or_create` the shared writer then ran on it) | Stores `sf_lead_id`, `sf_lead_status = 'created'` |
| `existing` | 200 | Already processed: Redis hit for a created Lead | Same as created |
| `updated` | 200 | An open Lead with the invitee's email was matched and the shared writer ran on it. `leadId` is that Lead. Also returned for a Redis hit on an earlier update | Stores `sf_lead_id`, `sf_lead_status = 'updated'` |
| `skipped` | 200 | Nothing to write to the Lead. `reason`: `converted_lead` (`matchedConvertedId` is the converted Lead), `no_open_lead` (update only) or `reschedule_no_open_lead`. With `options.logSkippedConverted`, a `converted_lead` skip also inserts one `Lead_Log_Detail__c` row; a failed insert adds "Lead Log (Skipped Converted) insert failed" to `problems[]` | `sf_lead_status = 'skipped'`; `reason` and `matchedConvertedId` are stored in the job result; the job succeeds |
| `duplicate` | 200 | Salesforce rejected an insert as a duplicate. `leadId` is the matched Lead when the match is a Lead; `matchedRecordId` is the first matched record of any type | Stores the matched Lead Id if any, `sf_lead_status = 'duplicate'`, job ends without retry |
| `error`, `retryable: true` | 503 | Transient (5xx, `UNABLE_TO_LOCK_ROW`, `REQUEST_LIMIT_EXCEEDED`, `SERVER_UNAVAILABLE`, `INVALID_SESSION_ID`, network), a failed Lead lookup, a transient failure of the partner duplicate check (answered before any write, `partnerCheck: null`), or the shared writer failing outright | Retries with backoff |
| `error`, `retryable: false` | 422 | Permanent rejection (validation, bad payload, malformed lookup), or the shared writer skipping the update (missing required input) or returning an unexpected result | `sf_lead_status = 'failed'`, no retry |
| `error` (unauthorized) | 401 | Missing raw body, stale timestamp or bad signature | Retries on the lead schedule, even though the body says `retryable: false`: the secrets or clocks are configuration that gets fixed. Then `failed` |

`partnerCheck` is the result of the partner duplicate check (`options.partnerDuplicateCheck`), also on a Redis replay, and `null` when the option is off: `{ "kind": "lead_stale", "recordType": "lead", "recordId": "00Q...", "noteDays": 21, "matchedBy": "email" }`. `kind` is `lead_recent`, `lead_stale`, `opp_recent`, `opp_stale`, `none` or `unavailable` (the check failed permanently; `problems[]` then has "Partner duplicate check unavailable: ..."). The app enqueues the partner emails from it ([`docs/partner-extras.md`](partner-extras.md)) and stores it in the job result; a malformed value is ignored.

`problems[]` lists follow-up writes that failed after the Lead was created or matched. They do not change `status` and are stored in the job's `result`. Insert path: owner not found, campaign member, note, note link, task, Redis. Update path: every entry of the shared writer's `problems[]`, plus "Lead update (status and Meeting Booked fields) failed", "Note create failed", "Task create failed" and "Assigned host is not an active Salesforce user; Lead owner not changed" when the writer reports `patch_ok`, `note_ok`, `task_ok` or `rep_resolved` as false. Partner extras, in every path: "Partner duplicate check unavailable: ...", "Redis partner check record not saved" (the check ran in this execution but Remember Partner Check failed, so a retry would run the check again), "Lead Log (Skipped Converted) insert failed" and "Redis lead log record not saved".

App side, a 401 is always retried (see the table). A response without a contract body is classified by HTTP status: 429 honours `Retry-After`, 400/413/422 are permanent, anything else (5xx, 404 when the workflow is inactive, 429 without `Retry-After`) is retried. A missing `N8N_SIGNING_SECRET` and network failures are retried too.

**Retry schedule** (`src/server/salesforce/retry.ts`). After a failed attempt the job waits 1 minute, 5 minutes, 30 minutes, 2 hours, 4 hours, 8 hours, then 12 hours, plus up to 10% random jitter, so jobs that failed together do not retry together. With 8 attempts the last one runs about 26.6 hours after the first, so a configuration problem fixed the same day loses no leads. `SF_LEAD_MAX_ATTEMPTS` (default 8) is set on the job at enqueue time; values below 8 are raised to 8, and each attempt above 8 adds another 12-hour wait. While retrying, the booking stays `sf_lead_status = 'pending'`; when the last attempt fails it is marked `failed`.

**Manual retry.** Admins re-queue one dead or failed job with **Retry** on Admin > Salesforce jobs (`retrySfLeadJob()`, audited as `sf_lead_job.retry`). It keeps the attempt history, raises `max_attempts` to `attempts + max(SF_LEAD_MAX_ATTEMPTS, 8)` so the job gets a full new budget and starts the schedule again from 1 minute, and sets the booking back to `pending` (for a reschedule job even though the booking already carries a Lead). It refuses (SQLSTATE `BTC01`) the job of a booking that was rescheduled when a later booking in the chain has its own lead job; retry that job instead.

**Bulk retry.** **Retry all N failed jobs** on Admin > Salesforce jobs (`requeueSfLeadJobs()`) re-queues every failed or dead job with the same rules; filtered to one booking (`?booking=<id>`, the **Jobs of this booking** link), it re-queues only that booking's jobs. It handles at most 500 jobs per run, oldest first (run it again for the rest). The first job runs at once and the others follow 10 seconds apart, so a large backlog does not delay the confirmation emails, calendar writes and texts of new bookings, which share the worker: 500 jobs take about 83 minutes. Jobs refused with `BTC01` are skipped and reported. The run is audited as `sf_lead_job.retry_bulk` (booking filter, re-queued job ids, skipped jobs, whether more remain), and each job as `sf_lead_job.retry`. A bulk retry also re-sends jobs that failed permanently; for those that already produced a result, n8n answers from its 30-day Redis record. Fix the cause first (for example the signing secret), or the jobs fail again.

The handler skips the send (job succeeds with `result.skipped`) when a first booking already has `sf_lead_id` (`already_has_lead`; reschedule jobs are sent anyway), when the booking was cancelled before the send (`booking_cancelled`, `sf_lead_status = 'skipped'`), when Salesforce was turned off after enqueue (`lead_creation_disabled`), when a reschedule job meets `create` mode (`reschedule_in_create_mode`), or when the booking is imported (`imported_booking`).

### Workflow steps

1. **Lead Webhook** (POST `btc-scheduler/lead`, respond with the Respond node, Raw Body on).
2. **Verify Signature** (Code): reads the raw body from the binary property, checks the timestamp window and HMAC in constant time, then validates the payload (field names, owner Id formats, `Idempotency-Key` equals `bookingId`, `mode`, `isReschedule` and the text fields; in `match_or_create` and `update_only` also `lead.Email` and `meeting.hostEmail`; `options.logSkippedConverted` and `options.partnerDuplicateCheck` must be booleans when present, `options.partnerProtectLeadId` a Lead Id or null, and the duplicate check needs `lead.Email` in every mode). Fails closed. It lowercases the invitee's email and escapes it for SOQL exactly like the Calendly lead flow: backslash first (`\` becomes `\\`), then single quote (`'` becomes `\'`). With the duplicate check on it also builds the two partner queries (the phone condition is left out for a blank, short or placeholder phone) and the partner Redis keys.
3. **Idempotency Lookup** (Redis GET `btc-scheduler:lead:<bookingId>`). A hit goes through **Replay Partner Check** (Redis GET `btc-scheduler:partner-check:<bookingId>`) to **Replay Stored Result**, which reads the record from **Idempotency Lookup** and answers `existing` for a stored created result, `updated` for a stored update, `duplicate` for a stored duplicate, with the stored `partnerCheck` when the option is on. Salesforce is not called.
4. **Get SF Token** (Execute Workflow "SF Token Broker", `7wen5ULQg7DBlCvC`).

   4a. **Partner duplicate check** (only with `options.partnerDuplicateCheck`, in every mode, before any write): **Partner Check?**, **Partner Check Lookup** (Redis GET `btc-scheduler:partner-check:<bookingId>`; a stored classified result skips the queries), **Partner Check Needed?**, **Find Partner Lead** and **Find Partner Opportunity** (read-only queries built by Verify Signature, up to 3 tries), **Classify Partner Check** (`lead_recent`, `lead_stale`, `opp_recent`, `opp_stale`, `none` or `unavailable`), **Partner Check Retry?** (a transient failure goes straight to **Final Result**, which answers 503 retryable) and **Remember Partner Check** (Redis SET, 30 day TTL). Then step 5. Details: [`docs/partner-extras.md`](partner-extras.md).
5. **Match Existing Lead?**: `create` mode continues at step 9 (the original path, unchanged).
6. **Find Existing Lead**: `SELECT Id, Email, IsConverted, Status, OwnerId, csbs__ISO__c, CreatedDate FROM Lead WHERE Email = '<escaped>' ORDER BY CreatedDate DESC, Id DESC LIMIT 5` (the Id breaks ties within a second, the same order as the partner duplicate check) (full response, never errors, up to 3 tries on network failures).
7. **Decide Action** (Code), the Calendly rules: effective mode is `update` for a reschedule, otherwise `update` for `update_only` and `create` for `match_or_create`. The newest open (`IsConverted = false`) Lead is updated (`created = false`). Otherwise a converted Lead means skip ("Existing CONVERTED lead found - not creating a duplicate"). Otherwise effective mode `create` creates the Lead (`created = true`), and effective mode `update` skips. A failed lookup is an error (retryable for 5xx, 429, network and session errors).
8. **Use Existing Lead?** goes to step 13; **Create New Lead?** goes to step 9; anything else (skip or error) goes to step 8a.

   8a. **Skipped Converted log**: **Log Skipped Converted?** is true only for a `converted_lead` skip with `options.logSkippedConverted`; everything else (other skips, lookup errors) goes to **Final Result**. **Lead Log Lookup** (Redis GET `btc-scheduler:lead-log:<bookingId>`) and **Lead Log Needed?** skip the insert when a successful row is stored. **Log Skipped Converted** (`POST /sobjects/Lead_Log_Detail__c`, `Sforce-Auto-Assign: FALSE`, never retried inside n8n) and **Remember Lead Log** (Redis SET `{ ok, id }`, 30 day TTL), then **Final Result**. Field mapping: [`docs/partner-extras.md`](partner-extras.md).
9. **Owner By Email?** / **Resolve Owner** (assigned_host only): `SELECT Id, Name FROM User WHERE Email = '<escaped>' AND IsActive = true LIMIT 1`. Not found is reported in `problems[]` and the Lead is created with the integration user as owner.
10. **Build Lead Body**: adds `OwnerId` (resolved or fixed) and, when `options.setMeetingBookedFields`, the Meeting Booked fields.
11. **Create Lead**: `POST /sobjects/Lead` with full response and never-error so every error body can be inspected. This node is never retried inside n8n; a retry after an ambiguous failure could insert twice. The app retries the whole request instead, and a second insert is then caught by duplicate detection (or, in `match_or_create`, by the email lookup). **Classify Lead Response** (see duplicate handling) and **Remember Result** (Redis SET, 30 day TTL) for `created` and `duplicate`, immediately after the insert.
12. Only when the Lead was created: **Add Campaign Member** (`campaignId`); in `create` mode **Encode Note** / **Create ContentNote** / **Link Note To Lead** (`options.createNote`) and **Create Task** (`options.createTask`). In the other modes **Write Meeting Booked?** sends the new Lead to step 13.
13. **Build Writer Input** (Code) maps the payload to the shared writer's input (table below; a matched Lead that the partner duplicate check found with a note within 3 days keeps its owner and ISO), **Write Meeting Booked** (Execute Workflow `yVjvBOx5E3Zc36rX`, mode each, waits for the result, passthrough input, continues on error), then for a matched Lead **Remember Update** (Redis SET `{"status":"updated"}`, 30 day TTL) so a repeated request does not add a second note and task.
14. **Final Result** inspects every write (including the Skipped Converted row) and builds the response with `partnerCheck`; **Respond** returns it.

Shared writer input (Calendly contract, built by **Build Writer Input**; absent values are empty strings):

| Field | Value |
|---|---|
| `lead_id` | Matched Lead, or the Lead just created |
| `rep_email`, `rep_name` | `meeting.hostEmail` (lowercased), `meeting.hostName` |
| `iso_id`, `iso_name` | `lead.csbs__ISO__c` (empty for a protected recent Lead), `isoName` |
| `source_label` | `sourceLabel` |
| `set_owner` | `true` only for owner mode `assigned_host`, and `false` for a recent Lead protected by the partner duplicate check |
| `start_time`, `end_time` | `meeting.startUtc`, `meeting.endUtc` |
| `event_type` | `meeting.eventTypeName` (the event type name) |
| `calendly_uri` | `btc-scheduler:<bookingId>` |
| `invitee_name`, `invitee_email` | `FirstName LastName`, the lowercased `lead.Email` |
| `invitee_phone`, `invitee_company` | `lead.Phone`, `lead.Company` (`Unknown` when empty) |
| `mobile_phone`, `note_text` | `mobilePhone`, `noteText` |
| `write_calendar_event`, `unmapped` | `false`, `false` (BTC Scheduler writes Outlook itself, and every page is configured) |
| `effective_mode`, `is_reschedule`, `created` | From **Decide Action** |
| `existing_iso` | The matched Lead's `csbs__ISO__c` (empty for a created Lead and for a protected recent Lead) |

### Sforce-Auto-Assign

The header is sent on every Lead insert: `TRUE` only when `autoAssign` is true (owner mode `assignment_rules`), `FALSE` otherwise. Salesforce applies the default assignment rule to API inserts unless told not to, which previously re-assigned leads away from the rep they were booked with. Sending `FALSE` explicitly keeps the owner chosen by the app. The Task insert also sends `FALSE`, matching the shared Calendly writer, which also sends `FALSE` on its Lead update.

### Duplicate handling

Verified read-only against production metadata on 2026-10-02:

- **Standard duplicate rules.** `Standard_Lead_Duplicate_Rule` and `Standard_Matching_Rule_for_Leads_on_Accounts` are active on Lead. The workflow does not send `Sforce-Duplicate-Rule-Header`, so a match is returned as `DUPLICATES_DETECTED`; matched Ids are read from `duplicateResult.matchResults[].matchRecords[].record.Id`.
- **DuplicateCheckHandler** (called from the `LeadDuplicateTrigger` before insert/update trigger). It matches on normalized EIN, SSN, cleaned phone and email across Leads, merchant Accounts, Opportunities and Contacts, and blocks with `addError()`. Over the REST API this is `FIELD_CUSTOM_VALIDATION_EXCEPTION` with either "Duplicate <reason> detected. This record matches existing <Object> ... Open here: <org URL>/<Id>" or the "There may be active Opportunities present for this merchant!" warning (which also mentions the Duplicate Check Bypass permission set). Any error message containing "duplicate" (case-insensitive) is classified as `duplicate`; the record Id is taken from the link. The matched record can be a Lead (`00Q`), Account (`001`), Contact (`003`) or Opportunity (`006`); only a Lead Id is returned as `leadId`. Names and owners in the message are not passed back.
- **Allowed with a flag.** The handler lets the insert succeed when the only matches are funded Opportunities, stale Opportunities (which it auto-declines), or when the running user holds the `Bypass_Duplicate_Check` custom permission. In those cases `LeadDuplicateAuditTrigger` attaches a ContentNote titled "Possible Duplicate Detected - <timestamp>" and publishes `Duplicate_Override__e`. No checkbox such as `Is_Duplicate__c` exists on Lead (a numeric `Duplicate_Count__c` does, maintained elsewhere). The workflow reports these as `created`. Make sure the token broker's integration user does **not** hold the bypass permission, or duplicates will be created silently.

In `match_or_create` the email lookup runs first, so a duplicate on email is normally matched and updated instead of rejected. An insert can still be rejected when `DuplicateCheckHandler` matches on phone, EIN or SSN, or matches an Account, Contact or Opportunity; the response is then `duplicate`, as in `create` mode.

### Idempotency

Three layers: the app (`bookings.sf_lead_id` checked before every first-booking send; one job per booking via the unique `(kind, idempotency_key)`, and a reschedule job is keyed by the new booking's id), Redis in n8n (30 days, created, updated and duplicate results), and Salesforce duplicate detection on email. Redis keys in n8n (all 30 days): `btc-scheduler:lead:<bookingId>` (the created, updated or duplicate result; a hit is replayed without calling Salesforce), `btc-scheduler:partner-check:<bookingId>` (the classified partner duplicate check; a retry or replay reuses it) and `btc-scheduler:lead-log:<bookingId>` (`{ ok, id }` of the Skipped Converted row; `ok: true` prevents a second row).

No Lead field holds the booking id today. `External_Lead_ID__c` and `sfleadcaphfprod__External_Lead_ID__c` exist but belong to other integrations and are not reused. **Recommended addition:** a unique, external-id text field `External_Booking_Id__c` on Lead. With it the workflow can add a SOQL lookup before the insert (and the app can map `booking_id` to it).

### Relationship to the Calendly lead flow

The Calendly flow ("Calendly — Lead: Partner ISOs") maps each Calendly event type to an ISO and a mode, matches the invitee's Lead by email and calls the shared writer **Calendly — SF Meeting Booked (shared)** (`yVjvBOx5E3Zc36rX`). This workflow reproduces that for BTC Scheduler pages:

| Calendly | BTC Scheduler |
|---|---|
| Event type mapping `{iso_name, iso_id, mode, write_calendar_event}` | Per page settings: `lead_mode`, ISO (`isoAccountId`), partner display name as `iso_name`; `write_calendar_event` is always `false` |
| Unmapped event types: update only, flagged | Not applicable: only pages with Salesforce on send bookings (`unmapped` is always `false`) |
| Normalize: email lowercased, phone, company, notes question, name split, rep, mobile phone | Done by the app (`lead`, `noteText`, `mobilePhone`, `meeting.host*`); n8n lowercases the email |
| Find Existing Lead (same SOQL and escaping) | **Find Existing Lead** |
| Decide (reschedule means update; open Lead used; converted Lead skipped; create or skip) | **Decide Action** (same rules) |
| Create Lead (rep owner, `Sforce-Auto-Assign: false`) | The original insert path (owner per owner mode) |
| Calls the shared writer | **Write Meeting Booked** (same sub-workflow) |
| `calendly_uri` | `btc-scheduler:<bookingId>` |

The two flows must not act on the same booking. BTC Scheduler bookings never go through Calendly, so they do not overlap. The shared writer's Task node uses the Salesforce credential "n8n API" because of a license gap for the integration user; this workflow's own **Create Task** (`create` mode) uses the token broker. If Task inserts fail there with a license error, switch the **Create Task** node to that credential.

### n8n configuration

- Environment variable: `BTC_SCHEDULER_N8N_SIGNING_SECRET` (same value as the app's `N8N_SIGNING_SECRET`). The Code nodes use `require('crypto')`, which the token broker already relies on (`NODE_FUNCTION_ALLOW_BUILTIN` must include `crypto`).
- Credentials: Redis "api n8n redis" (`4i3m00SkLAc8SzwE`). Salesforce access comes from the "SF Token Broker" sub-workflow; no Salesforce credential is stored on any node of this workflow.
- Field access for the partner extras: the integration user behind the token broker needs read access to `Lead.Last_Note__c`, `OpportunityContactRole`, `Contact.Email` and `Contact.Phone`, and `Opportunity.Last_Note_Days__c` (partner duplicate check), and create access on `Lead_Log_Detail__c` (Skipped Converted row). Verify at import.
- **Caller policies.** Both sub-workflows must accept calls from this workflow's owner:
  - SF Token Broker (`7wen5ULQg7DBlCvC`): its caller policy is `workflowsFromSameOwner`, so this workflow must be owned by the same n8n project as the broker.
  - Calendly — SF Meeting Booked (shared) (`yVjvBOx5E3Zc36rX`): in its workflow settings, "This workflow can be called by" must allow this workflow (workflows from the same owner, with this workflow in the same project, or a list of workflow ids that includes this workflow's id after import). Otherwise **Write Meeting Booked** fails and matched Leads come back as a retryable `error`.
- Workflow settings in the file: the instance's standard error workflow (`Q3Ld5IrQCtGimErY`, also used by the shared writer), caller policy `workflowsFromSameOwner`, and successful execution data not saved, since payloads contain invitee contact details. Check them after an import or an update.

App environment: `N8N_BASE_URL`, `N8N_LEAD_WEBHOOK_PATH`, `N8N_SIGNING_SECRET`, `SF_LEAD_MAX_ATTEMPTS`. Lead modes add no environment variables.

### Updating the live workflow

The live workflow keeps its id `f53rD8OvnumcQXXU` and its webhook path. Do not use Import from File for an update: it creates a second workflow with a new id and the same webhook path (`btc-scheduler/lead`, webhook id `7790ad81-3b7d-5746-8990-7a3df524985e`). Only one active workflow can serve that path, and the id in the table above, and any caller policy that lists workflow ids, would then point at the old copy.

1. **Back up.** Export the current version of `f53rD8OvnumcQXXU` (in the editor: Download; or `GET /api/v1/workflows/f53rD8OvnumcQXXU` with an n8n API key) and keep the file with the change record.
2. **Deactivate** the workflow if it is active. While it is inactive n8n answers 404, and the app keeps the lead jobs and retries them on the lead retry schedule.
3. **Replace in place, keeping the id.** Either `PUT /api/v1/workflows/f53rD8OvnumcQXXU` with the `name`, `nodes`, `connections` and `settings` of `n8n/sf-lead-create.json` (the public API takes only these fields; leave out `pinData`, `meta` and `tags`), or, in the editor, open the workflow, delete all nodes, paste the file's nodes, and set the workflow settings by hand.
4. **Check the result** in the editor:
   - The eight Redis nodes use the credential "api n8n redis" (`4i3m00SkLAc8SzwE`): **Idempotency Lookup**, **Remember Result**, **Remember Update**, **Replay Partner Check**, **Partner Check Lookup**, **Remember Partner Check**, **Lead Log Lookup**, **Remember Lead Log**.
   - **Get SF Token** calls `7wen5ULQg7DBlCvC` and **Write Meeting Booked** calls `yVjvBOx5E3Zc36rX`. No node has a Salesforce credential.
   - Workflow settings as in the file: error workflow `Q3Ld5IrQCtGimErY`, caller policy `workflowsFromSameOwner`, successful executions not saved (`saveDataSuccessExecution: none`), time zone America/New_York.
   - The workflow is still in the project that owns the token broker, and it is the only workflow with the webhook path `btc-scheduler/lead` (no copy was imported).
5. **Test** with Import and test steps 4 to 7 below, through the test URL, while the workflow is still inactive.
6. **Activate** the workflow.
7. **Roll back** if needed: deactivate, put the exported backup back the same way (step 3), check it (step 4) and activate it. The app needs no change: the earlier workflow ignores the partner options it does not know, and a response without `partnerCheck` sends no duplicate notice. Until the new version is back, pages with partner options on get no duplicate notices, no recent Lead protection and no Skipped Converted rows.

### Rollout in two steps

Lead Create goes live in two separately approved steps, so a defect in the Lead Id branch cannot hold up getting Lead Create live. Both replace `f53rD8OvnumcQXXU` in place, as in [Updating the live workflow](#updating-the-live-workflow), with a new backup before each.

1. **Step 1 (launch task #19, checklist item B3).** The reviewed 50-node file, as it is, without Lead Id support. It is the version of `n8n/sf-lead-create.json` before the launch APIs release (commit `0def95a`: `git show 0def95a:n8n/sf-lead-create.json`). The live workflow it replaces is the inactive 36-node version that has never run. Test it on the webhook-test URL with a `Testing__c` Lead (`created`; the same body again returns `existing`; a tampered signature returns 401), clean up, then activate.
2. **Step 2 (launch task #19b, the `leadId` change).** The current `n8n/sf-lead-create.json` (51 nodes: it adds **Check Lead Contact** and the contract 2 handling above). Test it on the webhook-test URL with a `Testing__c` Lead: `leadId` of the test Lead gives `updated` with `matchedBy: "lead_id"`; an unknown Id gives `lead_id_not_found`; a Lead with a different email gives `lead_contact_mismatch` and no write; a timeout followed by a replay is accepted. Then run end-to-end test E13, and only then turn `SF_LEAD_ID_MATCH` on.

Rules: `SF_LEAD_ID_MATCH` must be off whenever the live workflow is the step 1 version or an older backup. After any wrong answer to a `leadId` request, delete that booking's Redis key `btc-scheduler:lead:<bookingId>` before a retry, or the stored answer is replayed.

### Import and test

A first import of a workflow that does not exist yet. To update `f53rD8OvnumcQXXU`, follow [Updating the live workflow](#updating-the-live-workflow) and use steps 4 to 7 here for the tests.

1. In n8n, Workflows, Import from File, select `n8n/sf-lead-create.json`, into the project that owns the SF Token Broker. Confirm the Redis credential bindings (**Idempotency Lookup**, **Remember Result**, **Remember Update**, **Replay Partner Check**, **Partner Check Lookup**, **Remember Partner Check**, **Lead Log Lookup**, **Remember Lead Log**), that **Get SF Token** points at `7wen5ULQg7DBlCvC` and that **Write Meeting Booked** points at `yVjvBOx5E3Zc36rX`.
2. Allow this workflow to call the shared writer (see Caller policies).
3. Set `BTC_SCHEDULER_N8N_SIGNING_SECRET` in the n8n environment and restart n8n if required.
4. Test with the webhook's test URL (`/webhook-test/btc-scheduler/lead`) before activating. Sign a body locally:

   ```bash
   SECRET='<shared secret>'
   BODY='{"idempotencyKey":"<uuid>","bookingId":"<uuid>","mode":"create","isReschedule":false,"lead":{"LastName":"Test","Company":"BTC Scheduler Test","Email":"<test address>","Testing__c":true},"owner":{"mode":"fixed","ownerId":"005..."},"autoAssign":false,"meeting":{"startUtc":"2026-10-05T14:00:00Z","endUtc":"2026-10-05T14:30:00Z","eventTypeName":"Test","hostEmail":null,"hostName":null,"isReschedule":false},"options":{"createTask":false,"createNote":false,"setMeetingBookedFields":false},"noteText":null,"sourceLabel":"BTC Scheduler - Test","mobilePhone":null,"isoName":null,"source":"btc-scheduler"}'
   TS=$(date +%s)
   SIG="sha256=$(printf '%s' "$TS.$BODY" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')"
   curl -sS -X POST "https://api.bigthinkcapital.com/webhook-test/btc-scheduler/lead" \
     -H "Content-Type: application/json" -H "X-BTC-Timestamp: $TS" -H "X-BTC-Signature: $SIG" \
     -H "Idempotency-Key: <uuid>" --data-raw "$BODY"
   ```

   Expected for `create`: `created` with a Lead Id. Sending the same body again returns `existing` with the same Id. A changed body or old timestamp returns 401. A second booking id with the same email returns `duplicate`.
5. Test `match_or_create` with a new booking id, `"mode":"match_or_create"`, the same test email and a real `meeting.hostEmail` (an active Salesforce user): expect `updated` with the test Lead's Id, a "Meeting Booked" note and task on the Lead and a `Lead_Log_Detail__c` row. Repeating the body returns `updated` from Redis without new writes. A new booking id with `"isReschedule":true` adds a "Meeting Booked - Rescheduled" note. With an email that has no Lead, `update_only` returns `skipped` (`no_open_lead`) and `match_or_create` returns `created`.
6. Partner extras, with `Testing__c` Leads only:
   - Duplicate check: send `"options":{..., "partnerDuplicateCheck":true}` with a new booking id and the email of a test Lead. Expect `partnerCheck.kind` `lead_recent` or `lead_stale` with that Lead's Id and `matchedBy: "email"`; with the test Lead's phone in `mobilePhone` and another email, `matchedBy: "phone"`; with an unknown email and phone, `none`. Sending the same body again returns the same `partnerCheck` from Redis. For a recent Lead in `match_or_create`, check that the Lead kept its owner and ISO. Then send a new booking id with `"isReschedule":true`, `"partnerDuplicateCheck":false` and `"partnerProtectLeadId"` set to that Lead's Id: expect `updated`, and the Lead still keeps its owner and ISO.
   - Skipped Converted: with `"options":{..., "logSkippedConverted":true}`, a `match_or_create` body and the email of a converted test Lead, expect `skipped` (`converted_lead`), `problems: []` and one `Lead_Log_Detail__c` row with Outcome `Skipped Converted`, the page ISO and the converted Lead's Id in `Lead_Id_Text__c`. Sending the same body again adds no second row.
7. Run the first live tests in a sandbox, or in production only with approval, using `Testing__c = true` and a recognisable test email, then delete the test Leads, their notes, tasks and `Lead_Log_Detail__c` rows (including `Skipped Converted` rows), and the Redis keys (`btc-scheduler:lead:<uuid>`, `btc-scheduler:partner-check:<uuid>`, `btc-scheduler:lead-log:<uuid>`).
8. Activate the workflow, then turn on Salesforce for one event type and choose its lead handling.

## Lead Actions

Workflow file: `n8n/sf-lead-actions.json` ("BTC Scheduler - SF Lead Actions"), with its sub-workflow `n8n/sf-lead-contact-count.json` ("BTC Scheduler - SF Lead Contact Count"). The app calls it only from the Salesforce lane (`/api/cron/salesforce-jobs`): the Lead owner sync after a host swap, the rep no-show check, and the rep no-show Task. Contract in code: `src/server/salesforce/lead-actions.ts`; client: `postLeadAction()` in `src/server/salesforce/n8n-client.ts`.

### Workflow

- `POST {N8N_BASE_URL}{N8N_LEAD_ACTION_WEBHOOK_PATH}` (default `https://api.bigthinkcapital.com/webhook/btc-scheduler/lead-action`), raw body on, response node. Same signing as Lead Create (`X-BTC-Timestamp`, `X-BTC-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, `Idempotency-Key`), same secret (`BTC_SCHEDULER_N8N_SIGNING_SECRET`, no n8n restart), 300 second window, constant-time compare. 503 when the secret is unset, 401 on a missing raw body or a stale or wrong signature.
- Lives in the same project as the Token Broker (`tPYBDOQFrX8Bp1vZ`, the broker and the shared writer allow callers from the same owner only), folder "book.bigthinkcapital.com", **inactive** until the release window.
- Every Salesforce call uses the broker's bearer token (acting as the "n8n integration" user, which already changes owners, creates Tasks and reads `LeadHistory`). No Salesforce credential on any node. Every write sends `Sforce-Auto-Assign: FALSE`. No Phone or Email writes. The shared writer and the Token Broker are not changed.
- Settings: error workflow `Q3Ld5IrQCtGimErY`, caller policy `workflowsFromSameOwner`, `saveDataSuccessExecution: none` and `saveDataErrorExecution: all` during the pilot, so failures of a new workflow can be debugged. Its requests, node outputs and responses hold Ids, picklist values, times and employee emails only. Review the setting once `notify` is stable.
- The sub-workflow reads a merchant's email, so it keeps no execution data of any kind (`saveDataSuccessExecution: none`, `saveDataErrorExecution: none`, `saveManualExecutions: false`), has no webhook and never needs to be active. It takes `{ leadId, token }` and returns `{ openLeads, contacts }` only (both 0 when the Lead has no Email).

### Contract

Headers as above. The envelope is validated before any SOQL is built (the rules of the app's `leadActionRequestSchema`); an invalid body answers 400 with field names only.

```json
{ "source": "btc-scheduler", "contract": 1, "action": "change_owner",
  "idempotencyKey": "8 to 200 characters, equal to the Idempotency-Key header",
  "bookingId": "uuid", "leadId": "00Q, 15 or 18 characters" }
```

Datetimes must match `^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$`; emails are escaped; unknown actions and fields are rejected. The answer is always JSON `{ status, action, leadId, reason, error, retryable, problems, replayed }`: HTTP 200 for every non-error status, 422 for `error` with `retryable: false`, 503 for `error` with `retryable: true` (Salesforce or the broker unavailable, `in_flight`), 400 for an invalid body, 401 for a bad signature. Answers carry Ids and picklist values only, never names, emails or merchant data. App timeouts: 10 seconds for `lead_status`, 15 seconds for writes. Classification is the same as for Lead Create (401 and 404 retried, 400, 413 and 422 permanent, 429 honours `Retry-After`, 5xx and timeouts retried); transient failures also feed the circuit breaker.

| Action | Purpose | Notes |
|---|---|---|
| `change_owner` | Set the Lead owner to a host after a swap, and move the open "Meeting Booked" Task | Request adds `newOwner { email, sfUserId }`, `acceptableOwners` (1 to 20 people who have been hosts of the booking or the bookings it was rescheduled from), `moveMeetingTask`, `overrideOwnerGuard`, `meeting { startUtc, endUtc }`. Statuses `updated`, `unchanged`, `skipped`, `error` |
| `lead_status` | Read-only snapshot for the rep no-show check | Request adds `since` (the meeting start) and `rep { email, sfUserId }`. Never writes; no Redis |
| `create_task` | Write the completed "BTC Scheduler: Rep No-Show" Task on the Lead | The caller sends no free text. Statuses `created`, `existing`, `skipped`, `error` |
| `clear_task` | Rename that Task to "(cleared)" | Request adds `taskId` (00T). Statuses `cleared`, `skipped`, `error` |

**`change_owner` steps.** Resolve the new owner strictly (`SELECT Id, Username FROM User WHERE (Username = '<e>' OR Email = '<e>') AND IsActive = true AND UserType = 'Standard'`; more than one row prefers the one whose Username equals the email, still more than one is `owner_ambiguous`, none `owner_not_found`; an `sfUserId` override is verified as an active Standard user instead). Refuse the parking owner `005Hp00000j5OGEIA2` (`skipped: parking_owner`). Resolve the acceptable owners broadly (every user, active or not and of any type, whose Email or Username equals a host's email, plus override Ids). Read the Lead (`queryAll`): deleted gives `lead_merged` (with `MasterRecordId`) or `lead_not_found`; converted gives `converted_lead`; Status "Hot Lead" gives `skipped: hot_lead`; a current owner that is none of the acceptable Ids, a queue (00G) or the integration user gives `skipped: owner_changed_elsewhere` (skipped only when `overrideOwnerGuard` is not set); an owner that already is the new owner is `unchanged`, otherwise PATCH `OwnerId`. With `moveMeetingTask` the open Tasks (`WhoId` the Lead, Subject "Meeting Booked", open, `rcsfl__call_start_time__c` equal to the start, owned by an acceptable owner) move to the new owner, also when the Lead was `unchanged`, so an earlier half-done sync is completed. The owner is read back (`ownerApplied`); if a Salesforce flow re-routed the Lead, the booking page says so. Reasons are shown in Admin > Salesforce jobs and on the booking's Salesforce card.

**`lead_status` queries.** The Lead (`Id, IsDeleted, MasterRecordId, IsConverted, OwnerId, Status, csbs__Status_Detail__c, Meeting_booked_time__c, Meeting_No_Show_Date_Time__c, Last_Status_Change_Date_Time__c, Last_Status_Detail_Change__c`), `LeadHistory` for `Status`, `csbs__Status_Detail__c`, `leadConverted` and `Owner` since the meeting start (limit 200; the creator's user type is read with `TYPEOF CreatedBy WHEN User THEN UserType`, because `CreatedBy.UserType` cannot be selected directly on `LeadHistory`; Owner changes arrive as two rows, an `EntityId` row and a `Text` row, and only the `EntityId` rows are kept), the rep's users (by Username or Email, any state, plus the override Id), and, through the sub-workflow, the number of other open Leads and of Contacts that share the Lead's email. A change is classified `integration` when its author is the n8n integration user, the Merchant Portal Integration Admin user or an `AutomatedProcess` user, otherwise `user`. `owner.atStart` is the old value of the earliest Owner row since the start, or the current owner when there is none. The answer holds the Lead's picklist values and times, `rep.userIds`, the counts, the changes (Ids only for Owner rows) and `truncated`; any missing or malformed safety field makes `truncated` true, which the app treats as unusable history.

**`create_task` and `clear_task`.** The Task is built in n8n: Subject "BTC Scheduler: Rep No-Show [<bookingId>]" (never "Meeting Booked"), `WhoId` the Lead (a converted Lead gets `skipped: converted_lead`, never a Task on a Contact or Opportunity), `OwnerId` the resolved rep (omitted with the problem `owner_not_found` when not resolved), Status Completed, Priority Normal, Type Other, `TaskSubtype` Task, `ActivityDate` the meeting date in the given zone, no `rcsfl__*` fields, and a description with the scheduled time and the rule. This avoids every Task-triggered Salesforce flow (the missed-meeting check needs the Subject "Meeting Booked"; Lead Auto Notes needs `TaskSubtype` Call). A duplicate guard that survives Redis loss runs before the insert: `SELECT Id, Subject FROM Task WHERE WhoId = '<lead>' AND Subject IN ('BTC Scheduler: Rep No-Show [<bookingId>]', 'BTC Scheduler: Rep No-Show (cleared) [<bookingId>]') LIMIT 1`; a hit answers `existing` (with `cleared: true` for the cleared Subject). `clear_task` renames the Subject and appends "Cleared by an admin on <date>." to the description; a missing Task is `skipped: task_not_found`.

### Idempotency

Writes (`change_owner`, `create_task`, `clear_task`) store the final outcome in Redis under `btc-scheduler:lead-action:<idempotencyKey>` (30 days); a replay returns it with `replayed: true`. Only outcomes that cannot change are stored: `updated`, `unchanged`, `converted_lead`, `lead_not_found`, `lead_merged` (change_owner); `created`, `existing`, `skipped: converted_lead` (create_task); `cleared`, `skipped: task_not_found` (clear_task). Mapping and state skips (`owner_not_found`, `owner_ambiguous`, `parking_owner`, `owner_changed_elsewhere`, `hot_lead`) and retryable errors are not stored, so a retry after the cause is fixed is evaluated again. An in-flight key `btc-scheduler:lead-action:inflight:<idempotencyKey>` (`SET NX EX 120`) makes a concurrent retry answer 503 `in_flight`. Insert and PATCH nodes do not retry inside n8n; the app retries the whole request.

### Import and test

1. Import `n8n/sf-lead-contact-count.json` first, into the project that owns the SF Token Broker, folder "book.bigthinkcapital.com". Then import `n8n/sf-lead-actions.json` and put the sub-workflow's id in the **Count Other Records** node in place of `REPLACE_WITH_SF_LEAD_CONTACT_COUNT_ID`. Keep both inactive (the sub-workflow never needs to be active).
2. Check the settings above, that **Get SF Token** points at `7wen5ULQg7DBlCvC` and that no node has a Salesforce credential.
3. Before the files are frozen, run the read-only SOQL of the workflow once on a `Testing__c` Lead: `pnpm exec tsx scripts/n8n-sf-lead-actions-prefreeze-soql.ts --lead <Lead Id> --run` (the query strings are taken from the workflow files; add `--go-live` for the field history, permission set, duplicate setting and partner visibility checks, and `--users <file>` to compare the strict owner rule with Lead Create's plain email rule). Then test through the webhook-test URL (`/webhook-test/btc-scheduler/lead-action`) with one `Testing__c` Lead and signed requests (sign as in the Lead Create test):
   - `lead_status`: values and changes match what Salesforce shows, actors resolve through `TYPEOF`, integration changes are marked `integration`, `owner.atStart` and `rep.userIds` are right, the counts come back, and the sub-workflow keeps no execution data.
   - `change_owner` to a test rep and back: two Owner history rows by the integration user, `ownerApplied: true`, the open "Meeting Booked" Task moved; a replay answers `replayed: true`; a guard mismatch answers `owner_changed_elsewhere` and is not stored (a retry after fixing the owner succeeds).
   - `create_task` twice with the same key, then once with the Redis key deleted: one Task, answers `created`, then `replayed`, then `existing`. No Slack missed-meeting message and no Lead Auto Notes callout is fired.
   - `clear_task` on that Task: Subject and description updated; `create_task` with the Redis key deleted then answers `existing` with `cleared: true`.
   - A tampered signature and a stale timestamp: 401.
4. Clean up the same day: the test Lead, Tasks, notes, `Lead_Log_Detail__c` rows, and the Redis keys `btc-scheduler:lead:<id>` and `btc-scheduler:lead-action:<key>`.
5. Activate Lead Actions in the release window. While it is inactive n8n answers 404: the app's Salesforce lane retries, and after five transient failures in a row the `n8n_lead_actions` circuit breaker pauses these jobs (no attempts used); activate it and retry any dead ones in bulk from Admin > Salesforce jobs.

Salesforce dependencies of these actions are in [`salesforce-changes.md`](salesforce-changes.md) ("Launch APIs: dependencies, no metadata changes").

## Queue snapshot poller

File: `n8n/sf-queue-snapshot-poller.json`. Workflow name: `BTC Scheduler - SF Queue Snapshot Poller`. Target instance: `https://api.bigthinkcapital.com`.

The poller is the source of truth for Salesforce Queue membership. Every 2 minutes it reads the members of every queue linked to a BTC Scheduler team and posts a full snapshot to the app, which diffs it against `team_members` (see PLAN 4.5). A push from Salesforce is optional (see `docs/salesforce-changes.md`).

### Flow

```
Every 2 Minutes ─────────────────────────────┐
Sync Now Webhook → Verify Sync Now Signature │
  → Signature Valid? ── no → Respond 401     │
                    └─ yes → Respond 202 ────┤
                                             ▼
Sign Linked Queues Request → Get Linked Queues → Has Linked Queues? (no: stop)
  → Build Queue Member Query → Get SF Token (SF Token Broker 7wen5ULQg7DBlCvC)
  → Query Queue Members (paginated) → Collect Members → Has Nested Groups?
       ├─ yes → Query Nested Group Members (paginated) ─┐
       └─ no ───────────────────────────────────────────┤
                                                        ▼
                                    Query Users (paginated, execute once)
  → Build Signed Snapshot → Post Snapshot
```

| Node | Purpose |
|---|---|
| Every 2 Minutes | Schedule Trigger, every 2 minutes. |
| Sync Now Webhook | `POST /webhook/btc-scheduler/queue-sync-now`, raw body enabled, responds through a Respond to Webhook node. Called by the app's "Sync now" admin button (`requestSyncNow`). |
| Verify Sync Now Signature | Checks `X-BTC-Timestamp` (5-minute window) and `X-BTC-Signature` (`sha256=` HMAC of `"<timestamp>.<raw body>"`) with `$env.BTC_SCHEDULER_N8N_SIGNING_SECRET`, using a constant-time compare. Invalid requests get 401 and stop. Valid ones get 202 and continue with a normal poll. There is no nonce store here: a replayed request within 5 minutes only causes one extra poll. |
| Sign Linked Queues Request, Get Linked Queues | `GET {BTC_SCHEDULER_BASE_URL}/api/sync/linked-queues`, HMAC-signed over an empty body with `$env.BTC_SCHEDULER_SIGNING_SECRET`. Returns `{ "queueIds": [...] }` for teams whose membership source is not `manual`. |
| Has Linked Queues? | Stops when the list is empty. |
| Get SF Token | Execute Workflow on `SF Token Broker` (`7wen5ULQg7DBlCvC`), no inputs. Later nodes send `Authorization: Bearer {{ $('Get SF Token')... .json.access_token }}`. |
| Query Queue Members | `GET /services/data/v60.0/query?q=SELECT GroupId, UserOrGroupId FROM GroupMember WHERE GroupId IN (...)`. Pagination follows `nextRecordsUrl` until `done` is true (100 pages maximum). |
| Collect Members | Splits members into users (`005...`) and nested groups (`00G...`), and builds the next two queries. |
| Query Nested Group Members | Runs only when a queue contains a public group. Reads that group's members. One level of nesting is expanded. Members that are themselves groups are skipped and counted in `skippedNested`. Roles, roles-and-subordinates and territories are not expanded. |
| Query Users | `SELECT Id, Email, IsActive FROM User WHERE Id IN (SELECT UserOrGroupId FROM GroupMember WHERE GroupId IN (<queues and nested groups>))`, paginated, executed once. |
| Build Signed Snapshot | Builds `{ snapshotId, takenAt, queues: [{ queueId, members: [{ sfUserId, email, isActive }] }] }`. Every linked queue is present, with `members: []` when it is empty, so the app can apply its empty-queue safety rail. Inactive users are sent with `isActive: false`; the app treats them as removed. Signs the exact body string and uses `snapshotId` as `X-BTC-Nonce`. |
| Post Snapshot | `POST {BTC_SCHEDULER_BASE_URL}/api/sync/queue-snapshot` with the signed raw body. A non-2xx response fails the node, so the workflow's error workflow runs. Not retried, because the nonce may only be used once; the next run 2 minutes later retries naturally. |

Why the extra user query: `GroupMember` has no `User` relationship in SOQL, so `SELECT User.Email, User.IsActive FROM GroupMember` is rejected by Salesforce ("Didn't understand relationship 'User'"). This was verified against the production org on 2026-10-02.

### Environment variables (n8n)

| Variable | Value |
|---|---|
| `BTC_SCHEDULER_BASE_URL` | App origin, for example `https://book.bigthinkcapital.com` (no trailing slash). |
| `BTC_SCHEDULER_SIGNING_SECRET` | Same value as the app's `SF_SYNC_SIGNING_SECRET`. Signs `linked-queues` and `queue-snapshot` requests. |
| `BTC_SCHEDULER_N8N_SIGNING_SECRET` | Same value as the app's `N8N_SIGNING_SECRET`. Verifies "Sync now" requests and lead requests (BTC Scheduler - SF Lead Create) from the app. |
| `SF_INSTANCE_URL` | Optional. Defaults to `https://bigthink.my.salesforce.com`. |

The Code nodes use `require('crypto')`, which must be allowed (`NODE_FUNCTION_ALLOW_BUILTIN=crypto`, already the case for the token broker's JWT signing).

### App endpoints

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /api/sync/linked-queues` | HMAC over empty body | |
| `POST /api/sync/queue-snapshot` | HMAC + `X-BTC-Nonce` (required, single use) | Body at most 2 MB. Returns `{ ok, snapshotId, teams: [{ teamId, status, reason?, counts?, events, reassignJobs, alertId? }], rejectedQueueIds }`. `status` is `applied`, `blocked` (safety rail), `skipped` or `error`. Returns 422 when none of the queues is linked, 409 on a reused nonce, 401 on a bad or stale signature, and 500 when any team failed (other teams are still applied). |

Responses contain counts only, never emails.

### Import and activate

1. In n8n, Workflows > Import from File, choose `n8n/sf-queue-snapshot-poller.json`.
2. Confirm `Get SF Token` points at `SF Token Broker` (`7wen5ULQg7DBlCvC`).
3. Settings: the error workflow is set to `Q3Ld5IrQCtGimErY` (the error workflow used by the token broker). Change it if a different one should be alerted. Successful executions are not saved, to avoid storing employee emails in execution history.
4. Set the environment variables above and restart n8n if they are read at start-up.
5. Run once manually and check that `Post Snapshot` returns `ok: true`. Then activate.

Edits to `n8n/sf-queue-snapshot-poller.json` must keep `tests/unit/n8n-queue-poller-workflow.test.ts` green: it runs the workflow's signing Code nodes and posts their output to the real `/api/sync/queue-snapshot` route handler.

### Operations

- Staleness: the app's `/api/cron/queue-sync-health` cron (every 10 minutes) marks a queue-driven team `stale` and raises one `sync_stale` alert when no snapshot has arrived for `QUEUE_POLL_STALE_MINUTES` (default 10). The next applied snapshot resolves it.
- Safety rail: when a snapshot would pause more than the team's `mass_removal_threshold_pct` of its active queue members, or a linked queue that previously had members comes back empty, nothing is applied, the team's `sync_health` becomes `blocked`, and a `mass_removal_blocked` alert is raised (updated, not duplicated, on later polls). An admin can resolve the alert with "approve", which lets the next snapshot within 30 minutes apply once.
- Unlinking a queue does not change members immediately. The next snapshot pauses members who were only in that queue, subject to the safety rail.

## Account manager lookup (home page)

File: `n8n/account-manager-lookup.json`. Workflow name: `BTC Scheduler - Account Manager Lookup`. Used by the public home page (`/api/public/lookup` in the app) to find where a visitor belongs. The full contract, the routing rules and the setup steps are in [`docs/home-page.md`](home-page.md).

### Flow

```
Lookup Webhook (Header Auth) → Validate Email → Email Valid? ── no → Respond (400 invalid_email)
  → Get SF Token → Query Opportunities → Query Leads → Shape Response → Respond (200, or 502 lookup_failed)
```

- Request: `POST /webhook/btc-scheduler/lookup`, `Authorization: Bearer <token>`, body `{ "email": "..." }`. The webhook's Header Auth credential **BTC Scheduler lookup token** (header name `Authorization`, value `Bearer <token>`) checks the token; the app sends the same token from `N8N_LOOKUP_TOKEN`.
- Opportunities: `csbs__Owner__r.Email` or `csbs__Owner_2__r.Email` equal to the email, open or in the stages Funded and Renewal Prospecting, newest first, at most 50. Leads: unconverted, with that email, newest first, at most 10. The email is escaped for SOQL like the lead workflow (backslash first, then the single quote).
- Response: `{ opportunities: [{ open, renewal, funded, lastModified, owner, renewalCloser, book }], leads: [{ createdAt, owner }] }`. No Salesforce Ids, names, stages or merchant fields.
- Each query has a 4-second timeout and no retries: the app waits at most 5 seconds and routes the visitor as new on any failure.
- Settings: execution data is not saved, for successful, failed or manual executions (requests contain merchant emails); callable only by workflows from the same owner; error workflow `Q3Ld5IrQCtGimErY`.

### Import and activate

1. Import the file into Mike Perticone's personal project, folder **book.bigthinkcapital.com**.
2. Create the Header Auth credential **BTC Scheduler lookup token** (header name `Authorization`, value `Bearer <token>`, a token of at least 32 characters) and select it on **Lookup Webhook**. The file carries the placeholder credential id `REPLACE_WITH_CREDENTIAL_ID`.
3. Set the same token as `N8N_LOOKUP_TOKEN` in BTC Scheduler **Admin > Settings**.
4. Confirm that **Get SF Token** points at `7wen5ULQg7DBlCvC`, activate the workflow, and check it with **Admin > Home page routing > Test an email**.

App environment: `N8N_BASE_URL`, `N8N_LOOKUP_WEBHOOK_PATH` (default `/webhook/btc-scheduler/lookup`), `N8N_LOOKUP_TOKEN`.

## SF user headshots

File: `n8n/sf-user-headshots.json`. Workflow name: `BTC Scheduler - SF User Headshots`. Read-only. Supplies the photo URLs that the app copies into `app.users.photo_url` (`src/server/salesforce/headshots.ts`), daily from `/api/cron/headshot-sync` (09:41 UTC, `vercel.json`) and on demand from **Admin > Users > Sync headshots now**.

### Flow

```
Headshot Webhook → Verify Signature → Signature Valid? ── no → Respond 401
  → Get SF Token → Query Users (paginated) → Shape Response → Respond 200
```

- Request: `POST /webhook/btc-scheduler/user-headshots`, body `{ "source": "btc-scheduler", "contract": 1, "requestedAt": "..." }`, signed like the other app-to-n8n requests (`X-BTC-Timestamp`, `X-BTC-Signature` over `"<timestamp>.<raw body>"` with `N8N_SIGNING_SECRET`; verified with `$env.BTC_SCHEDULER_N8N_SIGNING_SECRET`; 5-minute tolerance).
- Query: `SELECT Email, Headshot_Photo__c, User_Photo_URL__c FROM User WHERE IsActive = true AND UserType = 'Standard'`.
- Response: `{ "users": [{ "email": "...", "headshotPhotoUrl": "..." | null, "userPhotoUrl": "..." | null }] }`. Emails are lowercased. No Salesforce Ids or other fields.

### What the app stores

- `Headshot_Photo__c` is used when usable, else `User_Photo_URL__c`. A website image-proxy URL (`https://www.bigthinkcapital.com/_next/image?url=<encoded url>&w=384&q=75`) is replaced by its inner `url`.
- A URL is usable only when it is https, has no port or credentials, is on a host the Content-Security-Policy `img-src` allows (`src/lib/image-hosts.ts`, today `*.supabase.co`; `next.config.ts` builds `img-src` from the same list), and is not the Salesforce default avatar (`/profilephoto/005/...`, `lightning_blue_profile_avatar`). Other hosts, such as `bigthinkcapital.com/wp-content`, are ignored.
- Users are matched by lowercased email. `photo_url` is updated only when the value differs, and `photo_source` is set to `salesforce`. A user whose `photo_source` is `manual` is never changed. Without a usable Salesforce value the stored photo stays; the sync never clears a photo.
- Each run writes one `user.headshot_sync` audit entry with the counts and each changed user's before and after URL, in the transaction of the updates. A failed read changes nothing; the cron records it in Admin > Errors and the admin button shows the reason.

To keep a photo set by hand, set `photo_source = 'manual'` on that user (SQL).

### Import and activate

1. Import the file into the same project and folder as the other BTC Scheduler workflows.
2. Confirm that **Get SF Token** points at `7wen5ULQg7DBlCvC` and that `BTC_SCHEDULER_N8N_SIGNING_SECRET` is set (it already is for Lead Actions and the queue poller).
3. Activate the workflow, then use **Admin > Users > Sync headshots now** and check the message and the `user.headshot_sync` entry in the audit log.

App environment: `N8N_BASE_URL`, `N8N_HEADSHOT_WEBHOOK_PATH` (default `/webhook/btc-scheduler/user-headshots`), `N8N_SIGNING_SECRET`. No new secret.

## Known limitations and follow-ups

- **Lead create timeout race.** The lead workflow writes its Redis idempotency record only after the Lead insert succeeds. If a request takes longer than the app's 20-second timeout, the app retries while the first execution may still be running, and a second Lead can be inserted (Salesforce duplicate rules and `DuplicateCheckHandler` usually catch it). Recommended change at import time: as the first step after signature verification, set an "in-flight" key `btc-scheduler:lead-inflight:<bookingId>` with a short TTL (for example 120 seconds) only if it does not already exist (Redis `SET ... NX EX`, available through the Redis node's custom command or a Code node), and respond `{status: "error", retryable: true}` when it already exists. A booking-ID custom field on Lead (for example `External_Booking_Id__c`, unique, external ID) would also allow a SOQL idempotency check and is recommended.
- **Lead update timeout race.** The same window applies to the update path: **Remember Update** runs after the shared writer returns. If the app times out and retries while the first execution is still in the writer, the Lead can receive a second Meeting Booked note and task. The in-flight key above covers this path too. A shared writer that fails outright is reported as a retryable `error`, and a retry can repeat the writes that had already succeeded.
- **Shared writer contract.** The shared writer's output fields (`ok`, `skipped`, `problems`, `patch_ok`, `note_ok`, `task_ok`, `rep_resolved`) are read as described above. If its contract changes, update **Final Result** and **Build Writer Input** in this workflow.
- **Converted and skipped invitees.** A booking whose invitee only has a converted Lead, or that has no open Lead in update-only mode, is skipped without any write to the Lead; the job result names the converted Lead. A page with **Log skipped converted Leads in Salesforce** on also gets a `Lead_Log_Detail__c` row (Outcome `Skipped Converted`) for a converted-Lead skip ([`docs/partner-extras.md`](partner-extras.md)). Calendly flags unmapped bookings for review; BTC Scheduler has no such queue, so admins review skipped jobs on Admin > Salesforce lead jobs.
- **Queue IDs.** The app normalizes queue IDs to 18 characters when an admin links them. The poller only accepts 18-character IDs.
- **Not yet imported.** Neither workflow has been imported or run on api.bigthinkcapital.com. Confirm the Webhook node's raw-body option and the HTTP Request pagination settings on the live instance during import. Both workflows must live in the same n8n project as the SF Token Broker, which only accepts calls from workflows with the same owner, and the lead workflow must also be allowed to call the shared Meeting Booked writer.
- **Offline tests.** `tests/unit/n8n-sf-lead-workflow.test.ts` checks the node graph and runs the Code nodes of the lead workflow with stand-ins for the n8n globals (decision rules, SOQL escaping, writer input, response contract, and the Lead Id branch: `contract: 2`, the contact mismatch branch that reaches no write node, the partner check on the Lead found by Id, and replays that return `matchedBy`). `tests/unit/n8n-sf-lead-actions-workflow.test.ts` does the same for Lead Actions and its sub-workflow (node graph, signature, per-action validation, the exact SOQL strings, every response branch, Redis storage of final outcomes only, the Task Subject). `tests/unit/n8n-lookup-workflow.test.ts` does the same for the account-manager lookup (email validation, SOQL escaping, response shape, no Ids leaked). `tests/unit/n8n-queue-poller-workflow.test.ts` checks the poller workflow against the app's signing code and the queue-snapshot route handler (Sync now requests from the app are verified, and the signed snapshot is accepted once). Edits to any of the workflow files must keep these tests green. They do not replace a test run on the n8n instance.
- **Account manager lookup not yet imported.** Confirm on the live instance that the relationship fields `csbs__Owner__r`, `csbs__Owner_2__r`, `Renewal_Closer__r` and `Account.Renewal_Book__c`, and `Is_Renewal_Type__c`, are readable by the integration user behind the SF Token Broker, and that the Lead `Owner` fields (`Type`, `Email`, `IsActive`) resolve for queue owners.
