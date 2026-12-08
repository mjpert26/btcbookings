# Package E: Lead link and Lead Create (task list)

Scope: spec section 4 (4.1 to 4.4, the 4.3 n8n step 2), decision A11, section 1 row "Lead Id on a
booking, lookup by Lead Id", section 15 "Lead link" and the n8n offline items. Package A already
added the columns, indexes, `BookingSummary.salesforce`, the `salesforceLeadId` list filter, the
reschedule copy of `sf_lead_id_requested`, `SF_LEAD_ID_MATCH` and `LEAD_LINK_*` reasons.

Rules: one test-first cycle and one commit per task; tick the task in the same commit. Test files
use the `lead-link-` prefix, plus `tests/unit/n8n-sf-lead-workflow.test.ts`. Integration tests run
with `env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_e`.

- [x] **1. `salesforceLeadId` on API bookings** (4.1, 4.2, A11, section 1)
  - Files: `src/server/api/services/bookings.ts` (`scheduleSchema`, `scheduleBooking`),
    `src/server/booking/types.ts` (`BookingOptions.sfLeadIdRequested`), `src/server/booking/create.ts`.
  - Tests: `tests/unit/lead-link-api.test.ts` (schema normalizes 15 and 18 characters, refuses a
    wrong prefix and a bad checksum; MCP `schedule_meeting` and OpenAPI `POST /bookings` list the
    field); `tests/integration/lead-link-api.test.ts` (stored as 18 characters in
    `sf_lead_id_requested`, `sf_lead_id` null at insert, 400 `invalid_request` with
    `details.fields.salesforceLeadId`, `booking.create` audit has `salesforceLeadSupplied: true` and
    never the Id, booking without the field unchanged, non-admin caller refused with 403
    `admin_only`, the public booking route ignores the field, the public view carries no Id).
- [x] **2. Idempotent replay compares the Lead Id** (4.1)
  - Files: `src/server/booking/create.ts`.
  - Tests: `tests/integration/lead-link-api.test.ts` (same key and same Id replays; a different,
    added or dropped Id is a 400 `idempotencyKey` conflict; public replays unchanged).
- [x] **3. Lookup by Lead Id is admin-only** (4.4, section 1, privacy rules)
  - Files: `src/server/api/services/bookings.ts` (`listBookings`, `toSummary`).
  - Tests: `tests/integration/lead-link-api.test.ts` (admin lookup returns the whole reschedule
    chain whatever its status; a manager or agent caller gets 403 `admin_only` for the filter and a
    `salesforce` block of nulls in summaries and details); `tests/unit/lead-link-api.test.ts`
    (MCP `list_bookings` has the filter).
- [ ] **4. Lead payload with `leadId` and `contract: 2`** (4.3)
  - Files: `src/server/salesforce/settings.ts` (`buildLeadPayload`, `LeadPayload`),
    `src/server/salesforce/jobs.ts` (`redactedSummary`).
  - Tests: `tests/unit/lead-link-payload.test.ts` (without a Lead Id the payload is identical to
    today's, no `leadId` or `contract` keys; with one: top-level 18-character `leadId` and
    `contract: 2`, also on a reschedule and in every lead mode; a Lead Id without the assigned
    host is a settings error; the attempt summary has flags only, no Id or email).
- [ ] **5. The lead job sends `leadId` only behind `SF_LEAD_ID_MATCH`** (4.3, A11, 18.1)
  - Files: `src/server/salesforce/jobs.ts` (`SalesforceJobDeps.switches`, handler).
  - Tests: `tests/integration/lead-link-job.test.ts` (switch off: the body equals the body of the
    same booking without a requested Id; switch on: first-booking and reschedule jobs send
    `leadId` and `contract: 2`; switch turned off before a reschedule runs: no `leadId`; switches
    unreadable: no request to n8n and the job retries; bookings without a requested Id never read
    the switch; page without Salesforce settings or with `create_sf_lead` off: no job, the Id is
    only stored).
