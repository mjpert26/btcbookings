# Package D: n8n Lead Actions, task list

Scope: spec section 8 (8.1 to 8.6, including `overrideOwnerGuard` in `change_owner`) and 16.3, with
amendment 4. Deliverables: `n8n/sf-lead-actions.json` (four actions), `n8n/sf-lead-contact-count.json`
(sub-workflow), offline tests in the pattern of `tests/unit/n8n-sf-lead-workflow.test.ts`, and a
read-only pre-freeze SOQL script for the owner. Nothing is imported into or activated in n8n.

Contract: C5 (`src/server/salesforce/lead-actions.ts`, `n8n-client.ts`) is used unchanged. The tests
import `leadActionRequestSchema` and the four response schemas to check the workflow's answers.

Test approach: `tests/unit/n8n-sf-lead-actions-harness.ts` runs a workflow file offline from the
webhook to the Respond node: Code nodes run with stand-ins for `$`, `$input`, `$env` and `require`,
IF and Switch nodes evaluate their expressions, HTTP Request nodes call an injected fake Salesforce,
Redis nodes use an in-memory map, and Execute Workflow nodes call a token stub or run the
sub-workflow file through the same harness. Every run records the nodes that ran and every HTTP
request, so the tests can assert what reached Salesforce.

Not in D's scope (no code in this package reads them): roles, RLS, switches and per-page settings
are enforced by the app before any request is sent (packages F and I). The equivalents here: an
unsigned, stale or invalid request reaches neither the token broker nor Salesforce; replays and
in-flight answers make no Salesforce call; `lead_status` never writes and never uses Redis; answers
carry Ids, picklist values, codes and counts only (never names, emails or merchant data); the
sub-workflow keeps no execution data and returns counts only.

Commands: `env -u DATABASE_URL npx vitest run --project unit tests/unit/n8n-sf-lead-actions-*.test.ts`,
then `pnpm typecheck` and `pnpm lint`. No integration database or e2e run is needed (no app code).

## Tasks

- [ ] **D1. Harness and workflow skeleton.** Files: `n8n/sf-lead-actions.json` (Lead Action Webhook,
  Verify Signature with signature and envelope checks, Signature Valid?, Respond, sticky note,
  settings), `tests/unit/n8n-sf-lead-actions-harness.ts`, `tests/unit/n8n-sf-lead-actions-workflow.test.ts`.
  Tests: importable graph (unique ids and positions, known node types and versions, valid
  connections, one target per output, every node reachable); webhook `POST btc-scheduler/lead-action`,
  raw body, response node; settings (error workflow, `workflowsFromSameOwner`, success data none,
  error data all); no Salesforce credential on any node. Verify Signature against
  `src/server/crypto/hmac.ts`: good, stale, bad, missing raw body (401), missing secret (503),
  `Idempotency-Key` header differs from the body (400), invalid JSON (400); rejected requests reach
  neither the token broker nor Salesforce. Spec 8.1, 8.2.
- [ ] **D2. Per-action validation and SOQL building.** File: Verify Signature. Tests: a corpus of valid
  and invalid bodies (each action, unknown action, unknown fields at every level, bad Ids, bad emails,
  datetimes with milliseconds, 0 and 21 acceptable owners, wrong kind, wrong contract) is accepted or
  refused exactly as `leadActionRequestSchema` does (400 with field names only); invalid time zone
  refused; emails escaped with `esc()` (quote, backslash); exact SOQL strings of every action,
  including the `lead_status` Lead and LeadHistory queries (TYPEOF form, never `CreatedBy.UserType`)
  and the Task guard (no `Description` filter); Redis keys. Spec 8.2 to 8.5.
- [ ] **D3. Common pipeline and `clear_task`.** Nodes: Write Action?, Idempotency Lookup, Already
  Processed?, Replay Stored Result, Claim In Flight, In Flight?, Answer In Flight, Get SF Token, Token
  OK?, Token Failed, Action (Switch), Outcome, Remember Outcome?, Remember Outcome, Release In Flight?,
  Release In Flight, Final Result; clear_task branch (Read Task, Decide Clear, Clear Needed?, Patch
  Task, Clear Task Result). Tests: `cleared` (Subject and appended Description line, Sforce-Auto-Assign
  FALSE, Bearer token on every call), already cleared (no PATCH), `skipped: task_not_found`, Subject
  of another record (error, no write), Salesforce errors (503 or 422 by code; error text carries codes
  only), token broker failure (503), replay (`replayed: true`, no Salesforce call), in-flight (503
  `in_flight`, no Salesforce call), unreadable stored record recomputes, Redis down continues with a
  problem, only final outcomes stored, in-flight key released; every answer parses with
  `clearTaskResponseSchema` or `leadActionErrorBodySchema` and the HTTP status follows 8.2. Spec 8.2,
  8.5, 8.6.
