# Package C: Swap UI and messages (task list)

Scope: spec 2.7 (Change host dialog, with the Salesforce line of 3.7) and 9 (swap emails, Slack
`booking_removed`, "previously" lines, admin channel posts), contracts C6, C12 and C13, amendment 5.
Tests use the prefix `swap-messages-` (and `tests/e2e/change-host.internal.spec.ts`). Integration
database `btc_test_wp_c`. One task is one test-first cycle and one commit.

Decisions taken here (where the spec is silent):

- A host email or DM goes out only while it still applies: `host_booking_assigned` only while the
  recipient is an active host (a host swapped away again never receives merchant details);
  `host_booking_removed` and the `booking_removed` DM only while the recipient is still off the
  booking; `booking_host_changed` is skipped as `superseded` when the swap's new host is no
  longer an active host (the later swap sends its own).
- `booking_host_changed` for a collective co-host change names the new co-host and says the
  organizer sends an updated invitation (the Teams link does not change); the "new calendar
  invitation ... earlier invitation is cancelled" sentence is for a primary change.
- The removed host's email names the page, time, new host and actor only: no invitee name,
  email, phone or answers, and no Reply-To to the merchant.
- The dialog's check action is refused while signed in as someone, like the swap (the button
  is disabled then).

## Tasks

- [x] 1. Slack "previously" line. `BookingNoticeData.previousHostName`; `bookingNoticeText("reassigned")`
  adds `*Previously:* <name>` (escaped); `loadBookingNoticeData` reads the latest reassigned host.
  Files: `src/server/slack/booking-notice-text.ts`, `src/server/slack/booking-notices.ts`.
  Tests: unit `swap-messages-notice-text.test.ts` (line only for reassigned, escaped, absent without a
  previous host); integration `swap-messages-slack.test.ts` (channel post and new host DM after a
  reassignment name the previous host; created notices unchanged). Spec 2.5, 9.
