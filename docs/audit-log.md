# Audit log

`app.audit_log` is an append-only record of settings changes and booking activity (BTCSCHED-46, 47, 48). Entries are written with `writeAudit()` or `writeAuditDiff()` (`src/server/audit.ts`) in the same transaction as the change, so an entry exists exactly when the change committed. `app_user` can insert and select entries but never update or delete them.

Each entry has:

| Column | Meaning |
|---|---|
| `created_at` | When the change committed |
| `actor_user_id` | The signed-in user who made the change; null for invitees and the system |
| `action` | What happened, for example `event_type.update` or `booking.cancel` |
| `entity_type`, `entity_id` | What changed |
| `before`, `after` | Only the fields that changed, with their old and new values |
| `via` | The channel: `web`, `api`, `mcp`, `sync`, `system` (jobs and webhooks) or `public` (an invitee on the public booking pages) |
| `ip_hash` | Salted hash of the client IP for web changes; raw IPs are never stored |
| `impersonator_user_id` | The admin who was signed in as the actor (**Admin > Users > Sign in as**); null otherwise. Set by the column default from `app.impersonator_id`, which `withUser()` sets for its transaction, or by `writeAudit()` from the audit context (`impersonatorUserId`) for service-connection writes |

## Settings changes (BTCSCHED-46)

Settings changes record only the fields that changed. `writeAuditDiff()` compares a before and an after snapshot with `changedFields()` and writes nothing when nothing changed.

| Area | Action | Entity | Fields |
|---|---|---|---|
| Booking page editor | `event_type.update` | `event_type` | Name, slug, description, branding, durations, location, schedule, buffers, notice, limits, round-robin settings, active and listed flags, inheritance overrides, booking questions (keyed by question key) and team hosts (keyed by member email) |
| Booking page reminders | `event_type.update_reminders` | `event_type` | Merchant and agent reminder offsets and channels |
| Booking page reminders in bulk | `event_type.update_reminders_bulk` | `event_type` (entity id null) | One entry written by migration `20261203180000_merchant_sms_default.sql` (no actor, `system`) when it turned merchant texts on: the old and new column default of `merchant_reminder_channels`, `added: "sms"` and `pagesUpdated`. No page or person details. See `docs/reminders.md` |
| Weekly hours | `availability.weekly_update` | `availability_schedule` | Time zone and weekly rules |
| Date overrides | `availability.override_set`, `availability.override_remove` | `availability_schedule` | The date and its intervals |
| Time off | `time_off.create`, `time_off.delete` | `time_off` (entity id is the block id) | `user_id`, `starts_at`, `ends_at` (UTC ISO), `all_day`. The note is never stored. Written by `src/server/time-off/index.ts`, for the person's own blocks and for admins acting on anyone's, on the web or through the time off API and MCP tools (`via` `api` or `mcp`) |
| Booking preferences | `user_settings.update` | `user_settings` | Outlook statuses that block time, daily cap, conflict policy, host email notices, SMS number (masked) |
| Team settings | `team.settings_update` | `team` | Outlook conflict policy, removal policy, mass-removal threshold |
| Team member settings | `team.member_update` | `team_member` | Weight, priority tier, daily cap |
| Queue sync settings | `team.sync_settings.update` | `team` | Roster source, removal policy, mass-removal threshold |
| Salesforce settings | `sf_settings.update`, `sf_settings.toggle` | `event_type_sf_settings` | Each lead setting, inheritance and provenance, including the per-page owner sync setting `syncOwnerOnHostChange` ("Change the Salesforce Lead owner when the host changes") and the partner extras (`logSkippedConverted`, `partnerNotifyLeadCreated`, `partnerDuplicateCheck`, `partnerEmailTo`, `partnerEmailBcc`, `partnerEmailReplyTo`; see `docs/partner-extras.md`). Partner addresses are stored masked (`p***@example.com`, `maskEmail()`), because managers can read the audit log and the addresses are admin-only; the diff is taken on the real values, so a change of address is recorded even when the masks match. Also written for every page a bulk apply changes |
| Salesforce settings in bulk | `sf_settings.bulk_apply` | `event_type_sf_settings` (entity id null) | One entry per run: the target, `replaceExisting`, the template (including the ISO and the six partner extras fields, with the partner addresses masked), and the ids of the pages created, replaced, kept and no longer in the target, and of the replaced pages that kept their own partner extras (`keptPartnerExtras`). See `docs/n8n-workflows.md` ("Bulk settings") |
| Slack channel | `slack_channel.updated` (and created, removed, dry run) | `team_slack_channel` | Mode, protected users, notice channel |
| Partner branding | `team.page_settings_update`, `team.logo_*` | `team` | Page settings; logo metadata |
| Users and roles | `user.role_change`, `user.promote_admin`, `user.demote_admin`, `user.update`, `user.deactivate`, `user.reactivate` | `user` | Role, name, active state. A deactivation in Admin > Users (`user.deactivate`) or through the API (`user.update`) also records `sessionsEnded`, `apiKeysRevoked` and `oauthTokensRevoked`; a reactivation records them when it revoked something a request in flight had created. See `docs/runbook.md` ("Offboarding") |

