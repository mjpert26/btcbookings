# Package B: host swap core, task list

Scope: spec sections 1, 2.1 to 2.6 and 2.8; decisions A2 to A7, A10, A22, A23, A26; contracts C2,
C6, C8, C9 (00-overview.md) and 00-amendments.md. One task is one test-first cycle and one commit;
tick the task in the same commit.

Test commands (package database `btc_test_wp_b`):

```bash
env -u DATABASE_URL npx vitest run --project unit <files>
env -u DATABASE_URL TEST_DATABASE_URL=postgres://postgres@127.0.0.1:54329/btc_test_wp_b npx vitest run --project integration <files>
```

- [x] **B0. Task list.** This file.

- [x] **B1. `explainHostAvailability` (spec 2.2).** Pure reasons for one host over one booking,
  sharing the prepared-host logic of `isHostFree()`: hard blocks `host_double_booked` (BTC holds)
  and `target_no_calendar` (not eligible); soft conflicts `outlook_busy` (with showAs, filtered by
  the host's unavailable set), `out_of_office` (showAs `oof`), `time_off`, `outside_working_hours`
  (the host's own schedule must contain the slot; buffers may fall outside) and
  `outlook_not_verified` (not checked live). Only blocks overlapping the blocked range; times as
  ISO strings; duplicates removed; sorted.
  Files: `src/server/scheduling/slots.ts`, `src/server/scheduling/index.ts`.
  Tests: `tests/unit/host-swap-explain.test.ts` (each conflict and hard block, buffers, DST day,
  all-day out of office in the host's zone, free host, never a subject).

- [x] **B2. Caller view rules (A3, A4, A26).** Pure helpers: collapse `time_off` and
  `out_of_office` into one `unavailable` without times for non-managers; `canForce` false on MCP,
  with hard blocks, and for team admins when a conflict is time off or out of office; the order
  of hard blocks; force reason rules (3 to 500 characters). (`repNoShowCheckExempt` uses
  `swapExemptFromRepNoShowCheck` from `src/lib/no-show-rules.ts`.)
  Files: new `src/server/booking/swap-rules.ts`.
  Tests: `tests/unit/host-swap-rules.test.ts`.

- [ ] **B3. `loadPoolHost` and own schedules (spec 2.2, 2.8).** `loadPoolHost(db, userId, teamId |
  null)`: the individual branch of `loadPool` keyed by user id, with the user's active
  `team_members` row on team pages; null for unknown or inactive users. `loadAvailability(...,
  { hostSchedules: true })` gives every host their own default schedule (individual pages too) and
  keeps the page schedule only when the page has its own. `confirmSlot` passes `hostSchedules` and
  an optional `mode`. `insertBookingHosts` writes `assignment` and, when given, copies
  `assigned_at`.
  Files: `src/server/booking/load.ts`, `src/server/booking/engine.ts`.
  Tests: `tests/integration/host-swap-pool.test.ts`.

- [ ] **B4. Role-aware Outlook delete and swap outbox helpers (spec 2.4 step 7, 2.5).**
  `graph_event_delete` reads `payload.role` and uses the 3-argument
  `app.outlook_delete_superseded`; payloads without a role keep the 2-argument check.
  `enqueueGraphDelete` takes `role` and `runAt`; `clearOldTeamsLink` moves to `side-effects.ts`
  (exported, used by `booking/jobs.ts`).
  Files: `src/server/graph/jobs.ts`, `src/server/booking/side-effects.ts`, `src/server/booking/jobs.ts`.
  Tests: `tests/integration/host-swap-outlook-delete.test.ts` (former primary back as collective
  co-host loses the old organizer event; back as primary keeps it; no role keeps the 2-argument
  behaviour; the booking page failure list still shows the dead removal).

- [ ] **B5. `checkHostAvailability` (spec 1, 2.1 item 1, 2.2, 2.3; A2, A3, A10, A23, A26).**
  Permission under the caller's RLS (`app.can_swap_booking_host`), page role on the service
  connection, booking and target hard blocks, `fromUserId` resolution (`from_required`,
  `host_not_on_booking`), live Outlook check (injected `liveBusy`, 5 s), the booking's own event
  of a returning target ignored, caller view from B2.
  Files: `src/server/booking/swap.ts`.
  Tests: `tests/integration/host-swap-check.test.ts`: admin full detail; team admin sees
  `unavailable` without times and cannot force; `outlook_not_verified` when live fails; working
  hours, time off, out of office, double booking; every hard block; `not_found`; `forbidden` for
  agent, manager, page owner, active host, team admin of another team and a team admin targeting
  a non-member; an admin signed in as someone refused.

- [ ] **B6. `swapBookingHost` transaction (spec 2.1, 2.4; A3 to A6).** Force rules, re-check of
  `app.swap_host_role` and state after `lockAssignment` and the booking row lock, time off re-read,
  `host_changed`, `target_already_host`, already applied (`changed: false`, `appliedSwap`),
  savepoint insert with `assignment` (`host_double_booked` on 23P01, even forced),
  `reassigned_at` (one `booking.reassigned`), flagged to confirmed, round-robin credit only for a
  first assignment of a team member, `booking.reassign` audit (collapsed codes, no reason) and the
  admin-only `booking_swap.detail` for forced swaps.
  Files: `src/server/booking/swap.ts`.
  Tests: `tests/integration/host-swap-service.test.ts`: individual, round robin, collective primary
  and co-host; flagged; busy refused then forced; time off refused for a team admin even forced,
  allowed for an admin; BTC double booking refused even forced; target previously on the booking;
  A to B to A credit; started, cancelled, rescheduled, imported refused; roles; audit and RLS of
  the detail entry (page owner, team admin, hosts, managers cannot read it); two concurrent swaps
  (one wins); `fromUserId` omitted then another swap wins gives `host_changed`.

- [ ] **B7. Swap side effects (spec 2.5; A7, A8).** One outbox call per swap: Outlook upsert,
  delete of the old primary event after 60 s with `role: 'primary'` (primary changes only), Teams
  link cleared only when the primary changes, three emails with `swap`, reminders moved, Slack
  channel post and new host DM (existing settings), removed host DM only with `SLACK_HOST_DMS`,
  admin post for forced swaps and team admin self-assignment (no invitee details, no reason),
  owner sync only through `enqueueOwnerSyncForSwap`.
  Files: `src/server/booking/side-effects.ts`, `src/server/booking/swap.ts`.
  Tests: `tests/integration/host-swap-side-effects.test.ts`: switches and settings off (no Slack
  job except a forced swap's admin post, no `sf_lead_owner_sync`, `salesforceOwner` reasons),
  switches on, co-host swap (no delete, link kept), keys and order.

- [ ] **B8. Idempotency (spec 2.1 item 7).** Caller-scoped `requestKey` in `after.requestKey`;
  lookup before the state checks and again inside the locked transaction (advisory lock on the
  key); replay returns the stored result with `replayed: true` even after the hosts changed; a
  different body is `idempotency_conflict`; two callers with the same key do not collide.
  Files: `src/server/booking/swap.ts`.
  Tests: `tests/integration/host-swap-idempotency.test.ts`.

- [ ] **B9. Pinned hosts on reschedule (spec 2.8; A22).** When an active host has `assignment`,
  `rescheduleSlots` and `rescheduleByInvitee` (and so REST and MCP reschedules) build the pool from
  the booking's active hosts with `loadPoolHost` (own schedule, time off, Outlook, BTC holds), keep
  their roles, skip `chooseHosts`, copy `assigned_at` and set `assignment = 'swap'` on swapped
  rows; no forcing.
  Files: `src/server/booking/manage.ts`, new `src/server/booking/pinned-hosts.ts`.
  Tests: `tests/integration/host-swap-reschedule.test.ts`: individual, collective co-host and
  round-robin swaps survive a reschedule and the swapped host's availability decides the slots;
  forced swap then reschedule needs the host free; the new booking's primary (Lead owner) is the
  swapped host; bookings without a swapped host reschedule as before; REST reschedule pinned.

- [ ] **B10. REST endpoints (spec 2.6; C8).** `src/server/api/services/hostSwap.ts`
  (`reassignBookingHost`, `hostAvailability`, `reassignSchema`, `hostAvailabilityQuerySchema`),
  `POST /api/v1/bookings/{id}/reassign`, `GET /api/v1/bookings/{id}/host-availability`;
  `SwapError` to `launchApiError`; writes in `inCallerContext` (via `api`).
  Tests: `tests/integration/host-swap-api.test.ts`: 200 `{ booking, reassignment }`; 409 shapes
  (`host_unavailable` details, hard blocks, `idempotency_conflict`); 400 `invalid_request` and
  `from_required`; 403 `admin_only` for non-admin keys; 404; audit via `api`; availability GET.

- [ ] **B11. MCP tools and OpenAPI (spec 2.6; C9).** `reassign_booking_host` (DESTRUCTIVE,
  `openWorldHint: true`, no `force` or `reason`), `check_host_availability` (READ);
  `hostSwapPaths()`.
  Files: `src/server/mcp/tools-host-swap.ts`, `src/server/api/openapi-host-swap.ts`.
  Tests: `tests/unit/host-swap-mcp.test.ts` (annotations, schema, paths);
  `tests/integration/host-swap-api.test.ts` (MCP swap as admin via `mcp`, `host_unavailable` with
  `MCP_CANNOT_FORCE_MESSAGE` and `canForce: false`).

- [ ] **B12. Verification.** `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, the B integration
  files; fix and commit anything they find.
