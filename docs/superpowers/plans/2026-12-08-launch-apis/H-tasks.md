# Package H tasks: merchant no-shows, disputes, cancellation rule

Scope: spec 6.1, 6.2, the dispute parts of 6.5, 6.8 and section 10; decisions A12, A21, A23, A25.
Contracts C2 (no-show functions, cancel guard, webhook checks), C7 (summary), C8 (REST), C9
(MCP and OpenAPI), C10 (audit), C11 (webhooks), C13 (booking page slots). Each task is one
test-first cycle and one commit; tick it in the same commit.

Integration tests run with
`env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_h`.

- [x] **H1. Cancel after the start in `cancelBookingAsHost`** (spec 6.8, A21)
  - Files: `src/server/booking/host-actions.ts`.
  - Step 1 reads `start_at <= now()` and `app.is_admin()` in the caller's transaction. Started and
    not an admin: new result `started`; started and a reason under 3 characters: `reason_required`.
    The trigger's 42501 and 23514 map to the same results. `booking.cancel` gains
    `after.afterStart = true` when it applies.
  - Tests `tests/integration/cancel-after-start-host.test.ts`: host, page owner and team admin
    refused after the start and during the meeting (nothing changes, no jobs); admin with a reason
    cancels and the audit says `afterStart`; admin without a reason refused; an admin signed in as
    the host refused; manager and an unrelated agent get `not_found`; before the start hosts
    cancel as before without `afterStart`.

- [x] **H2. Booking page Cancel after the start** (spec 1, 6.8)
  - Files: `src/app/(app)/bookings/_actions.ts`, `src/app/(app)/bookings/[id]/CancelBookingSlot.tsx`,
    `src/app/(app)/bookings/[id]/CancelBooking.tsx`.
  - The action maps `started` and `reason_required` to messages (field error on the reason). After
    the start the slot renders Cancel only for admins (the session user's role, so not while signed
    in as a host), with a required reason of 3 to 500 characters.
  - Tests `tests/integration/cancel-after-start-web.test.ts`: action results for host, admin with and
    without a reason, admin signed in as the host; booking page HTML for host and admin before and
    after the start.

- [x] **H3. REST and MCP cancel** (spec 6.8, C8)
  - Files: `src/server/api/services/booking-cancel.ts`.
  - After the start: 409 `reason_required` without a reason; `started` (not reachable with admin
    keys) is 403 `forbidden`.
  - Tests `tests/integration/cancel-after-start-api.test.ts`: REST POST `/cancel` with an admin key
    (409 without a reason, 200 with one, audit via `api` with `afterStart`); MCP `cancel_booking`
    (error `reason_required`, then success, via `mcp`); non-admin key 403 `admin_only`; before the
    start no reason needed.

- [x] **H4. Outlook delta ignores started meetings** (spec 6.8)
  - Files: `src/server/graph/delta.ts` (conflict candidates add `b.start_at > now`).
  - Tests `tests/integration/cancel-after-start-delta.test.ts`: deleting or moving a started
    meeting's event on `auto_cancel` and `flag` pages changes nothing (status, jobs, audit); the
    same change before the start still cancels or flags.

- [x] **H5. Merchant no-show service** (spec 6.2, 6.5 disputes, A12, A23, C10)
  - Files: `src/server/no-shows/service.ts` (new): `markMerchantNoShow`, `undoMerchantNoShow`,
    `MerchantNoShowError`, actor type `{ user, surface }`.
  - Runs `app.mark_merchant_no_show` / `app.undo_merchant_no_show` in the caller's RLS
    transaction, writes `booking.merchant_no_show` (only when created) or
    `booking.merchant_no_show_undo` in it (never the note), returns `noShows` read under RLS. Refuses
    while signed in as someone before any SQL. SQLSTATEs map through `noShowErrorCode`.
  - Tests `tests/integration/merchant-no-show-service.test.ts`: active host from the start to end +
    7 days; admin any time; team admin, page owner, manager, other agent and a removed host refused;
    before the start `not_started`; cancelled `not_live`; imported `imported`; signed in as someone
    refused in TS (nothing written) and in SQL; replay writes no second entry; undo `not_marked`;
    audit actor, via and no note; a mark on a booking with an active rep row raises a dispute while
    the answer and the booking entry do not mention it (a host's answer never shows a record-mode
    row); undo withdraws the dispute; no Salesforce, Slack or email job with the switches at their
    deploy values.

- [x] **H6. Booking page merchant no-show panel** (spec 6.6, A12, A23)
  - Files: `src/app/(app)/bookings/[id]/MerchantNoShowPanel.tsx`,
    `src/app/(app)/bookings/[id]/merchant-no-show-actions.ts`, new
    `src/app/(app)/bookings/[id]/MerchantNoShowControls.tsx` (client dialogs).
  - Panel loads `app.can_mark_merchant_no_show` and the merchant summary under the viewer's RLS.
    "Mark merchant no-show" (confirmation, optional note) when allowed; notice "Merchant no-show,
    marked by <name> on <date time>" with the note and "Undo" when allowed; controls disabled while
    signed in as someone. Actions use `requireUser`, `assertNotImpersonating`, Zod, `audited`,
    `revalidatePath`.
  - Tests `tests/integration/merchant-no-show-page.test.ts`: page HTML for host before and after the
    start, host after 7 days, admin, team admin, manager, an admin signed in as the host; actions
    (mark, replay, undo, impersonation refused, validation, refusal messages).