- [ ] **D4. Contact count sub-workflow.** File: `n8n/sf-lead-contact-count.json`. Tests: trigger only
  (no webhook), passthrough input `{ leadId, token }`, settings (success and error data none,
  `workflowsFromSameOwner`), the passed token on every call (no broker, no credential), exact count
  queries with the escaped email, no Email gives 0 and 0 without count queries, Salesforce failures
  give codes only (never the email), output is `{ openLeads, contacts, error, retryable }` only. Spec
  8.1.
- [ ] **D5. `lead_status`.** Nodes: Read Lead Status (queryAll), Read Lead History, Find Rep Users,
  Count Other Records?, Build Count Input, Count Other Records, Lead Status Result. Tests: exact SOQL
  strings; an `ok` answer with all nine Lead fields (null when unset), times in UTC `Z` form,
  `changes`, `truncated`, `otherRecords` (sub-workflow run through the harness); Owner `Text` rows
  dropped; actors (integration Ids, AutomatedProcess, users, unknown creator counted as a user);
  `owner.atStart` from the earliest `EntityId` Owner row, else the current owner; rep by email and
  override Id; truncated on 200 rows, on `done: false` and on a malformed time (with a problem);
  `not_found`; deleted and merged Leads; query or sub-workflow failures (503 or 422); no Redis node
  and no write; every answer parses with `leadStatusResponseSchema` (a complete answer keeps
  `truncated: false` and no problems). Spec 8.4, amendment 4.
- [ ] **D6. `change_owner`.** Nodes: Find New Owner, Find Acceptable Owners, Read Lead For Owner,
  Decide Owner Change, Owner Patch Needed?, Patch Lead Owner, Check Owner Patch, Continue Owner
  Change?, Move Meeting Task?, Find Meeting Tasks, Build Task Moves, Tasks To Move?, Move Meeting
  Tasks, Read Owner Back, Change Owner Result. Tests: `updated` (OwnerId-only PATCH, Sforce-Auto-Assign
  FALSE, Task moved, `ownerApplied` true), `unchanged` (no Lead PATCH, Task still moved), re-routed
  (`ownerApplied` false), owner not found, ambiguous, Username preferred, override Id checked as an
  active Standard user, parking owner (by email and by override), Lead not found, merged, converted,
  Hot Lead, guard mismatch (`owner_changed_elsewhere`, not stored), guard match on an inactive user
  with the same email, queue and integration owners accepted, `overrideOwnerGuard` skips only the
  guard and lets the Task move accept the current owner, PATCH errors (converted race, validation
  rule 422, row lock 503), Task move failure (problem, outcome not stored), `moveMeetingTask: false`;
  storage per 8.2; every answer parses with `changeOwnerResponseSchema`. Spec 3.2, 3.4, 3.6, 8.3.
- [ ] **D7. `create_task`.** Nodes: Find Task Owner, Read Lead For Task, Find Existing Task, Decide
  Task, Insert Task?, Insert Task, Create Task Result. Tests: `created` with the exact body (fixed
  Subject with the booking id, WhoId, OwnerId, Status Completed, Priority Normal, Type Other,
  TaskSubtype Task, ActivityDate in the meeting's zone, Description text; never "Meeting Booked", no
  TaskSubtype Call, no `rcsfl__*` field, Sforce-Auto-Assign FALSE); owner not found or ambiguous
  (OwnerId omitted, problem); `existing` and `existing` with `cleared: true`; `skipped:
  converted_lead`; deleted Lead (error, no insert); insert errors; replay; storage per 8.2; every
  answer parses with `createTaskResponseSchema`. Spec 8.5.
- [ ] **D8. Pre-freeze SOQL script.** Files: `scripts/n8n-sf-lead-actions-prefreeze-soql.ts`,
  `tests/unit/n8n-sf-lead-actions-prefreeze.test.ts`. Prints the exact read-only queries of both
  workflow files (taken by running their Code nodes offline) for a `Testing__c` Lead, plus the 16.3
  go-live field, permission and partner visibility queries. Optional `--run` (instance URL and token
  from the environment, never printed): GET `query` only, SELECT only, prints status, row counts and
  field names, never record values. Tests: strings equal the workflow's, non-SELECT refused, only GET
  requests, no values or token in the output. Spec 16.3.
- [ ] **D9. Privacy sweep and import notes.** Tests: across every branch fixture, no answer contains
  an email, a name or the token; the sticky notes of both files describe the contract, Redis keys,
  stored outcomes and the import steps (project, folder, inactive, sub-workflow id); final
  `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`. Spec 8.1, 8.2.
