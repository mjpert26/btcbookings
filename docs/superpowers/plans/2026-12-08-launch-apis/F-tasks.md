# Package F: owner sync, task list

Scope: spec section 3 (3.1 to 3.7), decisions A8, A9, A20; amendments 1, 3 and 5. Branch
`launch-apis-wp-f`, created from `launch-apis` at 0def95a. Integration database `btc_test_wp_f`,
e2e port 3106 and database `btc_e2e_wp_f`. Every task is one test-first cycle and one commit;
`pnpm typecheck` and `pnpm lint` pass after each task that touches code.

Contracts kept unchanged: `createOwnerSyncHandlers(deps?: OwnerSyncDeps)`, `ownerSyncHandlers`,
`OwnerSyncJobResult`, `OWNER_SYNC_SKIP_REASONS`, `enqueueOwnerSync`, `ownerSyncPlan`,
`retrySfJob`, `retrySfJobs`, `postLeadAction`, `throwLeadActionFailure` (called with the job row).

- [x] **F1. change_owner request and result builders (pure).**
  Files: `src/server/salesforce/owner-sync-payload.ts` (new). Builds the `change_owner` request
  (key `leadActionKey.changeOwner`, new owner first in `acceptableOwners`, emails deduplicated
  case-insensitively, at most 20, `overrideOwnerGuard` only for `resync`, SOQL datetimes, override
  Ids), the `OwnerSyncJobResult` for each outcome, and maps a `change_owner` answer to a result
  (known skip reasons kept; unknown or missing reason and `status: "error"` are failures).
  Tests: `tests/unit/owner-sync-payload.test.ts` (request passes `leadActionRequestSchema`; cap of
  20 keeps the new owner; dedupe; override ignored on `swap`; times floored to the second; result
  shapes; unknown reason refused). Spec 3.3 steps 8 to 10, 8.3.

- [x] **F2. Handler: run-time checks before n8n.**
  Files: `src/server/salesforce/owner-sync.ts`. Steps 1 to 6 of spec 3.3 in order on the service
  connection (`launchSwitchesIn`, fresh): `disabled`, `booking_not_live` (cancelled, rescheduled;
  ended meetings still sync), `superseded` (newer open owner sync job), `DeferJobError` 300 s while
  any `sf_lead_create` job of the booking is pending, failed or running (with and without
  `sf_lead_id`), `no_lead`, `owner_mode`, `page_setting_off` (no row, column off). Every final
  outcome writes the job result and a system `booking.salesforce_owner` entry in one transaction
  (once per job). Invalid payload is permanent.
  Tests: `tests/integration/owner-sync-handler.test.ts` (each reason; fetch never called; audit
  entry fields, via `system`, no Salesforce Ids; switch off at run time).

- [x] **F3. Handler: partner protection at run time.**
  Files: `src/server/salesforce/owner-sync.ts` (`protectedLeadIdFor(sql, bookingId)`, reusing
  `predecessorChain` and `chainProtectedLeadId`). `partner_protected` from the booking's own latest
  first-booking lead job and, failing that, from the predecessor chain; a swap made while the lead
  job is pending defers, then ends `partner_protected`; 15 and 18 character Ids compare equal.
  Tests: `tests/integration/owner-sync-handler.test.ts` (new cases). Spec 3.3 step 7.

- [x] **F4. Handler: change_owner call and outcomes.**
  Files: `src/server/salesforce/owner-sync.ts`. Target is the current active primary host;
  acceptable owners are every host of the booking and its predecessors (any role, active or not),
  most recent first, at most 20, with `app.salesforce_user_links` overrides; `postLeadAction()`
  with the job's attempt log; failures through `throwLeadActionFailure(outcome, job)`.
  Tests: `tests/integration/owner-sync-n8n.test.ts`: 200 `updated`; `unchanged` with Task moved;
  each n8n skip reason succeeds `skipped`; 401, 404, 503 and timeout retried (`failed`, breaker
  counted through the lane); 422 permanent (`dead`); request body (key, owners, override only on
  resync, meeting times, `moveMeetingTask`); job result holds the Ids, the audit entry does not;
  `job_attempts` hold no emails or secrets; A to B to C with the B job after the C swap
  (`superseded`), and with the B job in a 503 backoff while C runs first (Lead ends with C, B then
  `unchanged`); swap back A to B to A. Spec 3.3 to 3.5.

