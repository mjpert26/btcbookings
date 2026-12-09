# Package I: rep no-show checker (task list)

Scope: spec 6.3, 6.4, 6.5, 6.7; decisions A13 to A19; owner answers Q1 (Status or Status Detail)
and Q2 (record mode first); amendments 1, 3 and 4. Contracts C3, C4, C5, C7, C8, C9, C10, C12 and
C13 are used unchanged. One test-first cycle and one commit per task; the task is ticked in the
same commit.

Test databases: `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_i`.
e2e: port 3109, database `btc_e2e_wp_i`, scripts in the scratchpad `launch-build/i/`.

- [x] **1. Rule table.** `decideRepNoShow({ start, due, rep, response, activityFields? })` in
  `src/server/no-shows/decide.ts`, pure: rows 1 to 14 of spec 6.3 in order; window
  `[start, due]` (changes before the start and after the due time ignored); integration actors
  ignored for Status and Status Detail; owner at the start rewound through Owner rows (15 and 18
  character Ids), inconsistent owner history is `history_unavailable`; Meeting Booked time
  tolerance of 2 minutes; Status-only variant when `activityFields` lacks Status Detail (rows 9
  and 10 removed); evidence with picklist values, times, actors and counts only (Owner rows keep
  no values: never Salesforce Ids). Tests: `tests/unit/rep-no-show-decide.test.ts` (every row,
  first match wins, window edges, DST transitions 2026-11-01 and 2027-03-14, unknown picklist
  values, truncated and malformed answers, evidence without Ids).
- [x] **2. Preconditions and follow-up rule.** In `decide.ts`: `precheckBooking(state)` (handler
  steps 2 to 8: `mode_off`, `booking_not_live`, `cancelled_after_start` with
  `{ cancelledByKind, cancelledAt }`, `flagged` with the flag category, `merchant_no_show`,
  `no_host`, `forced_assignment`, `late_assignment`, `outlook_event_missing`),
  `leadReadiness(state)` (step 9: evaluate, defer 15 minutes while a lead job is open before
  `due + 24 h`, `no_lead`, `lead_pending`), `flagCategory(reason)`, `firstLateAction(changes, due)`
  (spec 6.7). Tests: `tests/unit/rep-no-show-precheck.test.ts`, one case per reason and the
  boundaries (created-at tolerance, 2-hour boundary, null `assigned_at`, defer limit).
- [x] **3. n8n payload builders.** `src/server/no-shows/lead-action-payloads.ts`:
  `leadStatusRequest` (check and follow-up keys, `since` floored to the second, rep email and
  override Id), `createTaskRequest`, `clearTaskRequest`. Tests:
  `tests/unit/rep-no-show-payloads.test.ts` (every request passes `leadActionRequestSchema`,
  keys match `leadActionKey`, no merchant data).