Event-style entries:

| Area | Action | Entity | Contents |
|---|---|---|---|
| Dead job retry (Admin overview, booking page) | `job.retry` | `job` | Before: status, max attempts, last error (redacted). After: status, kind, attempts, max attempts, booking id. Outlook event and email jobs only |
| Salesforce lead job retry | `sf_lead_job.retry` | `job` | Before: status, max attempts, last error. After: status, attempts, max attempts, booking id |
| Salesforce lead job bulk retry | `sf_lead_job.retry_bulk` | `job` (entity id null) | The booking filter, the re-queued job ids, the skipped jobs with their reason, and whether more remain. Each re-queued job also gets `sf_lead_job.retry` |
| Salesforce job retry | `sf_job.retry` | `sf_job` | A single dead or failed job of the Salesforce lane (owner sync, rep no-show check, follow-up or Task), retried from Admin > Salesforce jobs. Admin-only. `sf_lead_job.retry` stays for `sf_lead_create` |
| Salesforce jobs retried in bulk | `sf_job.retry_bulk` | `sf_job` (entity id null) | Kind, date range, and the retried and refused counts. Admin-only |
| Salesforce headshot sync | `user.headshot_sync` | `user` (entity id null) | One entry per run (daily cron, `via` `system`, or Admin > Users > Sync headshots now): `sfUsers`, `updated`, `unchanged`, `skipped`, `skippedManual`, `skippedNoPhoto`, `unmatched`, and `changes` with each updated user id and its photo URL before and after. No emails. See `docs/n8n-workflows.md` ("SF user headshots") |
| Salesforce user override | `user.salesforce_link` | `user` | `before.linked` and `after.linked` (whether a Salesforce user override is set for a person; Admin > Users > More actions > Salesforce user…), and `after.replaced` when one override replaced another. Never the Salesforce Id, because managers can read the audit log |
| Forced host change | `booking_swap.detail` | `booking_swap` (entity id is the swap id) | Written with a forced swap (Assign anyway, `force: true`): the booking id, the reason (3 to 500 characters) and the overridden conflicts with their times. Readable by admins only, not by managers. The booking's own `booking.reassign` entry carries only collapsed conflict codes |
| Salesforce owner override | `booking_swap.owner_override` | `booking_swap` | The reason an admin gave when re-syncing the Salesforce owner with "Override the Salesforce owner change". Readable by admins only |
| Rep no-show dispute | `rep_no_show.dispute` | `rep_no_show` | A merchant no-show was marked while a rep no-show was active. Written by the marking function itself, so the merchant mark's own history entry never names the rep record |
| Rep no-show in `record` mode | `rep_no_show.recorded`, `rep_no_show.clear`, `rep_no_show.keep` | `rep_no_show` | The shadow record, and its clearing or keeping by an admin. Kept out of the booking history, so a rep who can read the booking never sees them. The audit log is readable by managers and admins, who may also read `record` rows |
| Calendly go-live | `import.calendly.go_live` | `import`, `team` or `user` | Scope, page ids taken live, `skippedNotConnected` (Take everything live) and `liveWithoutCalendar` (rep or team pages taken live without a connected host) |
| Sign in as (Admin > Users) | `user.impersonate_start`, `user.impersonate_end` | `user` (the person signed in as) | Actor: the admin, `web`. Start: `targetRole`, `expiresAt`. End: `reason` (`returned`, `signed_out`, `expired`, `replaced`) and `durationSeconds`. A row ended as `invalid` (the admin or the person lost their role or was deactivated, or the cookie came with another session) gets no end entry |

Other event-style entries (team admins added or removed, queues linked, API keys, OAuth clients, callback URLs, imports) are unchanged.