- [x] **F5. Salesforce user links (server).**
  Files: `src/server/salesforce/user-links.ts` (new). `salesforceUserLinks(db, userIds)`,
  `setSalesforceUserLink(actor, userId, raw | null)`: admins only (under the actor's RLS), 005
  prefix, 15 or 18 characters stored as 18, bad checksum refused, clear deletes, audit
  `user.salesforce_link` (linked flags only, never the Id: managers read the audit log), no entry
  for a no-op. The handler (F4) already reads the table.
  Tests: `tests/integration/owner-sync-user-links.test.ts` (admin; agent, manager, team admin
  refused; admin signed in as an agent refused; signed in as another admin recorded as
  impersonator; RLS: non-admins read nothing; normalization; audit content). Spec 3.2, A20.

- [x] **F6. Admin > Users: "Salesforce user…" dialog.**
  Files: `src/app/(app)/admin/_actions/users.ts`, `src/app/(app)/admin/(admin-only)/users/page.tsx`,
  `UserRowActions.tsx`, `SalesforceUserDialog.tsx` (new). More actions item opens the dialog
  (current override, set, clear); the row shows a "Salesforce user set" badge.
  Tests: `tests/integration/owner-sync-users-admin.test.ts` (action: non-admin redirected, set,
  clear, invalid Id message; page render shows the item and badge for admins).

- [x] **F7. Per-page setting `sync_owner_on_host_change` (server).**
  Files: `src/server/salesforce/admin.ts`. DTO, input (optional; omitted keeps the stored value),
  saved as false when owner mode is not `assigned_host`, settings audit diff, bulk create and
  replace, bulk audit template.
  Tests: `tests/integration/owner-sync-page-setting.test.ts` (save on and off; owner mode change
  clears it; omitted keeps it; audit diff; bulk apply; non-admin refused; the swap plan then
  answers `queued` or `page_setting_off`). Spec 3.7.

- [x] **F8. Per-page setting UI and Lead routing.**
  Files: `SfSettingsForm.tsx`, `src/app/(app)/admin/(admin-only)/event-types/[id]/salesforce/page.tsx`,
  `src/app/(app)/admin/_actions/salesforce.ts`, `src/app/(app)/admin/(admin-only)/salesforce/lead-routing/page.tsx`.
  Checkbox "Change the Salesforce Lead owner when the host changes" with the spec's help text,
  shown only for owner mode `assigned_host`, a note while `SF_LEAD_OWNER_SYNC` is off; Lead
  routing "Owner sync" column and the hot-lead warning (create mode, `assigned_host`, Meeting
  Booked fields off, spec 3.4).
  Tests: `tests/integration/owner-sync-settings-ui.test.ts` (rendered settings page with and
  without the checkbox; action stores the value; Lead routing column and warning).

- [x] **F9. Re-sync Salesforce owner (server).**
  Files: `src/server/salesforce/owner-resync.ts` (new). `ownerSyncOverview(actor, bookingId)`
  (last outcome, open job, whether re-sync and the override are offered, and why not) and
  `resyncSalesforceOwner(actor, { bookingId, override, reason })`: admins only (checked under the
  actor's RLS, then again in the service transaction that enqueues, since `app_user` cannot insert
  jobs); live, not imported, owner mode `assigned_host`, page setting and switch on; the override
  only after `skipped: owner_changed_elsewhere`, with a reason of 3 to 500 characters; key
  `<bookingId>:sf_owner:resync:<uuid>`; `booking.salesforce_owner_resync` (`after.override`) and,
  with the override, admin-only `booking_swap.owner_override` holding the reason.
  Tests: `tests/integration/owner-sync-resync.test.ts` (roles: admin, team admin, active host,
  manager, agent, admin signed in as an agent, admin signed in as an admin; each refusal enqueues
  nothing; override rules; audit visibility to manager, team admin and host; the queued job runs
  through the handler and sends `overrideOwnerGuard: true`). Spec 3.6.

- [x] **F10. Booking page: owner sync lines and Re-sync dialog.**
  Files: `src/app/(app)/bookings/[id]/OwnerSyncPanel.tsx`, `salesforce-owner-actions.ts` (new),
  `OwnerResyncDialog.tsx` (new). Admin-only lines: last outcome with its label, "Salesforce changed
  the owner after the update" when `ownerApplied` is false, a waiting job, and "Re-sync Salesforce
  owner" with the override checkbox and reason only after `owner_changed_elsewhere`.
  Tests: `tests/integration/owner-sync-booking-page.test.ts` (rendered page for admin, team admin,
  host and manager: only the admin sees the lines and Ids; action refuses non-admins, validates the
  reason, enqueues for an admin).

- [x] **F11. Admin > Salesforce jobs for the new kinds (server).**
  Files: `src/server/salesforce/admin.ts` (`listSfJobs` over `app.sf_jobs` with a kind filter,
  `sfJobCounts` incl. owner changes not applied in the last 7 days), `src/server/salesforce/job-result.ts`
  (result lines for `sf_lead_owner_sync`, `rep_no_show_check`, `rep_no_show_followup`,
  `sf_rep_no_show_task`; kind labels).
  Tests: `tests/unit/owner-sync-job-result.test.ts` (lines per kind, tolerant of missing fields);
  `tests/integration/owner-sync-admin-jobs.test.ts` (list and filter, non-admin refused, counts).

- [ ] **F12. Admin > Salesforce jobs UI: kinds, single and bulk retry.**
  Files: `src/app/(app)/admin/(admin-only)/salesforce/jobs/page.tsx`, `src/app/(app)/admin/_actions/salesforce.ts`.
  Kind filter and labels, result lines, single retry per kind (`retrySfLeadJob` for
  `sf_lead_create`, `retrySfJob` otherwise, with its refusal messages), bulk retry of dead jobs
  of one kind in a date range (`retrySfJobs`), paused notice from the breakers.
  Tests: `tests/integration/owner-sync-admin-jobs.test.ts` (actions: retry refused for a booking
  that is not live, bulk counts and audit, non-admin refused; rendered page).

- [ ] **F13. Admin overview for the new kinds.**
  Files: `src/server/ui/overview.ts`, `src/app/(app)/admin/(admin-only)/page.tsx`. Dead and failed
  Salesforce jobs of every lane kind, "Salesforce owner changes not applied, last 7 days",
  "Salesforce jobs paused until <time>" (breakers read on the service connection), kind labels.
  Tests: `tests/integration/owner-sync-overview.test.ts`.

- [ ] **F14. Internal e2e and final checks.**
  Files: `tests/e2e/owner-sync.internal.spec.ts` (new): per-page checkbox appears only for
  Assigned host; Salesforce user dialog sets and clears an override; the Salesforce jobs page
  filters by kind. Run `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` and the integration files
  of this package.