- [x] **H7. REST merchant-no-show** (spec 6.2, C8, C9)
  - Files: `src/server/api/services/merchantNoShows.ts` (new), `src/app/api/v1/bookings/[id]/merchant-no-show/route.ts`
    (new), `src/server/api/openapi-merchant-no-show.ts`.
  - POST `{ note? }` (at most 500) answers `{ data: { noShows, created } }`; DELETE `?reason=` (at
    most 200) answers `{ data: { noShows } }`; errors 404, 409 `not_started` / `not_live` /
    `imported` / `not_marked`, 400 `invalid_request`.
  - Tests `tests/integration/merchant-no-show-api.test.ts`: every success and error above through
    the route with an admin key; replay `created: false`; non-admin key 403; audit via `api`; the
    OpenAPI document lists both operations.

- [x] **H8. MCP tools** (spec 6.2, C9)
  - Files: `src/server/mcp/tools-merchant-no-show.ts`.
  - `mark_merchant_no_show` and `undo_merchant_no_show`, WRITE, over the API service.
  - Tests `tests/unit/merchant-no-show-mcp.test.ts` (names, annotations, input schemas, listed in
    TOOLS) and MCP cases in `tests/integration/merchant-no-show-api.test.ts` (mark and undo through
    `handleBody`, audit via `mcp`, refusal codes).

- [x] **H9. Slim no-show webhook body** (spec 10, A25, C11)
  - Files: `src/server/webhooks/no-show-body.ts` (new): `buildNoShowEventBody(db, { bookingId,
    event, eventId, occurredAt, noShowId })`.
  - Built from the row's fixed fields; mark events carry `removedAt: null`; rep events only for
    `notify` rows; `userId` on rep events only; null when the row does not match the event.
  - Tests `tests/integration/webhook-no-show-body.test.ts`: the body of each of the four events; no
    invitee name, email or phone, answers, location, notes, undo or clear reasons, mode or
    Salesforce Ids; record-mode rows, mismatched events and imported bookings give null.

- [x] **H10. Dispatcher sends the slim body** (spec 10, C11)
  - Files: `src/server/webhooks/jobs.ts`.
  - `dispatchSchema` gains optional `noShowId`; no-show events use `buildNoShowEventBody` (no body:
    `skipped: no_show_body_unavailable`); rep events leave out team-limited endpoints.
  - Tests `tests/integration/webhook-no-show-dispatch.test.ts`: mark then undo before dispatch
    delivers two correct slim bodies; a merchant row and a rep row on one booking give distinct
    bodies; a team-limited endpoint gets its team's merchant events and never a rep event (even
    with the constraint lifted); the delivered request is signed and slim; existing events keep the
    full body.

- [x] **H11. Admin > Webhooks rule for rep events** (spec 10)
  - Files: `src/server/webhooks/admin.ts`, `src/app/(app)/admin/(admin-only)/webhooks/page.tsx`,
    `src/app/(app)/admin/(admin-only)/webhooks/SecretForms.tsx`.
  - Create and update refuse the rep events on an endpoint limited to a team; the form leaves the
    four new events unchecked by default and says rep events need an endpoint for all pages.
  - Tests `tests/integration/webhook-no-show-admin.test.ts`: create and update refusals, allowed
    combinations, nothing written on refusal, page HTML defaults.

- [x] **H12. Internal e2e** (spec 15 e2e)
  - Files: `tests/e2e/merchant-no-show.internal.spec.ts` (new).
  - Mark merchant no-show appears only after the start, mark and undo; Cancel hidden for a host
    after the start; an admin's Cancel after the start needs a reason. Run once on port 3108 with
    `btc_e2e_wp_h`, then stop the server and drop the database.

- [x] **H13. Final checks**
  - `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, the integration files H added or changed.

## Results (H13)

- `pnpm typecheck` and `pnpm lint` pass.
- `pnpm test:unit`: 974 of 975 pass. The one failure is
  `tests/unit/launch-api-registration.test.ts` (Package A), which expects every MCP tool module to
  stay empty; H fills `MERCHANT_NO_SHOW_TOOLS`.
- Integration (the ten H files plus the existing suites that cover the changed code): 312 of 314
  pass. The two failures are in `tests/integration/launch-booking-page.test.ts` (Package A), which
  renders the booking page with `renderToStaticMarkup`; that cannot render the async
  `MerchantNoShowPanel` slot. `tests/integration/booking-page-outlook.test.ts` fails the same way.
  Both pass when their page helper uses `prerender` from `react-dom/static` and drops the
  `<!-- -->` text separators.
- e2e `tests/e2e/merchant-no-show.internal.spec.ts`: 4 of 4 pass on port 3108 with `btc_e2e_wp_h`.