**Secrets.** Tokens, keys and secrets are never passed to the audit log. As a safety net, `writeAudit()` replaces the values of secret-looking keys (`secret`, `password`, `access_token`, `refresh_token`, `manage_token`, `token_hash`, `token_enc` and similar) with `[redacted]`. Only scalar and array values are redacted: when such a key holds an object, the object is searched instead, and keys containing `@` or whitespace are never treated as secret names. This keeps maps keyed by data (team hosts by member email, booking questions by question key, overrides by date) readable, for example a host `signing.desk@...` or a question `signing_authority`. Phone numbers are stored only masked to the last four digits (`maskPhone()`, for example `***-4567`). Partner email addresses in Salesforce settings entries are stored masked to the first character and domain (`maskEmail()`, for example `p***@example.com`). Webhook endpoint URLs are stored as their origin plus `urlHash` (`auditUrl()` in `src/server/webhooks/admin.ts`), because the path is often the receiver's credential. Integration key changes at Admin > Settings (`settings.update`, `settings.remove`, entity type `integration_setting`) store only `{ key, source, last4 }`, and `last4` is null for keys that are not secret; see `docs/settings.md`. Home page routing changes (`home_routing.update`, entity type `home_routing`) store the chosen page ids and the excluded owner emails; a test run from Admin > Home page routing (`home_routing.test`) stores only the outcome, never the email tested; see `docs/home-page.md`.

## Booking history (BTCSCHED-47)

Every booking lifecycle event writes exactly one `booking.*` entry with `entity_type = 'booking'`, in the same transaction as the change, whichever path made it. The helper is `writeBookingAudit()` in `src/server/booking/audit.ts`.

| Action | Paths | Actor and channel |
|---|---|---|
| `booking.create` | Public booking page; REST `POST /bookings`; MCP `schedule_meeting` | Invitee: actor null, `public`. REST/MCP: the caller, `api` or `mcp`. When the request carried a Salesforce Lead Id, `after.salesforceLeadSupplied = true` (never the Id) |
| `booking.reschedule` | Invitee manage link; REST `POST /bookings/{id}/reschedule`; MCP `reschedule_booking` | As above. Recorded on the booking that moved; `after.newBookingId` names the new booking |
| `booking.cancel` | Invitee manage link (`public`); host cancel in the app (`web`), REST or MCP (`api`, `mcp`); Outlook conflict auto-cancel before the start (`system`) | Host: the user. Invitee and system: actor null. A cancel after the meeting started (admins only, with a reason) carries `after.afterStart = true` |
| `booking.reassign` | `booking_reassign` job (queue removal or manual pause on a team with removal policy "reassign"); or a manual host change (Change host on the booking page, REST `POST /bookings/{id}/reassign`, MCP `reassign_booking_host`) | Job: actor null, `system`. Manual: the person, `web`, `api` or `mcp`, with `after.manual = true`, `swapId`, `fromUserId`, `toUserId`, `role`, `forced`, the collapsed codes of the overridden conflicts (`outlook_busy`, `outlook_not_verified`, `unavailable`, `outside_working_hours`), `checkedLive`, the previous status and flagged reason, and `requestKey` when an idempotency key was used. Never the reason |
| `booking.salesforce_owner` | Salesforce owner sync job, after a swap or a re-sync | Actor null, `system`. Records the job id, trigger, status (`updated`, `unchanged`, `skipped`), reason, whether the owner was applied and whether the Task moved. Salesforce Ids stay in the job result, not in the audit log |
| `booking.salesforce_owner_resync` | Admin selects Re-sync Salesforce owner on the booking page | The admin, `web`. `after.override` is true when the owner guard was overridden |
| `booking.merchant_no_show`, `booking.merchant_no_show_undo` | Mark merchant no-show and Undo on the booking page; REST `POST` and `DELETE /bookings/{id}/merchant-no-show`; MCP `mark_merchant_no_show` and `undo_merchant_no_show` | The person, `web`, `api` or `mcp`. The mark is written only when a record was created, so a repeated mark writes nothing; the undo is always written. The note is never audited |
| `booking.rep_no_show` | The rep no-show check, in `notify` mode | Actor null, `system` |
| `booking.rep_no_show_clear`, `booking.rep_no_show_keep` | An admin clears a `notify`-mode rep no-show (web, REST, MCP), or keeps a disputed one (web only) | The admin |
| `booking.flag` | Outlook conflict with the "flag" policy; a reassignment that finds nobody free | Actor null, `system` |

Entries hold statuses, times, host names and user ids, reasons and the source (`outlook_conflict`, `reassign`). They never hold manage tokens, invitee contact details or answers. Bookings copied by the Calendly import get no per-booking entries; the import run writes `import.calendly.*` entries.

The REST and MCP booking services no longer write their own booking entries; the engine (`src/server/booking/{create,manage,host-actions,jobs}.ts` and `src/server/graph/delta.ts`) does, so each event is recorded once.

### Who can read a booking's history

Row-level security on `app.audit_log` (migrations `20261023080000_audit_history.sql` and `20261023080100_audit_history_reschedule_lookup.sql`):

