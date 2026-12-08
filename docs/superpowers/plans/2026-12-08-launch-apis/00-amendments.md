# Launch APIs plan: amendments after Package A

Package A was built, reviewed and verified on 2026-12-08 (merged at ef04bdd). These amendments
take precedence over `00-overview.md` and the spec where they differ. Every package builder reads
this file first.

## Process

- Packages B to K do not get separate full-code plan files. Each builder first writes a short task
  list, `docs/superpowers/plans/2026-12-08-launch-apis/<letter>-tasks.md` (tasks in order, files,
  tests, spec sections; no full code), commits it, then implements the tasks test-first and commits
  after every task, ticking the task in the list in the same commit. An interrupted builder resumes
  from the task list and `git log`.
- The spec, `00-overview.md` (shared contracts C1 to C14, file ownership, build resources) and the
  code Package A committed are the sources of truth. Where `A-foundations.md` and the committed
  code differ, the committed code wins.

## Contract changes

1. **Circuit breakers (C4, C5).** Breaker accounting follows n8n requests, not job outcomes.
   `postLeadAction()` and `sf_lead_create` report each request through `reportN8nOutcome()`: a
   transient failure is counted, any n8n answer (success or permanent rejection) resets the count,
   and a job that made no n8n request leaves the breaker unchanged. Lane handlers therefore call
   n8n only through `postLeadAction()`, and throw `RetryAfterError` (or a subclass) only for
   transient n8n failures. No handler passes a logger for breaker purposes.
2. **Lead Actions request validation (C5).** `postLeadAction()` parses the body with
   `leadActionRequestSchema` before anything else. An invalid body is never signed or sent; it
   returns a non-transient failure. Build request bodies that satisfy the schema exactly.
3. **`throwLeadActionFailure` (C5).** Handlers in F and I pass their job row itself (it carries
   `kind`, `attempts` and `max_attempts`), not a reduced object, so each kind uses its own retry
   budget.
4. **`lead_status` answers (C5; D and I).** On an `ok` answer, any missing or malformed safety field
   forces `truncated: true` and adds a "lead_status fields missing or malformed: ..." entry to
   `problems`. Times come back in UTC `Z` form. D's workflow sends all nine Lead fields (null when
   unset), plus `truncated`, `changes` and `otherRecords`. I's `decideRepNoShow` can rely on
   `truncated` alone. `LeadActionErrorBody.retryable` is `boolean | null`.
5. **Switch readers (C3, C4, C6).** `ownerSyncPlan`, `launchSwitchesIn` and `launchSwitchValuesIn`
   throw on a non-admin `app_user` transaction: call them on the service connection or inside an
   admin's transaction. C's Change host dialog checks the user's permission first
   (`app.can_swap_booking_host`), then computes `ownerSyncPlan` through a `src/server` helper on
   the service connection, never under `withSessionUser` for a team admin.
6. **Settings not yet loaded (C3).** `launchSwitches()` throws `IntegrationSettingUnavailableError`
   when Admin > Settings has not been read yet on a cold instance. Job handlers let it propagate
   (the job is retried); request handlers return the existing "settings unavailable" error.
7. **Outlook removals after a swap.** The booking page now shows a former primary's dead Outlook
   removal (role-aware `app.booking_outlook_delete_failures()`). B keeps that behaviour.

## Operations notes (K documents, L rehearses)

- In `20261209120000` and `20261209120400`, `validate constraint` runs in the same transaction as
  the `add constraint ... not valid`, so the ACCESS EXCLUSIVE lock is held while the table is
  scanned. The tables are small; the migration rehearsal times both files with production-like row
  counts and the runbook records the result.
- Migrations that start with `set local lock_timeout` must be applied inside a transaction (Supabase
  `apply_migration` does this; with psql use `-1`). Without one, Postgres warns and the timeout has
  no effect.