- [x] 2. Slack `booking_removed` DM. `bookingRemovedText()` ("You were removed from <page> on <time>.
  New host: <name>.", recipient's zone); `handleBookingRemovedDm` replaces A's stub: gated by
  `SLACK_HOST_DMS`, skips when the user is back on the booking, the meeting is over or the booking is
  missing; finds the new host by role and assignment time. Files: `src/server/slack/dm-booking-removed.ts`,
  `src/server/slack/booking-notice-text.ts`. Tests: unit (text, escaping, no invitee name, email, phone
  or answers); integration (sent through the fake Slack; switch off sends nothing; back on booking;
  inactive user; collective co-host replaced). Spec 9, A7.
- [x] 3. Admin channel texts. Tests for `forcedSwapAdminText` and `selfAssignAdminText` (Eastern
  time with the abbreviation in both DST halves, escaping of every name including mentions and line
  breaks, overridden kinds in order, no reason or invitee text, link fallback); fix what they find.
  File: `src/server/slack/swap-admin-text.ts`. Test: unit `swap-messages-admin-text.test.ts`. Spec 9, A4.
- [x] 4. Invitee email `booking_host_changed` template and catalogs. `email.hostChanged.*` in
  `messages/en.json` and `messages/es.json` (only that subtree); `booking-host-changed.tsx` and
  `renderHostChangedEmail()`: heading "Your meeting has a new host", new host, unchanged time, Teams
  join link, manage link, the new-invitation sentence (primary) or updated-invitation sentence
  (co-host). Files: `src/server/email/templates/booking-host-changed.tsx`, `src/server/email/render.ts`,
  messages. Test: unit `swap-messages-email-render.test.ts` (en and es, both roles, catalog keys and
  placeholders match in both languages, escaping by React). Spec 9.
- [x] 5. `email_send booking_host_changed` handler. Payload accepts the three new templates and
  `swap: HostSwapRef` (required for them); live booking only; `superseded` skip; waits for the Teams
  link like the rescheduled email; Reply-To the new host. File: `src/server/email/jobs.ts`. Test:
  integration `swap-messages-email.test.ts` (sent to the invitee in en and es; Teams wait defers;
  superseded; cancelled; Reply-To; host templates refused for the invitee; missing `swap` is permanent;
  no internal Ids or Salesforce Ids in the email). Spec 2.5, 9.
- [x] 6. `host_booking_assigned` email. Template as the "New meeting booked" notice headed "A meeting
  was assigned to you by <actor>" (self-assignment worded for the actor), booking link; handler sends
  it whatever `notify_host_by_email` says, only while the recipient is an active host. Files:
  `src/server/email/templates/host-booking-assigned.tsx`, `host-booking-notice.tsx` (shared rows),
  `render.ts`, `jobs.ts`. Tests: unit render; integration (sent with answers and contact details to
  the new host; `notify_host_by_email` off still sends; swapped away again: skipped; inactive user). A7.
- [x] 7. `host_booking_removed` email. "You were removed from a meeting": page, time in the host's
  zone, new host, actor; dashboard link; no invitee name, email, phone or answers; no Reply-To.
  Handler skips when the recipient is on the booking again. Files: `host-booking-removed.tsx`,
  `render.ts`, `jobs.ts`. Tests: unit render; integration (no merchant details anywhere in subject,
  html, text or headers; swapped back: skipped; inactive user). A7, privacy rules.
- [x] 8. Dialog wording. `src/lib/change-host-text.ts` (client-safe): plain words for every hard block
  and swap error code, conflict lines with times in the viewer's zone ("unavailable" without times),
  the rep no-show and short-notice notes. Test: unit `swap-messages-change-host-text.test.ts` (every
  `HARD_BLOCKS` and `SWAP_ERROR_STATUS` code worded; DST; multi-day ranges). Spec 2.1, 2.2, 2.7.
- [x] 9. Dialog data. New `src/server/booking/swap-dialog.ts`: `loadChangeHostOptions(user, bookingId)`
  (permission with `app.can_swap_booking_host` under the user's RLS; live, not started, not imported;
  hosts to replace; candidates: team admins the page's active team members, admins every active user
  with the page's team first; impersonation flag) and `changeHostNotes(user, { bookingId, fromUserId,
  toUserId })` (permission for that target first, then `ownerSyncPlan` on the service connection,
  amendment 5; rep no-show exemption; short notice). Test: integration `swap-messages-dialog.test.ts`
  (admin, team admin, team admin of another team, active host, manager, agent, page owner, admin signed
  in as someone; cancelled, started, imported; Salesforce line only when `queued`: switch off, page
  setting off, owner mode, co-host, team admin through the service connection; no Salesforce Ids,
  weights, tiers or emails in the result). Spec 1, 2.7, 3.7.
- [ ] 10. Server actions. `change-host-actions.ts`: `checkChangeHostAction` (requireUser,
  assertNotImpersonating, Zod, `checkHostAvailability` on surface `web`, notes, worded result) and
  `changeHostAction` (requireUser, assertNotImpersonating, Zod with a 3 to 500 character reason when
  forcing, `audited(swapBookingHost, user)`, `fromUserId` always sent, SwapError codes worded,
  `host_unavailable` returns the new conflicts, revalidate booking, list and dashboard). Test:
  integration `swap-messages-actions.test.ts` with the swap service mocked (impersonation refused
  before any call; reason rules; arguments passed; every error code; success). Spec 2.1, 2.7, A4, A23.
- [ ] 11. Slot and dialog. `ChangeHostSlot.tsx` (button for admins and team admins of the page's team
  on live, future, not imported bookings; `BlockedControl` while signed in as someone) and
  `ChangeHost.tsx` (host to replace, searchable new host list, Check availability, result region
  with `aria-live`, Change host when free, Assign anyway with required reason "visible to admins
  only" only when `canForce`, the notes; selection changes clear the result). Test: integration
  `swap-messages-booking-page.test.ts` rendering the booking page per role and state, and no
  Salesforce Ids or internal flags in a team admin's markup. Spec 2.7, amendment 5.
- [ ] 12. e2e `tests/e2e/change-host.internal.spec.ts`: button per role, disabled while signed in as
  someone, dialog labels and keyboard use; with B's service: Assign anyway needs a reason, hidden for a
  team admin on "unavailable", swap updates the hosts card (titles tagged `@swap`). Spec 15 e2e.
- [ ] 13. Final checks: `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, the integration files above;
  report results and needs from other packages.