- `audit_log_select`: managers and admins read every entry, except entries of entity type `booking_swap` (forced swap reasons and Salesforce owner override reasons), which only admins read (migration `20261209120100_host_swap.sql`). Entries of the other non-booking entity types (`rep_no_show`, `sf_job`, `user`) are readable by managers, as the rest of the log is, but not by agents.
- `audit_log_booking_select`: everyone reads the entries of bookings they can read (`app.can_read_booking`), plus the `booking.reschedule` entry of the booking that a booking they can read replaced, so a new booking's timeline shows where it came from. The new booking must be named in `after.newBookingId` and must record the entry's booking as its `rescheduled_from_id`. Entity ids are cast with `app.try_uuid()`, which returns null for malformed values instead of failing.

Entries with a non-booking entity type (`booking_swap`, `rep_no_show`, `sf_job`) are never part of a booking's History, so a page owner, team admin or host never sees a forced swap's reason or a `record`-mode rep no-show there. Agents therefore see the history of bookings in their name only (bookings they host, pages they own, and teams they are team admin of), the same rule that decides which bookings they see. A host removed by a reassignment loses the booking and its history, and the new host gains both. When a reassignment finds no free host, the original host is restored (`active = true`; `reassigned_at` is set only once another host has the booking, so it stays null) and keeps the booking and its `booking.flag` entry.

### Who can write entries

`app_user` (signed-in requests) can insert entries only with its own `actor_user_id`, only with `via` `web`, `api`, `mcp` or null, and `booking` entries only for bookings it can write (`app.can_write_booking`: an active host, the page owner, a team admin of the page's team, or an admin). Entries for `sync`, `system` and `public` are written by the service connection (migration `20261023126000_reassign_webhook_audit_hardening.sql`). This keeps forged entries out of other users' booking timelines.

`loadBookingHistory()` first reads the booking under row-level security (no booking, no history), then selects the booking's own entries and the reschedule entry of `rescheduled_from_id` by `entity_id`. It uses only leakproof equality conditions, so Postgres can use `audit_log_entity_idx` before it applies the policies. A condition on the `after` jsonb is not leakproof and would make Postgres check the policy on every reschedule entry in the log first.

The host booking detail page (`/bookings/{id}`) shows a **History** timeline: time, action, who (the user's name, "Invitee" or "System"), channel and the changed fields. REST `GET /api/v1/bookings/{id}` and MCP `get_booking` return the same history (`history[]` with `at`, `action`, `actor`, `actorLabel`, `via`, `changes`), read under the caller's row-level security.

## Audit viewer (BTCSCHED-48)

`/admin/audit` is open to admins and managers (capability `audit.read`). Managers see only the **Audit log** and **Time off** (read-only) items in the sidebar's Admin group and cannot open other admin pages: `src/app/(app)/admin/layout.tsx` requires `audit.read`, and every other admin page sits in the `(admin-only)` route group, whose layout requires a global admin. Nothing on the page changes data.

Filters (query string; invalid values are ignored):

| Parameter | Filter |
|---|---|
| `actor` | User id of the actor |
| `entityType` | Exact entity type |
| `entityId` | Exact entity id |
| `action` | Prefix match, for example `booking.` or `event_type.update` |
| `via` | Channel |
| `from`, `to` | Whole days in the viewer's time zone |
| `cursor` | Keyset cursor for the next (older) page |

Entries made while an admin was signed in as someone show "Admin Name as User Name" in the **Who** column; filter on `user.impersonate` to list the starts and ends. The booking history timeline shows the person only (spec D3). Pages hold 50 entries, newest first, ordered by `(created_at, id)`. Each row shows a readable field-level diff (old value struck through, new value). The data loader is `loadAuditPage()` in `src/server/audit-log.ts`; it reads under row-level security. The REST `GET /api/v1/audit` and MCP `list_audit_log` endpoints return the same entries with a `changes` diff, and `impersonator` and `impersonatorUserId` when an admin was signed in as the actor.

## Code

```
src/server/audit.ts           writeAudit, writeAuditDiff, changedFields, redactSecrets, maskPhone, maskEmail, withAuditContext
src/server/booking/audit.ts   writeBookingAudit, hostNames
src/server/audit-log.ts       loadBookingHistory, loadAuditPage
src/lib/audit-diff.ts         fieldChanges, labels and value formatting (shared by the viewer, the timeline and the API)
src/components/app/AuditChanges.tsx  field-level diff component
```

Tests: `tests/integration/audit-history.test.ts` (one entry per lifecycle path, RLS, viewer filters and pagination), `tests/integration/audit-settings.test.ts` (field diffs), `tests/integration/impersonation.test.ts` (Sign in as stamps and labels), `tests/unit/audit-diff.test.ts`.