- [x] **4. Message texts.** `repNoShowAdminText()` in `src/server/no-shows/admin-post.ts` ("Rep
  no-show: <rep>, <page>, <time ET>." and the booking link) and `repNoShowDmText()` in
  `src/server/slack/dm-rep-no-show.ts` (spec 9 wording, the rep's zone). Tests:
  `tests/unit/rep-no-show-texts.test.ts` (escaping, line breaks flattened, no email or phone,
  zone abbreviations across DST).
- [x] **5. Sweep.** `runRepNoShowSweep()` in `src/server/no-shows/sweep.ts` (spec 6.3 schedule):
  one transaction, switches read in it, nothing while the effective mode is `off`, first checks
  (confirmed, flagged, cancelled at or after the start; not imported; due; ended after
  `max(now - 24 h, REP_NO_SHOW_SINCE)`; 200 per run) and re-checks (latest outcome
  `merchant_no_show`, no active merchant mark, undone after that check and within 30 days:
  `attempt + 1` with the original `due_at`), each enqueued with `enqueueRepNoShowCheck`. Tests:
  `tests/integration/rep-no-show-sweep.test.ts` (future, too old, before the since time, cancelled
  before and after the start, rescheduled, imported, flagged, mode off, record mode, once across
  runs, batch limit, re-check, cron route 401 without the secret).
- [x] **6. Check handler.** `rep_no_show_check` in `src/server/no-shows/jobs.ts` (spec 6.3 steps 1
  to 12): service connection; idempotent on a decided row; preconditions; lead job defer;
  `lead_status` through `postLeadAction()`; decision; recording transaction that locks the booking,
  reads the mode and re-checks the preconditions (a mark during the n8n call wins); rep row with the
  current mode; audit `booking.rep_no_show` (notify) or `rep_no_show.recorded` (record); follow-up
  at `due + 24 h`; notify side effects (DM, admin post, Task job only with `REP_NO_SHOW_SF_TASK`);
  transient failures retried with the check's own budget (`throwLeadActionFailure(outcome, job)`),
  `error: attempts_exhausted` on the last attempt or a permanent failure. Tests:
  `tests/integration/rep-no-show-check.test.ts` (each precondition from database state, rule rows
  with injected answers, record mode sends nothing, notify mode jobs and webhook in the same
  transaction, Task switch off, mark during the call, mark after the record raises a dispute,
  undo then re-check with the original window, swap more than 2 hours before the start, late check
  same answer, retries and error outcome, request body, no Ids or emails in evidence, results and
  attempt logs).
- [x] **7. Follow-up read.** `rep_no_show_followup` in `src/server/no-shows/jobs.ts` (spec 6.7):
  same `since`, stores `lateAction` (first user change after the due time) in the check's
  evidence and nothing else; idempotent. Tests: `tests/integration/rep-no-show-followup.test.ts`.
- [x] **8. Rep DM.** `handleRepNoShowDm()` in `src/server/slack/dm-rep-no-show.ts`: sent whenever
  the bot token is set (not gated by `SLACK_HOST_DMS`), only for an active notify row of that
  rep. Tests: `tests/integration/rep-no-show-dm.test.ts` (fake Slack; cleared and record rows
  skipped; no token skipped; text without contact details).
- [x] **9. Salesforce Task.** `sf_rep_no_show_task` in `src/server/salesforce/no-show-task.ts`
  (spec 6.4, 6.5, 8.5): create skips cleared rows without a call, honours `REP_NO_SHOW_SF_TASK` at
  run time, stores `sf_task_id`; clear defers 5 minutes while the create job is open, then reads
  `sf_task_id` fresh (`skipped: no_task` without one). Tests:
  `tests/integration/rep-no-show-task.test.ts` (created, existing, converted, cleared, switch off,
  failures, create then clear and clear then create, `retry_sf_job` refuses a create for a cleared
  row).
- [x] **10. Clear and keep.** `clearRepNoShow()` and `keepRepNoShow()` in
  `src/server/no-shows/rep-actions.ts` (spec 6.5): caller's row-level security, SQL functions,
  audit by mode in the same transaction, typed errors from the SQLSTATEs. Tests:
  `tests/integration/rep-no-show-actions.test.ts` (admin allowed; manager, team admin, active host
  and agent refused; an admin signed in as a host refused; audit entries by mode, record entries
  not readable by the host; Task clear job only for notify rows; keep without a dispute
  `not_recorded`).
- [x] **11. REST, MCP and OpenAPI.** `src/server/api/services/repNoShows.ts`
  (`clearRepNoShowApi`, `clearRepNoShowSchema`), route
  `src/app/api/v1/bookings/[id]/rep-no-show/clear/route.ts`, `clear_rep_no_show` (DESTRUCTIVE) in
  `src/server/mcp/tools-rep-no-show.ts`, `repNoShowPaths()`. Tests:
  `tests/integration/rep-no-show-api.test.ts` (200 `{ noShows }` without `sf_task_id`, 400, 404,
  409 `not_recorded`, non-admin key 403, audit `via` api and mcp, tool annotations, OpenAPI
  path).
- [x] **12. Booking page.** Loaders in `src/server/no-shows/rep-view.ts` (new),
  `RepNoShowPanel.tsx` (notice, "Shadow record", dispute line, cleared line, admin Clear and Keep
  dialogs), `rep-no-show-actions.ts` (server actions), `RepNoShowCheckLines.tsx` (admin-only check
  outcome, evidence summary, Task status). Tests: `tests/unit/rep-no-show-view.test.ts` (evidence
  summary), `tests/integration/rep-no-show-view.test.ts` (per role and mode: record rows for admins
  and managers only, notify rows for the rep and team admin, check lines for admins only, no
  Salesforce Ids for non-admins).
- [x] **13. Internal e2e.** `tests/e2e/rep-no-show.internal.spec.ts`: notice, Shadow record
  label, dispute line, Clear and Keep for admins, hidden actions for hosts. Run once on port 3109
  against `btc_e2e_wp_i`.
- [x] **14. Verification.** `pnpm typecheck`, `pnpm lint`, `pnpm test:unit` and the integration
  files of this package; results in the final report.