- [ ] **6. Accepting the answer to a `leadId` request** (4.3, A11)
  - Files: `src/server/salesforce/lead-link.ts` (new: pure `leadLinkOutcome()`),
    `src/server/salesforce/jobs.ts`.
  - Tests: `tests/unit/lead-link-outcome.test.ts` (every answer shape); `tests/integration/lead-link-job.test.ts`
    (`updated` + `matchedBy: lead_id` + same Id sets `sf_lead_id` and `sf_lead_matched_by`;
    `lead_id_not_found`, `converted_lead`, `lead_contact_mismatch` end `skipped` with
    `sf_lead_id` null, the reason in the job result and no partner email; `created`, `existing`,
    `duplicate`, `updated` by email, another Id, a missing `matchedBy` and other skip reasons fail
    permanently with `lead_id_not_honoured` and never set `sf_lead_id`; transient errors still
    retry; timeout then replay with `matchedBy` accepted; answers without a Lead Id store a
    consistent `matchedBy`; job attempts never hold the Id or the invitee email).
- [ ] **7. Salesforce card lines** (4.3 "shows the reason in plain words", section 1, C13)
  - Files: `src/app/(app)/bookings/[id]/LeadLinkLines.tsx`, `src/server/salesforce/lead-link.ts`
    (loader and pure line builder).
  - Tests: `tests/unit/lead-link-outcome.test.ts` (lines for each state);
    `tests/integration/lead-link-card.test.ts` (admin sees the requested Id, how the Lead was
    matched and the reason label; the host, a manager, a team admin and an admin signed in as an
    agent see none of it; a booking without a requested Id and without a match shows nothing).
- [ ] **8. n8n Verify Signature accepts `contract: 2`** (4.3 step 2.1)
  - Files: `n8n/sf-lead-create.json`, `tests/unit/n8n-sf-lead-workflow.test.ts`.
  - Tests: `leadId` only with `contract: 2`; `contract: 2` needs a valid 00Q `leadId`,
    `meeting.hostEmail` and the invitee's email, in every mode; unknown contracts refused; old
    payloads unchanged; the validated `leadId` and the invitee email are passed on.
- [ ] **9. n8n match by Lead Id and Check Lead Contact** (4.3 steps 2.2 to 2.4 and 2.6)
  - Files: `n8n/sf-lead-create.json`, `tests/unit/n8n-sf-lead-workflow.test.ts`.
  - Tests: Match Existing Lead? true with `leadId` (also in create mode); Find Existing Lead SOQL by
    Id with `Email, Phone, MobilePhone`; Check Lead Contact (email trimmed and case-insensitive;
    phone last 10 digits only when the Lead has no Email; placeholders never match); Decide Action
    (`lead_id_not_found`, `lead_contact_mismatch`, `converted_lead`, update; never create); graph
    walk: a mismatch reaches no write node, an unknown Id never reaches Create Lead.
- [ ] **10. n8n partner check on the Lead found by Id** (4.3 step 2.5)
  - Files: `n8n/sf-lead-create.json`, `tests/unit/n8n-sf-lead-workflow.test.ts`.
  - Tests: partner Lead query by Id (open Leads only), Opportunities still by email; Classify
    Partner Check reports how the Lead matches the invitee; graph walk: a recent Lead found by Id
    keeps its owner and ISO.
- [ ] **11. n8n `matchedBy` and `contract` in answers, Redis records and replays** (4.3 step 2.7)
  - Files: `n8n/sf-lead-create.json`, `tests/unit/n8n-sf-lead-workflow.test.ts`.
  - Tests: Final Result `matchedBy` per outcome and the echoed contract; Remember Result and
    Remember Update store both; Replay Stored Result returns them (null for older records); graph
    walk: timeout then replay of a `leadId` request answers `updated` with `matchedBy: lead_id`;
    the sticky note describes the contract.
- [ ] **12. Final checks**
  - `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, the `lead-link-*` integration files and the
    existing Salesforce lead integration files.
