# Launch APIs: host swap, Salesforce Lead link and owner sync, time off API, no-shows

Status: approved by the owner on 2026-12-08 (revision 3). Built on the owner's decisions of
2026-12-08 and read-only research of the code, n8n and Salesforce (research notes and the go-live
checklist draft are kept outside the repository).

Revision 2 answered two independent design reviews; section 21 maps every issue to the place where it
is fixed, and section 22 lists what was considered and rejected. Revision 3 records the owner's
answers (section 19) and adds the per-page owner sync setting (3.7). Scope: everything below ships in
one release with 9dbd167, deployed in two pushes (Q5).

Base: release branch `ui-refresh` at 9dbd167 (production runs 1958095). Everything below ships in the
same release as 9dbd167. Paths are relative to the repository root.

## Goal

Give admins and team admins a safe way to change the rep on a meeting, keep the Salesforce Lead in
step with the rep, let API bookings attach to a known Lead, expose time off through the API, and
record merchant and rep no-shows, without weakening what the release branch already settled
(admin-only API and MCP, RLS, jobs outbox, audit). A rep no-show counts against an employee, so the
design prefers "not evaluated" over a doubtful record, and closes the ways a rep could avoid the
check.

## Decisions

Owner decisions (2026-12-08) are taken as given. Where the owner did not say, this design picks a
default. Each default can be changed by the owner without changing the rest of the design. Open
questions are in section 19.

| # | Topic | Decision in this design |
|---|---|---|
| A1 | "By API" | The REST API and MCP stay admin-only (`canUseIntegrations`, checked per request), as reviewed in 9dbd167. "By API" means an admin key. Team admins and reps use the booking page buttons. The owner kept the API admin-only for launch (Q6). |
| A2 | Swap targets | Admin: any active user with a healthy Outlook connection. Team admin: active members (`team_members.status = 'active'`) of the page's team who are active users with a healthy Outlook connection. The Salesforce parking owner is not a BTC concern at swap time (section 3.2). |
| A3 | Swap checks | Hard blocks (never overridable): booking imported, not live, already started; target inactive, already an active host, no healthy Outlook connection, BTC double booking; host changed since the request started. Soft conflicts: Outlook busy, Outlook could not be checked live, outside working hours (admins and team admins may override), time off or out of office (only admins may override). Daily caps are not checked. |
| A4 | Forcing | "Assign anyway" (web) and `force: true` (REST) require a reason of 3 to 500 characters. MCP cannot force. The booking history shows that the swap was forced and which kinds of conflict were overridden (codes only); the reason and conflict times are in an admin-only audit entry. Every forced swap is posted to the admin Slack channel. |
| A5 | Flagged bookings | Can be swapped. The swap sets `status = 'confirmed'` and clears `flagged_reason`. The previous reason is kept in the audit entry. |
| A6 | Round-robin credit | The new host gets `recordRoundRobin` only the first time they are assigned this booking (no earlier `booking_hosts` row) and only when they are a member of the page's team. The old host is not debited. |
| A7 | Host notices | Both hosts are emailed on every swap, regardless of `notify_host_by_email`. The removed host's email carries no merchant contact details or answers. Slack DMs follow `SLACK_HOST_DMS`. |
| A8 | Salesforce owner sync scope | When a manual swap changes the primary host, the page's Salesforce settings have owner mode `assigned_host` and the per-page setting "Change the Salesforce Lead owner when the host changes" (`sync_owner_on_host_change`, off by default, 3.7) turned on, and the global switch `SF_LEAD_OWNER_SYNC` is on. The job syncs the Lead owner to whoever is the primary host when it runs (level-triggered). Partner protection is checked when the job runs. Automatic queue reassignments are optional item O1. The open "Meeting Booked" Task moves with the Lead. |
| A9 | Owner change guard | Change the owner only when the Lead is owned by a Salesforce user who maps to anyone who has been a host of this booking or of the bookings it was rescheduled from, a queue, or the integration user. Otherwise skip with `owner_changed_elsewhere`, shown to admins. Owner decision (Q4): owner sync is a per-page setting (A8, 3.7); within it this guard stays, and an admin can override it for one booking with "Re-sync Salesforce owner" (3.6). |
| A10 | Imported Calendly bookings | Excluded from swaps, owner changes, merchant no-shows and rep no-show checks. |
| A11 | Lead Id on an API booking | Stored in its own column (`sf_lead_id_requested`) and used for lookup at once. Lead Create uses it only while `SF_LEAD_ID_MATCH` is on, after the updated workflow has passed its tests. n8n refuses to write when the Lead's email or phone does not match the invitee. Not found, converted or mismatched: the lead job ends `skipped` with a visible reason and nothing is written; a Lead is never created in its place while the switch is on. While the switch is off, the booking is sent to Lead Create exactly as an API booking without the field is today. |
| A12 | Merchant no-show | Marked or undone by any active host of the booking from its start until 7 days after its end, and by admins at any time. Not by team admins, page owners or managers. Not while an admin is signed in as someone. Allowed while a rep no-show is recorded: the rep record then becomes "disputed" for admin review. Not written to Salesforce, no Slack. |
| A13 | Rep no-show attribution | The active primary host at check time, and only when that rep owned the Salesforce Lead at the meeting start. Not when the primary got the booking through a forced swap, or was assigned it by any reassignment less than 2 hours before the start. Collective co-hosts are not charged. |
| A14 | Bookings that cannot be evaluated | Recorded as "not evaluated" with a reason, never as a rep no-show: no confirmed Lead, Lead deleted or merged, rep not found in Salesforce, Lead owned by someone else at the start, Lead booked for a different meeting time, Lead converted outside the window, Status Detail no longer "Meeting Booked" before the meeting, other open records with the same email, history missing or inconsistent, booking flagged, cancelled after the start, forced or late assignment, Outlook event never created. |
| A15 | Rep no-show and time off | A rep cannot be put on a meeting over time off except by an admin's forced swap, which is not evaluated (A13). Time off added after a normal assignment: still evaluated; the evidence says so and an admin can clear the record. |
| A16 | Rep no-show rollout | Mode switch `off`, `record`, `notify`. `record` rows are visible to admins and managers only, enforced by RLS; no DM, admin post, Salesforce Task or webhook. Deploy with `off`. (Owner: confirmed, Q2.) |
| A17 | Rep no-show rule | Rep no-show only when, at check time, the Lead is not converted, its Status Detail is still "Meeting Booked", and between the meeting start and 30 minutes after its end no non-integration user changed Status or Status Detail and no "Meeting No Show" stamp was set. (Owner: confirmed Status or Status Detail, Q1.) |
| A18 | Clearing and disputes | Admins can clear a rep no-show with a reason, or keep a disputed one. (Owner: clearing confirmed, Q3. Q7 stays open until before `notify`.) |
| A19 | Rep no-show Task | On the Lead only. Subject "BTC Scheduler: Rep No-Show [<bookingId>]", Status Completed, owner the rep, TaskSubtype Task, Type Other, no call fields. Converted Lead at Task time: no Task. On clear, the Task is renamed "(cleared)", not deleted. Switch `REP_NO_SHOW_SF_TASK` (Q10). |
| A20 | Salesforce user mapping | New owner and charged rep: by email in n8n (Username first, then Email, active Standard users only, ambiguous is an error), with an admin-set override per BTC user. Guard and Task move: every user, active or not, whose Email or Username equals a host's email, plus overrides. Lead Create and the shared writer keep their plain Email lookup (documented gap, O12). |
| A21 | Cancellation after the start | Only admins can cancel a booking once it has started, with a reason of at least 3 characters. Enforced in the server action and by a database trigger. Outlook deletions or moves of a started meeting no longer cancel or flag the booking. |
| A22 | Reschedule after a swap | A manually swapped host is kept when the booking is rescheduled (any path). The new time is checked against the kept hosts' own availability. |
| A23 | Sign in as | Swaps and merchant no-show marks and undos are refused while an admin is signed in as someone, as Outlook actions already are. |
| A24 | n8n jobs | All n8n job kinds run on their own cron lane with a circuit breaker, so a slow n8n or Salesforce never delays confirmation emails, Outlook or Slack. |
| A25 | Webhooks | Merchant no-show events can go to any endpoint. Rep no-show events are a separate pair of events that only unscoped endpoints can subscribe to. All no-show events use a slim body without invitee contact details, answers, notes or reasons. |
| A26 | Privacy in the swap check | Callers who are not managers see time off and out-of-office conflicts as "unavailable", without times. |

## 1. Who may do what

Server checks are authoritative; the UI only hides what a role cannot use.

| Action | Admin | Team admin | Active host of the booking | Manager | API / MCP |
|---|---|---|---|---|---|
| Swap host | Any booking, any eligible user (A2) | Bookings of their team's pages, to active members of that team; cannot override "unavailable" | No | No | Admin keys; MCP cannot force |
| Check host availability | Yes, full detail | Same scope as swap; time off and out of office shown as "unavailable" | No | No | Admin keys |
| Re-sync Salesforce owner | Yes | No | No | No | No |
| Cancel after the start | Yes, with a reason | No | No | No | Admin keys, with a reason |
| Mark or undo merchant no-show | Any time | No | From start to end + 7 days | No | Admin keys |
| Clear or keep a rep no-show | Yes | No | No | No | Admin keys (clear) |
| See no-shows on a booking | All bookings, all rows | Team pages; rep rows only in `notify` mode | Own bookings; rep rows only in `notify` mode | All rows, read only | Admin keys |
| No-show report (`/admin/no-shows`) | Yes | No | No | Read only | No |
| Team Distribution card counts | All | Merchant no-shows and `notify`-mode rep no-shows of their team | No | All | No |
| Time off API | Yes | No | No | No | Admin keys |
| Lead Id on a booking, lookup by Lead Id | Yes | No | No | No | Admin keys |
| Salesforce user override, Salesforce job retry | Yes | No | No | No | No |

An admin signed in as someone has that person's rights (the session user), as everywhere else, except
that swaps and merchant no-show marks and undos are refused while signed in as someone (A23).

## 2. Host swap

### 2.1 Behaviour

1. The actor picks the host to replace (`fromUserId`) and the new host (`toUserId`). `fromUserId` is
   resolved once, at the start of the request: when given it must be an active host; when omitted
   and the booking has exactly one active host, it is that host; collective bookings with more than
   one active host require it (`from_required`). The resolved value is passed to the availability
   check and into the transaction, which refuses with 409 `host_changed` if that user is no longer
   an active host. The web dialog always sends `fromUserId` (the host shown when the dialog opened),
   so a second admin's swap can never silently replace the first one's.
2. The server checks the target live in Outlook over the booking's blocked range (the page's buffers
   included), plus time off and working hours. If there is a soft conflict and the request is not
   forced, it answers 409 with the reasons and changes nothing. Only admins may force over time off
   or out of office (A3).
3. On success the target takes the old host's role (primary or collective). The old host's row is
   set `active = false, reassigned_at = now()`, which fires the existing `booking.reassigned` webhook.
4. Primary changed: the new host's Outlook event is created (new Teams link), then the old host's
   event is deleted (the merchant receives the Outlook cancellation after the new invitation).
   Collective co-host changed: the primary's event is updated with the new attendee list; the Teams
   link does not change.
5. The merchant is emailed the new rep and the join link; both hosts are emailed; Slack channel post
   and host DMs; host reminders move to the new host; admin channel post for forced swaps and for a
   team admin assigning a booking to themselves; Salesforce owner sync job when A8 applies; audit.
6. Already applied (target active in that role, `from` reassigned): 200 with `changed: false` and
   `appliedSwap: { id, actorUserId, at, forced }` taken from the latest `booking.reassign` audit
   entry, so a caller can see that its own force and reason were not used.
7. Optional `idempotencyKey` (REST and MCP, 8 to 200 characters), scoped to the caller like
   `apiIdempotencyKey()`: `requestKey = api_<sha256(callerUserId:key)>`, stored in the audit entry's
   `after.requestKey`. A repeat with the same key returns the stored result with `replayed: true` and
   swaps nothing, even if the hosts changed since; the same key with a different body is 409
   `idempotency_conflict`. The lookup runs inside the locked transaction.

Swaps are refused once the meeting has started. The dialog warns when the start is less than 15
minutes away ("the merchant may not see the new invitation in time") but allows it. It also says
when the new host will not be checked for a rep no-show on this meeting (forced, or less than 2
hours before the start; A13).

### 2.2 Availability check

New exported pure function `explainHostAvailability(host, slot, blocked, opts)` in
`src/server/scheduling/slots.ts`, sharing the private `prepareHost()` logic with `isHostFree()`, so
the swap and the booking engine cannot disagree. It returns reasons instead of a boolean.
`confirmSlot(pool: [target])` is not reused: on individual pages it applies the owner's schedule,
not the target's, and returns no reasons.

Input is built by a new `loadPoolHost(db, userId, teamId | null)` (the individual branch of
`loadPool`, keyed by user id, with the target's `team_members` row on team pages) and
`loadAvailability()` with live blocks from `liveFreeBusyDetailed([toUserId], from, to, 5000)`
(`src/server/graph/busy.ts`). The booking being swapped is excluded from the target's BTC holds.
`loadPoolHost` is also used for pinned hosts on reschedule (2.8).

Result:

```ts
type HostCheck = {
  free: boolean;          // no hard blocks and no soft conflicts
  checkedLive: boolean;   // Outlook answered live for the target (source "live")
  canForce: boolean;      // every conflict can be overridden by this caller on this surface
  hardBlocks: HardBlock[];
  conflicts: SoftConflict[];
};
type HardBlock =
  | "imported" | "not_live" | "already_started" | "host_not_on_booking" | "host_changed"
  | "target_inactive" | "target_already_host" | "target_no_calendar" | "host_double_booked";
type SoftConflict =
  | { code: "outlook_busy"; start: string; end: string; showAs: "busy" | "tentative" | "workingElsewhere" }
  | { code: "outlook_not_verified" }              // live call failed or timed out; cache was used
  | { code: "time_off"; start: string; end: string }               // managers and admins only
  | { code: "out_of_office"; start: string; end: string }          // managers and admins only
  | { code: "unavailable" }                       // time off or out of office, for other callers
  | { code: "outside_working_hours" };
```

Busy blocks are filtered by the target's `unavailable_show_as` setting as in the slot engine, and
only blocks that overlap the booking's blocked range are returned. Event subjects are never
returned. For callers who are not managers (`app.is_manager()` false, so team admins), `time_off`
and `out_of_office` are collapsed into one `unavailable` without times, matching the `time_off_select`
policy. `canForce` is false when a conflict is `time_off`, `out_of_office` or `unavailable` and the
caller is not an admin, and always false on MCP.

For a team admin, the target's calendar connection is read on the service connection after the
permission check (precedent: `activationStatus()` in `src/server/sync/admin.ts`).

### 2.3 Permission and RLS

New migration (section 13):

- `app.swap_host_role(p_actor uuid, p_booking uuid, p_to uuid) returns text`, SECURITY DEFINER,
  `set search_path = app, pg_temp`, execute revoked from `app_user` (service only). Returns `admin`
  when the booking exists and is not imported, the target is an active user and the actor is an
  active admin; `team_admin` when instead the page has a team, the actor has a `team_admins` row for
  that team (not `is_team_admin()`, which is also true for admins) and the target has an active
  `team_members` row on that team; otherwise null.
- `app.can_swap_booking_host(p_booking uuid, p_to uuid) returns boolean` = the function above with
  `app.current_user_id()` is not null, granted to `app_user`. Used by the booking page (show the
  button, build the candidate list) and the first permission check.

The swap writes `booking_hosts` and `app.jobs`, which `app_user` cannot do. Flow, as in
`cancelBookingAsHost`: permission check under `withSessionUser` / `asCaller`, then one service
transaction wrapped in `audited(fn, user)` (web) or `inCallerContext(caller, fn)` (API, MCP) so
`via` and the IP hash are recorded. The web action calls `assertNotImpersonating(user)` first
(A23). The service transaction calls `app.swap_host_role(actor, booking, to)` again after taking its
locks, so a role change between the two steps cannot slip through, and uses the returned role to
decide which conflicts the actor may override.

### 2.4 Transaction

New module `src/server/booking/swap.ts`: `checkHostAvailability(...)` and
`swapBookingHost(actor, input, { liveBusy?, now?, swapId? })`.

1. Outside the transaction: load the booking and page (`loadEventTypeById`), resolve `fromUserId`
   (2.1 item 1), run the availability check (live Outlook, 5 s timeout). Not forced and not free:
   409, nothing written. Forced: the check still runs so the overridden conflicts can be recorded;
   hard blocks and conflicts the actor may not override still refuse.
2. `lockAssignment(tx, loaded)`, then `bookingById(tx, id, { forUpdate: true })` (same lock order as
   create, reschedule and `reassignBooking`).
3. Re-check: `swap_host_role` not null, status `confirmed` or `flagged`, `start_at > now()`,
   `import_source is null`, `requestKey` not already used (else replay or conflict, 2.1 item 7).
   Already applied: return `changed: false` (2.1 item 6). `from` no longer an active host with
   `reassigned_at is null`: 409 `host_changed`. Target already an active host: 409
   `target_already_host`. Time off is re-read inside the transaction.
4. `hadRow = exists (select 1 from app.booking_hosts where booking_id = $1 and user_id = $to)`.
5. Savepoint: `delete from app.booking_hosts where booking_id = $1 and user_id = $to and not active`
   (the primary key is `(booking_id, user_id)`), then `insertBookingHosts(sp, id, [{ userId: to,
   teamMemberId, role: from.role, assignment: forced ? 'swap_forced' : 'swap' }], blockedRange(...))`
   (`assigned_at` takes its default `now()`). SQLSTATE 23P01 (exclusion `booking_hosts_no_overlap`):
   409 `host_double_booked`, even when forced.
6. `update app.booking_hosts set active = false, reassigned_at = now() where booking_id = $1 and user_id = $from`.
7. Primary changed: `clearOldTeamsLink(tx, id)` (moved from `src/server/booking/jobs.ts` to
   `side-effects.ts` and exported), so the email and Slack waits pick up the new link.
8. Flagged: `status = 'confirmed', flagged_reason = null`.
9. `recordRoundRobin(tx, teamMemberId)` only when the target is a team member and `hadRow` is false
   (A6).
10. Jobs (section 2.5), all keyed with a new `swapId` (uuid).
11. `writeBookingAudit(tx, { action: 'booking.reassign', actorUserId, before, after })` with
    `after = { swapId, manual: true, fromUserId, toUserId, role, forced, overriddenConflictCodes,
    checkedLive, previousStatus, previousFlaggedReason, requestKey? }`. Conflict codes are collapsed
    for the booking history (`outlook_busy`, `outlook_not_verified`, `unavailable`,
    `outside_working_hours`), because page owners, team admins and the hosts can read it. When
    forced, a second entry `booking_swap.detail` (entity type `booking_swap`, entity id `swapId`,
    `after = { bookingId, reason, conflicts }` with times) is written in the same transaction; only
    admins can read it (`audit_log_select`). Notes and Outlook subjects are never stored.

### 2.5 Side effects of a swap

| Job | Key | Notes |
|---|---|---|
| `graph_event_upsert` | `<id>:upsert:swap:<to>:<swapId>` | Creates the new primary's event or updates the attendee list |
| `graph_event_delete` (primary changed only) | `<id>:delete:<from>:<swapId>` | `run_at = now() + 60 s`, so the merchant gets the new invitation first. Payload gains `role: 'primary'`; the handler then skips the delete only when the user is again an active **primary** (`app.outlook_delete_superseded(booking, user, role)`, new 3-argument overload). A former primary who comes back as a collective co-host therefore still loses the old organizer event. Payloads without `role` use the existing 2-argument check |
| `email_send` `booking_host_changed` to the invitee | `<id>:host_changed:<swapId>` | New kind, en and es; waits for the Teams link like the rescheduled email |
| `email_send` `host_booking_assigned` to the new host | `<id>:host_assigned:<to>:<swapId>` | Always sent (A7) |
| `email_send` `host_booking_removed` to the old host | `<id>:host_removed:<from>:<swapId>` | Always sent; no merchant email, phone or answers |
| Host reminders | `cancelPendingReminders(tx, id, { userId: from })`, `enqueueAgentReminders(tx, { userIds: [to], keySuffix: swapId })` | Old host's pending reminders end dead with `host removed` |
| Slack channel post and new host DM | `enqueueBookingSlackNotices(tx, { event: 'reassigned', hostUserIds: [to], keySuffix: swapId })` | Existing path; text gains "previously <name>" |
| Slack DM to the removed host | `<id>:slack_removed:<from>:<swapId>` | New `slack_dm_send` template `booking_removed`, gated by `SLACK_HOST_DMS` |
| `slack_admin_alert` | `<id>:swap_admin_post:<swapId>` | Only for forced swaps and for a team admin assigning the booking to themselves (section 9) |
| `sf_lead_owner_sync` | `<id>:sf_owner:<swapId>` | Only when A8 applies (section 3) |
| `webhook_dispatch` `booking.reassigned` | existing trigger | Fired by `reassigned_at` |

Merchant reminders are unchanged (they load the current host when sent).

### 2.6 REST and MCP

All routes go through `apiRoute()` (admin-only keys, 120 requests per minute).

`POST /api/v1/bookings/{id}/reassign`

```json
{ "toUserId": "uuid", "fromUserId": "uuid (optional)", "force": false,
  "reason": "string, required when force is true", "idempotencyKey": "string (optional)" }
```

200:

```json
{ "data": {
  "booking": { "...": "BookingDetail" },
  "reassignment": {
    "id": "swapId", "changed": true, "replayed": false, "appliedSwap": null,
    "fromUserId": "uuid", "toUserId": "uuid", "role": "primary",
    "forced": false, "checkedLive": true, "overriddenConflicts": [],
    "repNoShowCheckExempt": false,
    "salesforceOwner": { "status": "queued", "reason": null }
  } } }
```

`salesforceOwner.status` is `queued` (a job was enqueued; its outcome, including a run-time
`partner_protected` skip, shows on the booking's Salesforce card and in Admin > Salesforce jobs) or
`not_applicable` with a reason that is final at enqueue time: `not_primary`, `owner_mode`,
`page_setting_off` (the page's `sync_owner_on_host_change` is off), `imported`, `disabled` (switch
off; no job). `repNoShowCheckExempt` is true when the swap was forced
or made less than 2 hours before the start (A13).

Errors (`{ "error": { "code", "message", "details" } }`):

| HTTP | Code | When |
|---|---|---|
| 400 | `invalid_request` | Zod failure; `force` without `reason` |
| 400 | `from_required` | Collective booking with more than one active host and no `fromUserId` |
| 403 | `admin_only` | Non-admin key (gate) |
| 403 | `forbidden` | Swap not allowed for this actor and target |
| 404 | `not_found` | Booking or target user |
| 409 | `imported`, `not_live`, `already_started` | Booking state |
| 409 | `host_not_on_booking`, `host_changed`, `target_already_host`, `target_inactive`, `target_no_calendar` | Hard blocks |
| 409 | `host_double_booked` | Target has an overlapping BTC booking; cannot be forced |
| 409 | `host_unavailable` | Soft conflicts; `details: { checkedLive, conflicts[], canForce }` |
| 409 | `idempotency_conflict` | Same `idempotencyKey`, different body |

`GET /api/v1/bookings/{id}/host-availability?userId=<uuid>&fromUserId=<uuid>` returns
`{ data: HostCheck }`. Read-only; same permission as the swap.

MCP tools in `src/server/mcp/tools.ts`, using the same services and Zod schemas:
`reassign_booking_host` (DESTRUCTIVE, `openWorldHint: true`, like `cancel_booking`: it sends the
merchant an Outlook cancellation and changes the Salesforce owner) with no `force` or `reason` in its
schema, and `check_host_availability` (READ). On MCP, `host_unavailable` answers `canForce: false`
and the message "Resolve the conflict, or a person can use Assign anyway on the booking page." OpenAPI
paths in `src/server/api/openapi.ts`.

### 2.7 Booking page

`src/app/(app)/bookings/[id]/page.tsx`, new `ChangeHost.tsx` next to `CancelBooking.tsx`, server
actions in `src/app/(app)/bookings/_actions.ts` (`requireUser()`, `assertNotImpersonating(user)`,
Zod, `audited(..., user)`, `revalidatePath` of the booking, list and dashboard).

- "Change host" button: shown when `app.can_swap_booking_host` is possible for some target (admin,
  or team admin of the page's team), the booking is live, not started and not imported. While
  signed in as someone, the button is disabled with the existing impersonation hint.
- Dialog: host to replace (pre-selected and always sent); new host (team admins: active team
  members; admins: a search over active users, the page's team members first); "Check availability"
  shows Free, the soft conflicts (times only, "unavailable" for team admins, "could not check Outlook
  live"), or the hard block in plain words. Buttons: "Change host" when free; "Assign anyway" with a
  required reason ("visible to admins only") when every conflict may be overridden by this user.
  Notes in the dialog: the rep no-show exemption (A13) and the Salesforce owner sync. The swap call
  re-runs the check; it never trusts the earlier result.
- After the swap: the hosts card shows the new host and "Removed from this booking" for the old one
  (existing). The admin-only Salesforce card shows the owner sync status (queued, updated, unchanged,
  skipped with reason, failed) and "Re-sync Salesforce owner" (3.6).

### 2.8 Reschedule after a swap

A manual swap must survive a reschedule; otherwise the reschedule re-runs the page's pool, drops the
swapped host and the reschedule lead job moves the Lead back (A22).

- New columns on `app.booking_hosts`: `assigned_at timestamptz` (default `now()` for new rows; null
  on rows that existed before the migration, read as "assigned when the booking was created") and
  `assignment text check (assignment in ('swap', 'swap_forced'))` (null for every other assignment).
- When the booking being rescheduled has an active host with `assignment` not null, every reschedule
  path pins the booking's active hosts: `rescheduleSlots` (manage page slot list) and
  `rescheduleByInvitee` (the manage page; REST and MCP reschedules call it too, in
  `src/server/api/services/bookings.ts`; any other reschedule path found in work package B must use
  the same pinning) build the pool from those hosts with `loadPoolHost` (each with their own schedule, time off,
  Outlook and BTC holds), keep their roles, and skip `chooseHosts`. There is no forcing on
  reschedule: any conflict makes the time unavailable.
- The new booking's rows copy `assigned_at` from the old rows and get `assignment = 'swap'` (the new
  time was checked free).
- The reschedule lead job's shared writer then sets the Lead owner to the pinned primary, which is the
  swapped host, so the owner stays consistent.
- Bookings without a swapped host are rescheduled exactly as today.

## 3. Salesforce Lead owner sync

### 3.1 When a job is enqueued

In the swap transaction, `sf_lead_owner_sync { bookingId, trigger: "swap", requestId: swapId }`, key
`<bookingId>:sf_owner:<swapId>`, only when all hold:

- the primary host changed (collective: the primary by `loadPrimaryHost()` order);
- the page's effective Salesforce settings have owner mode `assigned_host`;
- the page's Salesforce settings have `sync_owner_on_host_change` on (3.7);
- the booking is not imported;
- `SF_LEAD_OWNER_SYNC` is on (otherwise no job, and the response says `not_applicable: disabled`).

Partner protection is not checked here; it depends on the lead job, which may not have run yet
(3.3 step 7). Turning the switch on later does not reconcile swaps made while it was off; an admin
can re-sync a booking (3.6), and the runbook lists a query of such swaps.

### 3.2 Mapping a BTC user to a Salesforce User

Today the mapping is by email, resolved in n8n, and the app stores no Salesforce User Id. Known gaps:
one rep whose email differs between the systems, 9 app users inactive in Salesforce, and two company
addresses that each belong to two active Salesforce users.

- **New owner and charged rep** (strict): `SELECT Id, Username FROM User WHERE (Username = '<e>' OR
  Email = '<e>') AND IsActive = true AND UserType = 'Standard'`. One row: resolved. More than one:
  prefer the row whose Username equals the email; still more than one: `owner_ambiguous`. None:
  `owner_not_found`.
- **Acceptable current owners and Task move** (broad): every user, active or not and of any type,
  whose Email or Username equals the email of anyone who has been a host of this booking or of the
  bookings it was rescheduled from, plus those people's override Ids. This absorbs the difference
  from Lead Create, which resolves with `Email = x AND IsActive = true LIMIT 1` and no ordering.
- New admin-only table `app.salesforce_user_links (user_id pk, sf_user_id, set_by, set_at)` holds an
  override for known mismatches. When present the app sends `sfUserId` and n8n verifies it is an
  active Standard user instead of resolving by email (new owner) or adds it to the set (broad).
- Admin > Users, More actions: "Salesforce user…" sets or clears the override (005 prefix, 15 or 18
  characters, stored as 18). Audit `user.salesforce_link`.
- Lead Create and the shared writer are not changed: they still resolve by plain Email and do not use
  overrides, so a rep with a mismatched email is not set as owner when a booking is made (O12). The
  rep no-show rule does not charge such a rep (A13, rule row 4).
- User `005Hp00000j5OGEIA2` (a parking owner that two Salesforce flows re-route from) is never set as
  owner: the swap itself proceeds (the parking owner is a Salesforce user, not something the BTC swap
  can see), and the owner sync ends `skipped: parking_owner`, shown on the booking. Go-live checklist
  item D9 is changed to say this (section 18.4).
- Before launch, Claude compares active BTC users with Salesforce users by read-only SOQL under both
  rules and lists unmatched and ambiguous ones; the owner sets overrides (go-live checklist).

### 3.3 Handler

`src/server/salesforce/owner-sync.ts`, registered through `salesforceHandlers`. Loads fresh state on
the service connection. A lead job is "open" when its status is `pending`, `failed` (waiting to
retry) or `running`; this definition is used everywhere in this design.

1. `SF_LEAD_OWNER_SYNC` off: `skipped: disabled`.
2. Booking cancelled or rescheduled: `skipped: booking_not_live`. Syncs after the meeting ended still
   run (the Lead keeps the right owner).
3. A newer `sf_lead_owner_sync` job for the same booking is open: `skipped: superseded` (it will sync
   to the same current primary).
4. Any `sf_lead_create` job for the booking is open, whether or not `sf_lead_id` is set:
   `DeferJobError` (5 minutes). The owner sync never runs before or alongside the lead job.
5. No `sf_lead_id`: `skipped: no_lead`.
6. Owner mode and `sync_owner_on_host_change` re-read; owner mode no longer `assigned_host`:
   `skipped: owner_mode`; the per-page setting turned off since the swap: `skipped: page_setting_off`.
7. Partner protection, re-evaluated now: `protectedLeadIdFor(sql, bookingId)` returns the Lead
   protected by the booking's own latest first-booking `sf_lead_create` result (status `updated`,
   `partnerCheck.kind = 'lead_recent'`, `recordId = leadId`) or, if none, `chainProtectedLeadId()` of
   the predecessor chain. Equal to `sf_lead_id`: `skipped: partner_protected`.
8. Target: the current active primary host. Acceptable owners: every person with a `booking_hosts`
   row (any role, active or not) on this booking or its predecessors, most recent first, at most 20.
9. POST `change_owner` to n8n (section 8.3) with `postLeadAction()`.
10. Record the result in the job result and, in the same transaction, a system audit entry
    `booking.salesforce_owner` with `{ jobId, trigger, status, reason, ownerApplied, taskMoved }` so it
    shows in the booking history. Salesforce Ids are kept in the job result (admin-only), not in the
    audit.

Statuses `owner_not_found`, `owner_ambiguous`, `owner_changed_elsewhere`, `converted_lead`,
`lead_not_found`, `lead_merged`, `parking_owner` and `hot_lead` are known outcomes: the job succeeds
with `skipped` and the reason. They are counted on Admin > Salesforce jobs and the Admin overview
("Salesforce owner changes not applied, last 7 days").

### 3.4 Salesforce interactions

- Assignment rules: the "ISO" Lead assignment rule is active. Every write sends
  `Sforce-Auto-Assign: FALSE`, or the rule would override the swap.
- Validation rule `Ownership_Change_Not_Allowed_v2` blocks owner changes; the integration user
  passes only through permission set `VR_Owner_Change_Lead`. Go-live checklist item: it must keep
  that permission set.
- Hot leads: the lead job moves the Lead to "Working - Contacted" on the match path and when
  `set_meeting_booked_fields` is on, but a `create`-mode page with that flag off (the column
  default) leaves a new Lead as "Hot Lead". `change_owner` therefore reads Status and returns
  `skipped: hot_lead` when it is "Hot Lead", so a swap never moves a hot lead between reps or touches
  hot-lead counts. Admin > Lead routing shows a warning when a page combines `create` mode, owner mode
  `assigned_host` and `set_meeting_booked_fields` off. `HotLeadAgentHandler` only records attribution
  and never blocks.
- Re-routing flows (BD and Affiliate ISO) only fire for the parking owner, which is refused. Other
  after-save flows (SendBlue conversation owner, partner portal webhook, Lead log autopost) follow the
  new owner, which is wanted.
- n8n reads the owner back after the PATCH and reports `ownerApplied`. If a flow re-routed the Lead,
  the booking page shows "Salesforce changed the owner after the update".
- Converted Leads cannot be updated: `skipped: converted_lead`.
- Duplicate rule: `LeadDuplicateTrigger` only re-checks on EIN, SSN, phone or email changes, so an
  owner-only PATCH is not checked.

### 3.5 Idempotency and ordering

The job is level-triggered: whichever job runs syncs the Lead to the current primary host, and the
guard accepts any earlier host of the booking.

- A to B to C, B job runs after the C swap: the B job sees a newer open job or, if C already ran,
  syncs to C again (`unchanged`). The C job's guard accepts A, B or C as the current owner. The Lead
  ends with C.
- A to B to C, B job in a 503 backoff (`failed`, run_at in the future) and the C job runs first: the
  C job syncs the Lead from A to C (A is acceptable). The B job later ends `superseded` or
  `unchanged`. The Lead ends with C.
- Swap back (A to B to A): the last job syncs to A; B is acceptable.
- Never before or alongside the lead job, whether or not `sf_lead_id` is already set (3.3 step 4).
- Job key per trigger; Redis key per `idempotencyKey` in n8n; the PATCH itself is idempotent. n8n
  stores only outcomes that cannot change (8.2), so a timeout followed by a retry of the same key
  never replays a stale mapping skip.

### 3.6 Re-sync Salesforce owner

Admin-only action on the booking's Salesforce card (and the fix for every skipped outcome once its
cause is fixed, for example after setting a Salesforce user override). Allowed when the booking is
live, owner mode is `assigned_host`, the page's `sync_owner_on_host_change` is on and the switch is
on. Enqueues `sf_lead_owner_sync { trigger: "resync", requestId, overrideOwnerGuard }` with a new key
`<bookingId>:sf_owner:resync:<uuid>` and writes `booking.salesforce_owner_resync` (`after.override`).
It runs through the same handler.

The dialog shows the last owner sync outcome. When that outcome is `skipped: owner_changed_elsewhere`,
the dialog offers a checkbox "Override the Salesforce owner change" with a required reason (3 to 500
characters, kept in the admin-only audit detail). With it, the job sends `overrideOwnerGuard: true`
(8.3): n8n skips only the "owned by someone else" guard. The parking owner, converted, merged, deleted
and Hot Lead rules still apply. Not available through REST or MCP.

### 3.7 Per-page setting "Change the Salesforce Lead owner when the host changes"

Owner decision (2026-12-08): linking the Lead owner to the meeting host is chosen per booking page.

- Column `app.event_type_sf_settings.sync_owner_on_host_change boolean not null default false`
  (migration `20261209120000_sf_lead_link.sql`). Covered by the existing admin-only policy and grant.
- Admin > Booking pages > page > Salesforce: a checkbox labelled "Change the Salesforce Lead owner
  when the host changes", with the help text "When an admin or team admin changes the host of a
  meeting on this page, BTC Scheduler makes the new host the owner of the Salesforce Lead." Shown
  only when owner mode is `assigned_host`; when owner mode is changed away from `assigned_host` the
  form saves it as false. Saving writes the existing settings audit entry with the field in the diff.
- Effective only while the global switch `SF_LEAD_OWNER_SYNC` is on (the kill switch).
- Pages whose settings have no row, or whose row has it off, never change the Lead owner on a swap.
- Admin > Lead routing lists the column, so admins can see which pages have it on.
- The swap dialog's Salesforce line says "The Salesforce Lead owner will change to <new host>" only
  when the swap would enqueue a job; otherwise it says nothing about Salesforce.

## 4. Salesforce Lead link and Lead Create live

### 4.1 API input

- `scheduleSchema` (`src/server/api/services/bookings.ts`) gains `salesforceLeadId` (optional,
  `^00Q[A-Za-z0-9]{12}([A-Za-z0-9]{3})?$`; an 18-character value must have a valid checksum). It is
  normalized to 18 characters with `toSalesforceId18()`, moved from `src/server/sync/diff.ts` to
  `src/lib/salesforce-id.ts`. MCP `schedule_meeting` gets it through the same schema.
- The public booking route never accepts it. `createBooking()` passes it to `insertBooking()`, which
  writes it to `sf_lead_id_requested`. It is never written to `sf_lead_id` at insert: `sf_lead_id`
  is only set from a Lead Create answer, so older code (rollback) and the owner sync see a booking
  whose Lead is not yet confirmed.
- The idempotent replay of `POST /bookings` compares `salesforceLeadId` too.
- The `booking.create` audit entry records `salesforceLeadSupplied: true`, not the Id.

### 4.2 Storage

- New columns on `app.bookings`: `sf_lead_id_requested text` (check: 18 characters, 00Q prefix) and
  `sf_lead_matched_by text check (sf_lead_matched_by in ('lead_id', 'email', 'created'))`, set from
  the lead job answer. Column grants `select` to `app_user`. `insertBooking` copies
  `sf_lead_id_requested` on reschedule, like `sf_lead_id`.
- New indexes `bookings_sf_lead_id_idx` and `bookings_sf_lead_id_requested_idx` (partial, not null).
  No unique constraint: reschedule chains and repeat meetings share a Lead.

### 4.3 Lead job and the n8n Lead Create change

**Switch.** `SF_LEAD_ID_MATCH` (`on`/`off`, deploy `off`). While off, `leadId` never leaves the app:
a booking with `sf_lead_id_requested` is sent to Lead Create exactly as an API booking without the
field is today, and the requested Id is used for lookup only. It is turned on only after the updated
Lead Create (step 2 below) has passed its webhook-test URL tests and E13, and it must be turned off
before Lead Create is ever restored from a backup.

App (`src/server/salesforce/jobs.ts`, `src/server/booking/side-effects.ts`):

- With the switch on and `sf_lead_id_requested` set, the first-booking job and the reschedule jobs
  of that chain send a top-level `leadId` and `contract: 2`. Other bookings are unchanged.
- When `leadId` was sent, the answer is accepted only if `status = 'updated'`, `matchedBy =
  'lead_id'` and the returned `leadId` equals the sent one (then `sf_lead_id` and
  `sf_lead_matched_by = 'lead_id'` are set), or if it is `skipped` with `lead_id_not_found`,
  `converted_lead` or `lead_contact_mismatch` (then `sf_lead_id` stays null and `sf_lead_status =
  'skipped'` with the reason). Anything else fails the job permanently with `lead_id_not_honoured`
  and never sets `sf_lead_id`. This catches an older workflow answering by email, but only after that
  workflow has written to Salesforce, which is why the switch exists.
- Skipped outcomes keep `sf_lead_id_requested`, so lookup still works. The booking's Salesforce card
  shows the reason in plain words ("The Lead Id does not match the invitee").
- Page without Salesforce settings or with `create_sf_lead` off: no job; the Id is stored only.

n8n (`n8n/sf-lead-create.json`), in two separately approved steps so a defect in the new branch
cannot hold up getting Lead Create live:

- **Step 1 (task #19, B3).** Replace `f53rD8OvnumcQXXU` in place from the reviewed 50-node file as
  it is. No `leadId` support.
- **Step 2 (task #19b).** The `leadId` change:
  1. Verify Signature accepts `contract: 2`. `leadId` is accepted only with `contract: 2`, and
     `contract: 2` requires `leadId`, `meeting.hostEmail` and the invitee's email.
  2. "Match Existing Lead?" is true when `leadId` is present.
  3. Find Existing Lead queries `WHERE Id = '<leadId>'` (the regex makes it safe) and also selects
     `Email, Phone, MobilePhone`.
  4. New "Check Lead Contact": the Lead's Email (trimmed, case-insensitive) must equal the invitee's
     email; when the Lead has no Email, the last 10 digits of Phone or MobilePhone must equal the
     invitee's phone. Otherwise `skipped: lead_contact_mismatch` with no write of any kind (no
     MobilePhone, note, Task, Status or owner).
  5. The partner duplicate check classifies the Lead found by Id (its recency and ISO under the
     partner rule) and still looks up Opportunities by email; protection applies to that Lead.
  6. Decide Action is unchanged otherwise: open Lead, update through the shared writer; converted,
     skip `converted_lead`; not found, skip `lead_id_not_found` (never create).
  7. Final Result adds `matchedBy: 'lead_id' | 'email' | 'created' | null` and echoes `contract`.
     Remember Result and Remember Update store `matchedBy` and `contract` in the Redis record, and
     Replay Stored Result returns them, so a replay after the app's 20 s timeout is accepted.
  8. Older workflows ignore unknown keys, so `contract: 2` cannot protect against them; the switch
     does. After any wrong answer to a `leadId` request, the runbook deletes that booking's
     `btc-scheduler:lead:<bookingId>` Redis key before a retry, so the stored answer is not replayed.

Offline tests in `tests/unit/n8n-sf-lead-workflow.test.ts` cover the new branch, the mismatch
branch, and the replay path with `matchedBy`.

### 4.4 Lookup

- `GET /api/v1/bookings?salesforceLeadId=<15 or 18 chars>`: normalized, `b.sf_lead_id = $1 or
  b.sf_lead_id_requested = $1`, any status unless `status` is given, no default date window. Invalid
  Id: 400.
- `BookingSummary` and `BookingDetail` gain `salesforce: { leadId, requestedLeadId, leadStatus,
  matchedBy }` and `flaggedReason`. The API and MCP are admin-only; Salesforce Ids never appear on
  public pages, manage pages, invitee emails or webhooks.
- MCP `list_bookings` gets the filter through the schema.

### 4.5 Getting Lead Create live (B1 to B4)

Every Salesforce feature here depends on Lead Create running. State on 2026-12-08: B1 and B2 done;
the live workflow is inactive, has never run and is the 36-node version (the reviewed file has 50);
B4 settings exist for 1 of 690 pages.

1. Owner approves task #19 (reviewed file) and, separately, task #19b (the `leadId` change).
2. Back up `f53rD8OvnumcQXXU`; replace it in place from the reviewed file, keeping the workflow id
   and webhook id (never import it as a new workflow; `docs/n8n-workflows.md` "Updating the live
   workflow"); check the Redis credential, broker and writer ids, and settings.
3. B3: signed tests on the webhook-test URL with a `Testing__c` Lead: `created`; replay gives
   `existing`; tampered signature gives 401. Clean up the test Lead, Task, note, log rows and Redis
   keys.
4. Import "BTC Scheduler - SF Lead Actions" and its contact-count sub-workflow (section 8), inactive;
   run their test-URL tests (section 16.3).
5. Activate Lead Create and Lead Actions in the release window.
6. B4: apply settings rows with Admin > Lead routing > Apply settings in bulk: hidden test pages on
   release night, pilot pages after the E-tests pass, then waves. B4 settings are the scope of owner
   sync and rep no-show checks (both need them).
7. Later, task #19b: apply the `leadId` change in place (new backup first); test on the webhook-test
   URL (`leadId` of the test Lead gives `updated` with `matchedBy: lead_id`; an unknown Id gives
   `lead_id_not_found`; a Lead with a different email gives `lead_contact_mismatch` and no write;
   timeout then replay is accepted); then E13; then `SF_LEAD_ID_MATCH` on.

Until step 5, lead jobs fail with 404; the Lead Create circuit breaker (section 7) pauses them
without using up attempts.

## 5. Time off API

Same rules, zone handling, limits and audit as Admin > Time off; no new business logic.

- Service `src/server/api/services/timeOff.ts`, using `createTimeOff`, `deleteTimeOff`,
  `listTimeOff` (gains `offset`) from `src/server/time-off/index.ts`, `requireCapability` and
  `asCaller` (audit `via` = `api` or `mcp`).
- `CreateTimeOffResult` gains a `code`: `not_found`, `invalid`, `limit`.
- Idempotency: new table `app.api_idempotency_keys (key text pk, kind text, request_hash text,
  resource_id uuid, created_at timestamptz)`, RLS enabled, `select` and `insert` granted to
  `app_user` with policies `app.is_admin()` (the API is admin-only). The key is scoped to the caller,
  exactly as `apiIdempotencyKey()`: `api_<sha256(callerUserId:key)>`, so two admins or automations
  using the same key do not collide. A replay with the same body returns the block when it still
  exists (200, `replayed: true`), or 409 `idempotency_key_used` when it was deleted (a replay never
  recreates a deleted block). The maintenance cron deletes rows older than 30 days; after that a key
  can be reused.

| Method and path | Capability | Body or query | Success | Errors |
|---|---|---|---|---|
| `GET /api/v1/time-off` | `time_off.read_all` | `userId?`, `limit` 1..200 (50), `offset` 0..10000 | 200 `{ data: [Block], page: { limit, offset, hasMore } }`, blocks that have not ended, soonest first | 400 |
| `POST /api/v1/time-off` | `time_off.manage_all` | `{ userId, allDay, startDate, endDate?, startTime?, endTime?, note?, idempotencyKey? }` (strict; dates `YYYY-MM-DD`, times `HH:MM`, read in the person's zone) | 201 `{ data: { block, overlappingBookings: [{ bookingId, start, end, inviteeName }], replayed: false } }`; replay returns 200 with `replayed: true` | 400 `invalid_request` with `details.fields`; 404 `not_found` (user missing or inactive); 409 `time_off_limit` (100 upcoming blocks); 409 `idempotency_conflict`; 409 `idempotency_key_used` |
| `DELETE /api/v1/time-off/{id}` | `time_off.manage_all` | none | 204 | 404 |

`Block = { id, userId, userName, start, end, allDay, timezone, note, createdBy, createdAt }`, times
ISO UTC. The response names the zone used. Existing bookings inside a block are listed, not moved (as
on the admin page).

MCP: `list_time_off` (READ), `add_time_off` (WRITE), `remove_time_off` (DESTRUCTIVE).

## 6. No-shows

### 6.1 Data model

Not a booking status (every status list in RLS, triggers, reminders, Outlook and the dashboard would
change) and not booking columns (would widen `app_user`'s UPDATE rights on `app.bookings`, keep no
history and no per-rep attribution).

`app.booking_no_shows`, one row per mark, history kept by `undone_at`:

| Column | Type | Notes |
|---|---|---|
| `id` | uuid pk | |
| `booking_id` | uuid not null, fk `app.bookings` on delete cascade | |
| `kind` | text, `merchant` or `rep` | |
| `user_id` | uuid fk users | Rep: the rep it counts against. Merchant: null |
| `marked_by` | uuid fk users | Null for system |
| `marked_by_role` | text, `host`, `admin`, `system` | Fixed at mark time; used by webhooks |
| `source` | text, `web`, `api`, `mcp`, `system` | |
| `mode` | text, `record` or `notify` | Rep rows only |
| `note` | text, at most 500 | Merchant only; never in webhooks, Slack or audit |
| `check_id` | uuid fk `app.rep_no_show_checks` | Rep rows |
| `sf_task_id` | text, 00T, 18 characters | Rep rows in `notify` mode |
| `disputed_at`, `disputed_by` | | Rep rows: set when a merchant no-show is marked while the rep row is active |
| `dispute_closed_at`, `dispute_closed_by` | | Rep rows: an admin kept the record, cleared it, or the host undid the merchant mark |
| `created_at`, `undone_at`, `undone_by`, `undone_by_role`, `undo_reason` (at most 500) | | Undo for merchant, clear for rep |

Checks: `(kind = 'rep') = (user_id is not null)`, `(kind = 'rep') = (mode is not null)`. Unique
indexes: `(booking_id, kind) where undone_at is null`, and `(booking_id) where kind = 'rep'` (at most
one rep row per booking ever; a re-check only follows a `merchant_no_show` outcome, so a second rep
row is never needed). Index `(user_id, created_at) where kind = 'rep' and undone_at is null`.

`app.rep_no_show_checks`, one row per evaluation:

| Column | Notes |
|---|---|
| `id` uuid pk, `booking_id` fk, `attempt` smallint | `unique (booking_id, attempt)`; attempt 2 or more is a re-check after a merchant no-show was undone |
| `due_at` | `end_at + 30 minutes` |
| `checked_at`, `rep_user_id`, `mode` | Set when decided |
| `outcome` | `pending`, `held`, `rep_no_show`, `merchant_no_show`, `not_evaluated`, `error` |
| `reason` | See the rule table and handler in 6.3 |
| `evidence` jsonb | Picklist values, change times and actors (`user` or `integration`), owner match, counts, `repTimeOff`, assignment kind, flag category, `lateAction` (6.7); never contact details or Salesforce Ids |

RLS and grants:

- Both tables: `enable row level security`.
- `booking_no_shows`: column `select` to `app_user` on every column except `sf_task_id`; policy
  `using (app.can_read_booking(booking_id) and (kind = 'merchant' or mode = 'notify' or
  app.is_manager()))`. `record` rows are therefore invisible to the charged rep, page owners and
  team admins in every query, including the bookings list, the API and the team Distribution card.
  No insert, update or delete grants.
- `rep_no_show_checks`: `select` to `app_user`; policy `using (app.is_manager())` (admins and
  managers). No write grants.
- Writes: SECURITY DEFINER functions for user actions (6.2, 6.5), the service connection for the
  checker. All functions `set search_path = app, pg_temp`, `revoke all from public`, `grant execute
  to app_user`.

### 6.2 Merchant no-show

Functions (new migration). Every function that changes `booking_no_shows` starts with `perform 1
from app.bookings where id = p_booking for update`, so it serializes with the checker's recording
transaction, which takes the same lock (6.3 step 12).

- `app.can_mark_merchant_no_show(p_booking uuid) returns boolean`: booking `confirmed` or `flagged`,
  `import_source is null`, `start_at <= now()`, and either `app.is_admin()` or the caller is an
  active host with `reassigned_at is null` and `now() <= end_at + interval '7 days'`.
- `app.mark_merchant_no_show(p_booking uuid, p_note text, p_source text) returns table (id uuid,
  created boolean)` (`p_source` must be `web`, `api` or `mcp`): locks; refuses while
  `app.impersonator_id` is set (SQLSTATE `BTC24`, belt and braces for A23); checks the above
  (`BTC20` not allowed, `BTC21` not started); returns `(id, false)` when an active merchant row
  exists; else inserts and returns `(id, true)`. When an active rep row exists without an open
  dispute, it sets `disputed_at` and `disputed_by` on it. The answer is the same in every case and
  never names the rep row.
- `app.undo_merchant_no_show(p_booking uuid, p_reason text) returns uuid`: locks; same permission;
  sets `undone_at`, `undone_by`, `undone_by_role`, `undo_reason`; `BTC23` when nothing is active.
  An open dispute that this mark raised is withdrawn (`dispute_closed_at` set).

Service `src/server/no-shows/service.ts`: `markMerchantNoShow` and `undoMerchantNoShow` run in the
caller's RLS transaction (`withSessionUser` after `assertNotImpersonating`, or `asCaller`): call the
function, then `writeBookingAudit` (`booking.merchant_no_show` only when `created` is true, so a
replay writes nothing; `booking.merchant_no_show_undo` always; never the note) in the same
transaction. A raised dispute is audited separately as `rep_no_show.dispute` (entity type
`rep_no_show`, admin-only), written by `mark_merchant_no_show` itself (SECURITY DEFINER, same
transaction, actor and impersonator from the session settings), so the merchant mark's own history
entry does not reveal a `record` row and the host needs no audit rights on that entity.
The `audit_log_insert` policy already allows the booking entries. Webhooks come from the table
trigger (section 10).

Marking before the rep check runs makes the check record `merchant_no_show`. Undoing after that makes
the sweep re-check the booking (6.3), so mark then undo cannot dodge the check. Marking after a rep
no-show was recorded raises a dispute for admins (6.5); it does not remove the record.

REST:

| Method and path | Body | Success | Errors |
|---|---|---|---|
| `POST /api/v1/bookings/{id}/merchant-no-show` | `{ note? }` (at most 500) | 200 `{ data: { noShows, created } }` | 404; 409 `not_started`, `not_live`, `imported` |
| `DELETE /api/v1/bookings/{id}/merchant-no-show` | `?reason=` (optional, at most 200) | 200 `{ data: { noShows } }` | 404; 409 `not_marked` |

MCP: `mark_merchant_no_show` (WRITE), `undo_merchant_no_show` (WRITE).

### 6.3 Rep no-show check

**Schedule.** One sweep covers every booking, including bookings created before the release,
reschedules and swaps. It runs at the start of each `/api/cron/salesforce-jobs` run (every minute,
section 7), in one transaction, at most 200 rows per run:

```sql
-- First checks
insert into app.rep_no_show_checks (booking_id, attempt, due_at, outcome)
select b.id, 1, b.end_at + interval '30 minutes', 'pending'
from app.bookings b
where (b.status in ('confirmed', 'flagged')
       or (b.status = 'cancelled' and b.cancelled_at >= b.start_at))
  and b.import_source is null
  and b.end_at + interval '30 minutes' <= now()
  and b.end_at >= greatest(now() - interval '24 hours', $since)
  and not exists (select 1 from app.rep_no_show_checks c where c.booking_id = b.id)
limit 200
on conflict (booking_id, attempt) do nothing
returning booking_id, attempt;
```

Bookings cancelled at or after their start are selected so that no cancellation path can remove a
booking from the check; they are recorded as `not_evaluated: cancelled_after_start` and reported
(6.6). Since only admins can cancel after the start (6.8), these are admin decisions with a reason.

Re-checks: bookings whose latest check outcome is `merchant_no_show`, that now have no active
merchant row, and whose merchant row was undone after that check (any age up to 30 days). They get
`attempt + 1` with the original `due_at`.

For each returned row: `enqueue('rep_no_show_check', { bookingId, attempt })`, key
`<bookingId>:rep_no_show_check:<attempt>`, 12 attempts on the lead retry schedule (the 12-hour step
repeats, about 74 hours). Nothing is enqueued while `REP_NO_SHOW_MODE` is `off`. `$since` is
`REP_NO_SHOW_SINCE`, so turning the switch on never checks historical bookings. Index
`bookings_end_check_idx on app.bookings (end_at) where import_source is null and status in
('confirmed', 'flagged', 'cancelled')`.

**Handler** `src/server/no-shows/jobs.ts`, service connection, fresh state:

1. Check row not `pending`: done (idempotent).
2. Mode `off`: `not_evaluated: mode_off`.
3. Booking `rescheduled`: `not_evaluated: booking_not_live` (the new booking has its own check).
   `cancelled` with `cancelled_at < start_at`: `booking_not_live`. Cancelled at or after the start:
   `not_evaluated: cancelled_after_start`, evidence `{ cancelledByKind, cancelledAt }`.
4. `flagged`: `not_evaluated: flagged`, evidence the flag category (`reassignment_needed`,
   `outlook_deleted`, `outlook_moved`, `other`). Only confirmed bookings can be charged.
5. Active merchant no-show: `merchant_no_show`.
6. Rep = active primary host with `reassigned_at is null`. None: `not_evaluated: no_host`.
7. The primary row has `assignment = 'swap_forced'`: `not_evaluated: forced_assignment`. The row's
   `assigned_at` is more than 1 minute after the booking's `created_at` and later than
   `start_at - 2 hours`: `not_evaluated: late_assignment` (any reassignment, manual or automatic).
8. The primary row has no `graph_event_id` (the Outlook event was never created):
   `not_evaluated: outlook_event_missing`.
9. Lead: evaluable only when `sf_lead_id` starts with 00Q and `sf_lead_status` is `created` or
   `updated`. A lead job for the booking is open (pending, failed or running) and `now() < due_at +
   24 hours`: `DeferJobError` (15 minutes). Otherwise `not_evaluated` with `no_lead` or
   `lead_pending`.
10. POST `lead_status` to n8n (section 8.4), 10 s timeout, `since` = `start_at` floored to the
    second, `rep` = the rep's email and override Id.
11. Decide with the pure function below.
12. Record, in one transaction that first locks the booking row (`select ... for update`) and then
    re-checks steps 3 to 5 (a cancellation, flag or merchant mark that arrived during the n8n call
    wins): update the check row; on `rep_no_show` insert the `booking_no_shows` row with the current
    mode, write the system audit entry (`notify`: `booking.rep_no_show` on the booking; `record`:
    `rep_no_show.recorded`, entity type `rep_no_show`, admin-only), enqueue the follow-up read (6.7)
    and, in `notify` mode, the side effects (6.4).

**Rule.** `decideRepNoShow({ start, due, rep, response })` in `src/server/no-shows/decide.ts`, pure
and unit tested. Window `W = [start, due]`, `due = end + 30 minutes`. Only changes inside `W` count,
so a check that runs late gives the same answer as one on time. First matching row wins:

| Order | Condition | Outcome |
|---|---|---|
| 1 | n8n `not_found` (deleted) or merged | `not_evaluated: lead_not_found` / `lead_merged` |
| 2 | `truncated` history | `not_evaluated: history_unavailable` |
| 3 | `rep.resolved` is false (no Salesforce user for the rep's email or override) | `not_evaluated: rep_not_in_salesforce` |
| 4 | `owner.atStart` is not one of `rep.userIds` | `not_evaluated: lead_owned_by_other` |
| 5 | `Meeting_booked_time__c` set and more than 2 minutes from `start` | `not_evaluated: lead_meeting_time_differs` |
| 6 | A `leadConverted` change in `W` | `held: converted` |
| 7 | `IsConverted` true (converted outside `W`) | `not_evaluated: converted_outside_window` |
| 8 | A `Status` change in `W` by a user (not integration) | `held: status_changed` |
| 9 | A `csbs__Status_Detail__c` change in `W` by a user | `held: status_detail_changed` |
| 10 | `Meeting_No_Show_Date_Time__c` in `W` | `held: no_show_stamped` |
| 11 | `Last_Status_Change_Date_Time__c` or `Last_Status_Detail_Change__c` in `W` but no history row of any actor in `W` | `not_evaluated: history_unavailable` (field history off or lagging; never penalize) |
| 12 | Current Status Detail is not "Meeting Booked" (the value BTC writes, constant `BTC_MEETING_STATUS_DETAIL`) | `not_evaluated: changed_before_start` (an early call, a cancellation by phone, a Lead already closed, or an integration change) |
| 13 | `otherRecords.openLeads + otherRecords.contacts > 0` | `not_evaluated: multiple_records` (the rep may have worked another record for this merchant) |
| 14 | Otherwise | `rep_no_show` |

Rows 9 and 10 implement A17. If the owner keeps the literal rule (Q1), rows 9 and 10 are removed; the
activity fields are one constant (`ACTIVITY_FIELDS`). Rows 3, 4, 7, 12 and 13 stay in both variants:
they only prevent false records. Integration actors are the n8n integration user, the Merchant Portal
Integration Admin user and AutomatedProcess users; n8n classifies them (section 8.4) so a late
lead-job retry that re-patches Status after the start never hides a no-show. Flows triggered by a
rep's own change run as the rep and count as activity.

Row 4 is the precondition that the charged rep owned the Lead. It covers, with one rule, owner sync
off or skipped or failed, automatic `booking_reassign` reassignments (which do not change the
owner, O1), Lead Create not resolving the host (`rep_resolved: false`), and the 9 app users inactive
in Salesforce. The two switches therefore do not depend on each other.

**Edge cases.**

| Case | Behaviour |
|---|---|
| No Lead Id on the booking | `not_evaluated: no_lead` |
| Lead Create not live | Lead job open: defer up to 24 hours after due, then `not_evaluated: lead_pending`. Most checks are `not_evaluated` until B3 and B4 are done |
| Lead job in a retry backoff (`failed`) | Treated as open: defers (no early `lead_pending`) |
| Cancelled before the start | Not selected, or `booking_not_live` if cancelled after selection |
| Cancelled at or after the start | Selected; `not_evaluated: cancelled_after_start`; only admins can do this (6.8); shown in the report |
| Outlook event deleted or moved after the start | No longer cancels or flags the booking (6.8); evaluated normally |
| Booking flagged at check time | `not_evaluated: flagged` |
| Booking rescheduled | Old booking skipped; the new booking is checked after its own end |
| Collective meeting | One check per booking; charged to the primary host (A13); any user's change counts as activity |
| Host swapped more than 2 hours before the meeting, not forced | Charged to the host active at check time if they owned the Lead at the start; the owner change itself does not count as activity |
| Forced swap, or any reassignment less than 2 hours before the start | `not_evaluated: forced_assignment` / `late_assignment`; the admin channel saw forced swaps |
| Owner sync off, skipped or failed | Lead still owned by the previous rep at the start: `not_evaluated: lead_owned_by_other` |
| Merchant no-show marked before the check | `merchant_no_show`; undo triggers a re-check with the original window |
| Merchant no-show marked during the n8n call | The recording transaction locks the booking and re-checks; `merchant_no_show` |
| Merchant no-show marked after a rep no-show was recorded | Stored; the rep row becomes disputed for admin review (6.5) |
| Salesforce or n8n unreachable | The job retries (about 74 hours); the window makes a late answer correct; dead jobs end `error`, never a no-show, and can be retried (one or in bulk) from Admin > Salesforce jobs |
| Lead Status history not tracked | Row 11 returns `history_unavailable`; go-live checks field tracking (section 16.3) |
| Lead converted before the start or after the window | `not_evaluated: converted_outside_window` |
| Rep changed Status Detail before the start | `not_evaluated: changed_before_start` |
| Page in `create` mode without `set_meeting_booked_fields` | The Lead never says "Meeting Booked": `changed_before_start`, never charged |
| Merchant has other open Leads or Contacts with the same email | `not_evaluated: multiple_records`; frequency measured in `record` mode (Q9) |
| Rep had time off over the meeting (added after a normal assignment) | Evaluated; `evidence.repTimeOff = true` (A15) |
| Timezone and DST | Due time is `timestamptz + interval '30 minutes'` (absolute time); `since` is UTC; LeadHistory times are UTC; Slack texts format in the rep's zone with Luxon; report date ranges are converted with Luxon. Tests cover the 2026-11-01 and 2027-03-14 transitions |
| Cron down for more than 24 hours | Bookings that ended earlier are not checked (documented; no backfill) |
| Mode switched from `record` to `notify` | Only new decisions notify; earlier `record` rows never send messages and stay invisible to reps |

**Avoiding false positives (summary).** The rep must have owned the Lead at the start; Status and
Status Detail both count; integration writes are ignored; the Lead must still say "Meeting Booked"
and carry this booking's meeting time; conversion at any time is never a no-show; other records with
the same email stop the check; only Leads confirmed by Lead Create are evaluated; missing or
inconsistent history, flags, forced or late assignments and missing Outlook events are never a
no-show; merchant no-shows in BTC and in Salesforce count as action; `record` mode before `notify`;
disputes and admin clearing.

**Avoiding dodges (summary).** Only admins can cancel after the start (6.8); Outlook changes after the
start no longer cancel or flag; cancellations after the start are still selected and reported;
merchant marks during or after the check are serialized and raise disputes rather than erasing
records; mark then undo triggers a re-check.

Research basis (388 meetings, 30-minute meetings, check at start + 60 minutes): the Status-only rule
flags 63%, half of them merchant no-shows the rep recorded correctly; Status or Status Detail flags
31%, and about half of those reps acted later. The new preconditions (rows 3, 4, 7, 12, 13) lower
the rate further; `record` mode measures by how much before anyone is notified.

### 6.4 Side effects of a rep no-show

Only in `notify` mode:

| Job | Key | Content |
|---|---|---|
| `slack_dm_send` template `rep_no_show` to the rep | `<bookingId>:rep_no_show_dm:<noShowId>` | Sent whenever the bot token is set, regardless of `SLACK_HOST_DMS` (section 9) |
| `slack_admin_alert` | `<noShowId>:admin_post` | Rep name, page, time, booking link; no invitee details |
| `sf_rep_no_show_task` `{ bookingId, noShowId, action: "create" }` | `<bookingId>:sf_task:rep_no_show:<noShowId>` | Only when `REP_NO_SHOW_SF_TASK` is on; n8n `create_task`; stores `sf_task_id` |
| `webhook_dispatch` `booking.rep_no_show` | table trigger, `<bookingId>:webhook:booking.rep_no_show:<noShowId>` | Only when an unscoped endpoint subscribes (section 10) |

`sf_rep_no_show_task` create handler: loads the row first; `undone_at` set: `skipped: cleared` (no
call). Lead converted by the time the Task is written: n8n answers `skipped: converted_lead` (no
Task on a Contact or Opportunity).

### 6.5 Clearing, keeping and disputes

- `app.clear_rep_no_show(p_booking uuid, p_reason text)` (admins only, reason 3 to 500 characters):
  locks the booking row; sets the undo fields and closes an open dispute; when the row was in
  `notify` mode, enqueues `sf_rep_no_show_task { action: "clear" }` (key
  `<bookingId>:sf_task:rep_no_show_clear:<noShowId>`). The TS caller writes the audit entry in the
  same transaction (`booking.rep_no_show_clear` for `notify` rows, `rep_no_show.clear` with entity
  type `rep_no_show` for `record` rows). Webhook `booking.rep_no_show_cleared` from the trigger for
  `notify` rows.
- `app.keep_rep_no_show(p_booking uuid, p_note text)` (admins only): locks; closes an open dispute
  and keeps the record. Audit `booking.rep_no_show_keep` or `rep_no_show.keep` by mode. Web only.
- Disputes: a merchant mark on a booking with an active rep row sets `disputed_at`. Disputed records
  still count until an admin clears or keeps them; the report shows open disputes as their own
  column and the booking page shows "Disputed: the host marked the merchant as a no-show on <date>"
  to admins and managers (and, for `notify` rows, to the rep). Whether open disputes on `record`
  rows should clear automatically is Q7.
- Task create and clear cannot race: the clear handler raises `DeferJobError` (5 minutes) while a
  create job for the same `noShowId` is open (pending, failed or running), then reads `sf_task_id`
  fresh; no Task id: `skipped: no_task`. The create handler skips cleared rows (6.4), and
  `retry_sf_job` refuses create jobs for cleared rows (section 7).

REST `POST /api/v1/bookings/{id}/rep-no-show/clear` `{ reason }`: 200 `{ data: { noShows } }`; 404;
409 `not_recorded`. MCP `clear_rep_no_show` (DESTRUCTIVE).

### 6.6 Surfaces

**Booking page.**

- After the start, for active hosts (until end + 7 days) and admins: "Mark merchant no-show"
  (confirmation, optional note). Disabled while signed in as someone. When marked: notice "Merchant
  no-show, marked by <name> on <date time>" with "Undo".
- Rep no-show notice: "Rep no-show recorded for <name>. Thirty minutes after the scheduled end, the
  Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since
  the start." Admins and managers see every row (with "Shadow record" in `record` mode); others see
  only `notify` rows, because RLS returns nothing else. Admins: "Clear" with a required reason, and
  "Keep" for disputed rows; the cleared record stays visible with the reason.
- Admin-only line in the Salesforce card: last check outcome and reason, evidence summary, Task
  status, owner sync status, "Re-sync Salesforce owner".
- History: labels for the new audit actions (`src/lib/audit-diff.ts`). `rep_no_show.*` entries are
  admin-only and appear in the admin audit log, not in booking History.

**Bookings list** (`src/app/(app)/bookings/page.tsx`): `noShow` select (Any, Merchant no-show, Rep
no-show, Rep no-show disputed (admins and managers), No no-show) added to `filterSchema`, the where
clause (`exists` on active rows) and `qs()`. The list query runs under RLS, so `record` rows match
only for managers and admins. A "No-show" badge next to the status. Fix the existing Host column to
aggregate only `reassigned_at is null` rows (swaps otherwise show both hosts).

**Admin reporting.** New page `/admin/no-shows`, `requireCapability("bookings.read_all")` (admins
and managers), nav item under People. Date range in the viewer's zone (default last 30 days), team
filter. Per rep (the primary host at check time): meetings ended, evaluated, rep no-shows (shadow
shown separately in `record` mode), open disputes, cleared, merchant no-shows, not evaluated grouped
by reason, cancelled after the start, forced or late assignments, rep no-show rate (rep no-shows /
(held + rep no-shows)), and late actions from the follow-up read (6.7). Rows link to the filtered
bookings list.

**Team page Distribution card** (shown to team admins): gains Merchant no-shows and Rep no-shows
columns. Its queries run under the viewer's RLS (`withSessionUser`), so team admins count only
`notify` rep rows; the full report stays admin and manager only. Its primary-host join gains
`reassigned_at is null` (fixes the existing double count after reassignments).

**API.** `BookingSummary` gains:

```json
"noShows": {
  "merchant": { "id": "uuid", "markedAt": "iso", "markedBy": { "id": "uuid", "name": "..." }, "source": "web", "note": "..." },
  "rep": { "id": "uuid", "recordedAt": "iso", "user": { "id": "uuid", "name": "..." }, "mode": "notify",
           "disputedAt": null, "cleared": null }
},
"repNoShowCheck": { "outcome": "held", "reason": "status_detail_changed", "checkedAt": "iso" }
```

Either side is null when absent. `GET /api/v1/bookings` gains `noShow=merchant|rep|rep_disputed|any|none`.

### 6.7 Follow-up read

For every `rep_no_show` outcome (both modes), a `rep_no_show_followup { bookingId, checkId }` job runs
at `due_at + 24 hours`. It calls `lead_status` with the same `since` and stores in the check row's
evidence `lateAction: { at, field, actor } | null`, the first user change after `due`. It changes
nothing else. In `record` mode this tells the owner, from data, how many reps act later than the
window and whether a longer window or an automatic clear on late action is wanted before `notify`
(Q7).

### 6.8 Cancellations and Outlook changes after the start

Today any host, page owner or team admin can cancel through `cancelBookingAsHost` (no time check)
after the start, and on teams with the `auto_cancel` Outlook conflict policy a host who deletes or
moves the Outlook event after the start cancels the booking (and emails the merchant a
cancellation). Either would remove the booking from the rep no-show check.

- `cancelBookingAsHost` step 1 reads `start_at`: started and the caller is not an admin: new result
  `started` ("This meeting has started. Ask an admin to cancel it."); started and no reason of at
  least 3 characters: `reason_required`. The booking page shows Cancel after the start only to
  admins, with a required reason. REST and MCP cancel (admin keys) answer 409 `reason_required`.
- New trigger `app.guard_cancel_after_start()`, BEFORE UPDATE on `app.bookings` when `new.status =
  'cancelled'` and `old.status <> 'cancelled'`: when `current_user = 'app_user'` and `old.start_at <=
  now()`, it raises 42501 unless `app.is_admin()`, and 23514 when `cancel_reason` is shorter than 3
  characters. Security invoker, same pattern as `app.guard_team_admin_columns()`. Old code
  (1958095, 9dbd167) running on the new schema gets an error for a host cancel after the start, which
  fails closed (accepted, section 18.3).
- Outlook delta (`src/server/graph/delta.ts`): the conflict candidate query adds `and b.start_at >
  now()`, so deleting or moving a started meeting's event neither cancels nor flags the booking.
  Changes before the start behave as today.
- Invitee cancel and reschedule already require `start_at > now()` (`isLive`), and swaps are refused
  after the start.
- The audit entry `booking.cancel` gains `afterStart: true` when it applies.

## 7. Jobs

Every new kind goes in `src/server/jobs/kinds.ts`, a handler registered in
`src/server/jobs/registry.ts`, and the KINDS list of `tests/unit/job-registry.test.ts`. Payloads carry
ids only. Handlers accept injected `fetch`, `now` and `sql`.

| Kind or template | Payload | Module | Retries |
|---|---|---|---|
| `sf_lead_owner_sync` | `{ bookingId, trigger: "swap" \| "resync", requestId }` | `src/server/salesforce/owner-sync.ts` | Lead schedule |
| `rep_no_show_check` | `{ bookingId, attempt }` | `src/server/no-shows/jobs.ts` | Lead schedule, 12 attempts (about 74 hours) |
| `rep_no_show_followup` | `{ bookingId, checkId }` | `src/server/no-shows/jobs.ts` | Lead schedule |
| `sf_rep_no_show_task` | `{ bookingId, noShowId, action: "create" \| "clear" }` | `src/server/salesforce/no-show-task.ts` | Lead schedule |
| `email_send` templates | `booking_host_changed`, `host_booking_assigned`, `host_booking_removed` | `src/server/email/jobs.ts` | Existing |
| `slack_dm_send` templates | `{ template: "booking_removed", bookingId, userId }`, `{ template: "rep_no_show", bookingId, userId, noShowId }` | `src/server/slack/dm-jobs.ts` | Existing |
| `slack_admin_alert` | existing `{ text }` | existing | Existing |

**Salesforce lane.** `SALESFORCE_JOB_KINDS = ['sf_lead_create', 'sf_lead_owner_sync',
'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task']` are excluded from
`mainWorkerKinds` the same way `DELTA_JOB_KINDS` already are, and run by a new route
`/api/cron/salesforce-jobs` (every minute, `maxDuration = 60`, `assertCron`), which first runs the
no-show sweep (6.3) and then those kinds until its deadline. The main worker therefore never waits on
n8n's 10 to 20 s timeouts, and retried n8n jobs no longer queue ahead of confirmations. This is the
ninth cron (the runbook says eight). On a rollback, `sf_lead_create` returns to the older main
worker, which still knows it.

**Circuit breaker.** New table `app.circuit_breakers (name text pk, consecutive_failures int,
open_until timestamptz, updated_at timestamptz)`, RLS enabled, no `app_user` grants. Two breakers:
`n8n_lead_create` (`sf_lead_create`) and `n8n_lead_actions` (the other kinds), so an inactive Lead
Actions workflow cannot pause Lead Create. Five consecutive transient failures (timeout, network
error, 401, 404, 429, 5xx) open the breaker for 5 minutes; while open, the lane does not claim that
breaker's kinds (jobs stay pending and use no attempts); after the pause one job is tried, and a
success resets the count. The Admin overview shows "Salesforce jobs paused until <time>".

**Shared client.** `src/server/salesforce/n8n-client.ts` `postLeadAction(body, deps)`: same signing,
timeout, Zod parsing and error classification as `sf_lead_create` (`jobs.ts` lines 452 to 513);
`sf_lead_create` keeps its own code for this release. New env var `N8N_LEAD_ACTION_WEBHOOK_PATH`
(default `/webhook/btc-scheduler/lead-action`) in `src/server/env.ts` and the bootstrap list in
`src/server/settings/keys.ts`, and in the `checkN8nLeadConfig()` readiness check.

**Admin visibility and retry.** A security-invoker view `app.sf_jobs` over the five kinds (grant
select to `app_user`; policies of `app.jobs` apply), shown on Admin > Salesforce jobs with labels and
result lines, and in the Admin overview counts.

- `app.retry_sf_job(p_job uuid)`, admin-only, dead or failed jobs only (as `retry_sf_lead_job`;
  skipped outcomes are succeeded jobs and are redone with the re-sync action, 3.6). Refuses with
  SQLSTATE 55000: `sf_lead_owner_sync` for bookings that are not live; `sf_rep_no_show_task` create
  for cleared rows; `rep_no_show_check` whose check row is no longer `pending` or `error` (an `error`
  row is set back to `pending`). `retry_sf_lead_job` stays for `sf_lead_create`.
- `app.retry_sf_jobs(p_kind text, p_from timestamptz, p_to timestamptz)`, admin-only: retries up to
  500 dead jobs of one kind created in the range by applying the single-job function (and its
  refusals) to each; returns retried and refused counts. Used after an n8n outage or after the
  workflows are activated.
- The TS callers write `sf_job.retry` and `sf_job.retry_bulk` in the same transaction (section 11).
- Dead jobs of the new kinds are reported by the alerts cron like other dead jobs.

## 8. n8n: "BTC Scheduler - SF Lead Actions"

### 8.1 Workflow

- New workflow, file `n8n/sf-lead-actions.json`, imported into project `tPYBDOQFrX8Bp1vZ` (the Token
  Broker and shared writer allow callers from the same owner only), folder
  "book.bigthinkcapital.com", inactive until the release window.
- Webhook `POST /webhook/btc-scheduler/lead-action`, raw body on, response node.
- Nodes: Webhook, Verify Signature (copy of Lead Create's, plus per-action validation), Signature
  Valid?, Get SF Token (Token Broker `7wen5ULQg7DBlCvC`), Switch on `action`, branches, Final Result,
  Respond.
- Settings: error workflow `Q3Ld5IrQCtGimErY`, `callerPolicy: workflowsFromSameOwner`,
  `saveDataSuccessExecution: none`, and `saveDataErrorExecution: all` during the pilot, so failures of
  a brand-new workflow can be debugged. Its requests, node outputs and responses hold Ids, picklist
  values, times and employee emails only; the one step that reads a merchant's email runs in the
  sub-workflow below. Review the setting once `notify` is stable. Lead Create keeps `none` (it
  carries invitee data).
- Sub-workflow "BTC Scheduler - SF Lead Contact Count" (`n8n/sf-lead-contact-count.json`), called by
  `lead_status` through an Execute Workflow node: input `{ leadId, token }`; it reads the Lead's
  Email, runs `SELECT COUNT() FROM Lead WHERE Email = '<e>' AND IsConverted = false AND Id !=
  '<lead>'` and `SELECT COUNT() FROM Contact WHERE Email = '<e>'`, and returns `{ openLeads, contacts
  }` only (both 0 when the Lead has no Email). Settings `saveDataSuccessExecution: none`,
  `saveDataErrorExecution: none`, `callerPolicy: workflowsFromSameOwner`; no webhook.
- Every Salesforce call uses the broker's bearer token (acting as the "n8n integration" user, which
  already changes owners, creates Tasks and reads LeadHistory at volume). No Salesforce credential on
  any node. Every write sends `Sforce-Auto-Assign: FALSE`. No Phone or Email writes.
- The shared writer `yVjvBOx5E3Zc36rX` and the Token Broker are not changed.
- No n8n restart: it reuses `$env.BTC_SCHEDULER_N8N_SIGNING_SECRET`.

### 8.2 Common contract

Request headers: `Content-Type: application/json`, `X-BTC-Timestamp: <unix seconds>`,
`X-BTC-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, `Idempotency-Key:
<idempotencyKey>`. The app signs with `signRequest()` and `integrationSettings().N8N_SIGNING_SECRET`.
n8n verifies over the raw body, 300 s window, constant-time compare; 503 when its secret is unset, 401
on a missing raw body or a stale or wrong signature.

Envelope, validated before any SOQL is built:

```json
{ "source": "btc-scheduler", "contract": 1, "action": "change_owner",
  "idempotencyKey": "8 to 200 characters, equal to the Idempotency-Key header",
  "bookingId": "uuid", "leadId": "00Q, 15 or 18 characters" }
```

Emails are escaped with the existing `esc()`; datetimes must match
`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$` (SOQL datetime literals are unquoted); unknown actions or
fields are rejected (400).

Response, always JSON:

```json
{ "status": "...", "action": "...", "leadId": "00Q...", "reason": null, "error": null,
  "retryable": false, "problems": [], "replayed": false }
```

HTTP 200 for every non-error status; 422 for `error` with `retryable: false`; 503 for `error` with
`retryable: true` (Salesforce or token broker unavailable, `in_flight`); 400 for an invalid body; 401
for a bad signature. Responses carry Ids and picklist values only, never names, emails or merchant
data.

App classification (unchanged from `sf_lead_create`): 401 and 404 retried (secret rotation, inactive
workflow), 400, 413 and 422 permanent, 429 honours `Retry-After`, 5xx and timeouts retried; transient
failures also feed the circuit breaker (section 7). App timeouts: 10 s for `lead_status`, 15 s for
writes.

Idempotency for writes (`change_owner`, `create_task`, `clear_task`): Redis key
`btc-scheduler:lead-action:<idempotencyKey>` (30 days) holds the final outcome; a replay returns it
with `replayed: true`. Only outcomes that cannot change are stored: `updated`, `unchanged`,
`converted_lead`, `lead_not_found`, `lead_merged` (change_owner); `created`, `existing`,
`skipped: converted_lead` (create_task); `cleared`, `skipped: task_not_found` (clear_task). Mapping and
state skips (`owner_not_found`, `owner_ambiguous`, `parking_owner`, `owner_changed_elsewhere`,
`hot_lead`) and retryable errors are not stored. An in-flight key
`btc-scheduler:lead-action:inflight:<idempotencyKey>` (`SET NX EX 120`) makes a concurrent retry
answer 503 `in_flight`. Insert and PATCH nodes do not retry inside n8n; the app retries the whole
request.

### 8.3 `change_owner`

Request:

```json
{ "source": "btc-scheduler", "contract": 1, "action": "change_owner",
  "idempotencyKey": "<bookingId>:sf_owner:<requestId>", "bookingId": "uuid", "leadId": "00Q...",
  "newOwner": { "email": "new.rep@bigthinkcapital.com", "sfUserId": null },
  "acceptableOwners": [ { "email": "old.rep@bigthinkcapital.com", "sfUserId": null } ],
  "moveMeetingTask": true, "overrideOwnerGuard": false,
  "meeting": { "startUtc": "2026-12-10T15:00:00Z", "endUtc": "2026-12-10T15:30:00Z" } }
```

`acceptableOwners` holds 1 to 20 entries: every person who has been a host of the booking or its
predecessors (3.3 step 8), the new owner included. `overrideOwnerGuard` is true only for an admin
re-sync with the override (3.6); it skips the `owner_changed_elsewhere` guard and nothing else, and
with it the Task move also accepts the Lead's current owner.

Steps: resolve the new owner (strict, 3.2); refuse the parking owner (`skipped: parking_owner`);
resolve the acceptable set (broad, 3.2: `SELECT Id FROM User WHERE Email IN (...) OR Username IN
(...)` plus the override Ids); read the Lead with `queryAll` (`Id, IsDeleted, MasterRecordId,
IsConverted, OwnerId, Status`); deleted: `lead_merged` (with `MasterRecordId` present) or
`lead_not_found`; converted: `converted_lead`; Status "Hot Lead": `skipped: hot_lead`; guard: the
current owner is none of the acceptable Ids, a queue (00G) or the integration user:
`skipped: owner_changed_elsewhere`; owner already the new owner: no PATCH (`unchanged`); otherwise
PATCH `/sobjects/Lead/<id>` `{ "OwnerId": "<new>" }`; when `moveMeetingTask`, PATCH the open Tasks
`WHERE WhoId = '<lead>' AND Subject = 'Meeting Booked' AND IsClosed = false AND
rcsfl__call_start_time__c = <startUtc> AND OwnerId IN (<acceptable Ids>) AND OwnerId != '<new>'` (also
when the Lead was `unchanged`, so an earlier half-done sync is completed); read `OwnerId` back.

Response:

```json
{ "status": "updated", "action": "change_owner", "leadId": "00Q...", "reason": null,
  "previousOwnerId": "005...", "ownerId": "005...", "ownerApplied": true, "taskMoved": 1,
  "retryable": false, "problems": [] }
```

`status`: `updated`, `unchanged`, `skipped` (reasons in 3.3) or `error`.

### 8.4 `lead_status` (read-only)

Request:

```json
{ "source": "btc-scheduler", "contract": 1, "action": "lead_status",
  "idempotencyKey": "<bookingId>:rep_no_show_check:<attempt>", "bookingId": "uuid", "leadId": "00Q...",
  "since": "2026-12-10T15:00:00Z",
  "rep": { "email": "rep@bigthinkcapital.com", "sfUserId": null } }
```

Queries:

- `SELECT Id, IsDeleted, MasterRecordId, IsConverted, OwnerId, Status, csbs__Status_Detail__c,
  Meeting_booked_time__c, Meeting_No_Show_Date_Time__c, Last_Status_Change_Date_Time__c,
  Last_Status_Detail_Change__c FROM Lead WHERE Id = '<leadId>'` (`queryAll`).
- `SELECT Field, DataType, OldValue, NewValue, CreatedDate, CreatedById, TYPEOF CreatedBy WHEN User
  THEN UserType END FROM LeadHistory WHERE LeadId = '<leadId>' AND Field IN ('Status',
  'csbs__Status_Detail__c', 'leadConverted', 'Owner') AND CreatedDate >= <since> ORDER BY CreatedDate
  ASC LIMIT 200`. `CreatedBy.UserType` cannot be selected directly (the relationship is polymorphic on
  LeadHistory; Salesforce answers 400). Owner changes come as two rows (DataType `EntityId` with Ids,
  `Text` with names); only `EntityId` rows are kept, the `Text` rows are dropped in the workflow.
  Verified on 2026-12-08 by read-only SOQL (TYPEOF returns `UserType`; Owner rows come in both
  DataTypes).
- Rep: `SELECT Id FROM User WHERE Email = '<e>' OR Username = '<e>'` (any state), plus the override
  Id when sent.
- Contact count sub-workflow (8.1).

`actor` is `integration` when `CreatedById` is in the workflow's `INTEGRATION_USER_IDS` constant (the
n8n integration user `005Vy00000TpHNtIAN` and the Merchant Portal Integration Admin user
`005Vy00000a8wLRIAY`) or `CreatedBy.UserType = 'AutomatedProcess'`; else `user`.

`owner.atStart` is the `OldValue` of the earliest `EntityId` Owner row in the result (the owner just
before the first change at or after `since`), or the current `OwnerId` when there is none.

Response:

```json
{ "status": "ok", "action": "lead_status", "leadId": "00Q...",
  "lead": { "isDeleted": false, "merged": false, "isConverted": false,
            "status": "Working - Contacted", "statusDetail": "Meeting Booked",
            "meetingBookedTime": "2026-12-10T15:00:00Z", "noShowStampedAt": null,
            "lastStatusChangeAt": "2026-12-09T18:02:11Z", "lastStatusDetailChangeAt": "2026-12-09T18:02:11Z" },
  "rep": { "resolved": true, "userIds": ["005..."] },
  "owner": { "atStart": "005...", "now": "005..." },
  "otherRecords": { "openLeads": 0, "contacts": 0 },
  "changes": [ { "field": "csbs__Status_Detail__c", "at": "2026-12-10T15:41:07Z", "actor": "user",
                 "oldValue": "Meeting Booked", "newValue": "Call Back" } ],
  "truncated": false, "retryable": false, "problems": [] }
```

Owner changes appear in `changes` with Ids as values. `status: not_found` when the Lead does not
exist. No Redis (read-only). Unknown picklist values are passed through; the app does not assume a
closed set. An offline test asserts the exact SOQL strings, and the queries are run once by read-only
SOQL before the workflow file is frozen (section 16.3).

### 8.5 `create_task` and `clear_task`

`create_task` request:

```json
{ "source": "btc-scheduler", "contract": 1, "action": "create_task",
  "idempotencyKey": "<bookingId>:sf_task:rep_no_show:<noShowId>", "bookingId": "uuid", "leadId": "00Q...",
  "kind": "rep_no_show", "owner": { "email": "rep@bigthinkcapital.com", "sfUserId": null },
  "meeting": { "startUtc": "2026-12-10T15:00:00Z", "endUtc": "2026-12-10T15:30:00Z", "timezone": "America/New_York" } }
```

n8n builds the Task; the caller sends no free text:

- `Subject`: "BTC Scheduler: Rep No-Show [<bookingId>]" (fixed from `kind`; never "Meeting Booked";
  the booking id is the only reference and carries no personal data).
- `WhoId` = the Lead. When the Lead is converted by now: `skipped: converted_lead`, no Task (no Task
  is ever attached to a Contact or Opportunity).
- `OwnerId` = the resolved rep; not resolved: omitted (the integration user) with problem
  `owner_not_found`.
- `Status` Completed, `Priority` Normal, `Type` Other, `TaskSubtype` Task, `ActivityDate` = meeting
  date in the given zone; no `rcsfl__*` fields.
- `Description`: "Scheduled <start> to <end> <zone>. Recorded by BTC Scheduler 30 minutes after the
  scheduled end: the Lead still said Meeting Booked and its Status and Status Detail had not changed
  since the start."

This avoids every Task-triggered Salesforce flow (the missed-meeting check needs Subject "Meeting
Booked"; Lead Auto Notes needs TaskSubtype Call). Duplicate guard that survives Redis loss, on
filterable fields only (`Description` is a long text area and cannot be filtered): before the insert,
`SELECT Id, Subject FROM Task WHERE WhoId = '<lead>' AND Subject IN ('BTC Scheduler: Rep No-Show
[<bookingId>]', 'BTC Scheduler: Rep No-Show (cleared) [<bookingId>]') LIMIT 1`; found: `existing`
(with `cleared: true` for the cleared Subject, so a re-sent create never adds a second Task).
Verified on 2026-12-08 that this query shape runs (read-only SOQL). One rep row per booking ever
(6.1) makes the Subject unique per record. Response `{ status: "created" | "existing" | "skipped" |
"error", taskId, cleared, ... }`.

`clear_task` request adds `taskId` (00T). It PATCHes `Subject` to "BTC Scheduler: Rep No-Show
(cleared) [<bookingId>]" and appends "Cleared by an admin on <date>." to the Description. Missing
Task: `skipped: task_not_found`.

### 8.6 When Salesforce or n8n is down

| Situation | Effect |
|---|---|
| n8n unreachable, timeout, 5xx | Jobs retry on their schedule; after five transient failures in a row the lane pauses that workflow's jobs for 5 minutes (no attempts used); dead jobs are alerted and retryable one by one or in bulk |
| Workflow inactive (404) | Same; this is also the state before activation |
| Salesforce or token broker down | n8n answers 503 retryable; same as above |
| Revoked Salesforce session | The broker's cached token fails for up to 50 minutes; runbook: delete Redis `sf:access_token` after changing the integration user |
| Signing secret mismatch | 401, retried; Admin > Salesforce readiness shows the configuration notice |
| Effect on bookings | Bookings, swaps and marks never wait for n8n. n8n jobs run on their own lane, so a slow n8n does not delay confirmation emails, Teams links, Outlook or Slack |
| Rep no-show check late | Same decision as on time (window rule); notifications late |

Kill switches, in order of preference:

- `REP_NO_SHOW_MODE=off` (nothing new is checked) or `record` (no messages); `REP_NO_SHOW_SF_TASK=off`
  (no Tasks).
- `SF_LEAD_OWNER_SYNC=off`: stops owner syncs caused by swaps. It is partial: Lead Create's shared
  writer still sets the owner to the booking's current primary host on any later lead job (a
  reschedule, or a first lead job still retrying), as it does today. The runbook says so.
- `SF_LEAD_ID_MATCH=off`: stops sending `leadId`.
- Deactivating the Lead Actions workflow: last resort; jobs pause behind the breaker and resume when
  it is active again, or are retried in bulk if they died.

## 9. Email and Slack messages

All person-supplied values go through the existing escaping (`slackText()` for Slack). Times use the
recipient's zone with its abbreviation. Swaps and marks cannot be made while signed in as someone, so
every "by <actor>" names the real person.

| Message | Channel | Recipient | Content |
|---|---|---|---|
| `booking_host_changed` | Email, en and es (`messages/*.json`, `email.hostChanged.*`) | Invitee | "Your meeting has a new host": new host name, unchanged time, Teams join link, manage link; "You will receive a new calendar invitation from <name>; the earlier invitation is cancelled." Reply-To the new host. Waits up to 5 minutes for the Teams link |
| `host_booking_assigned` | Email (English) | New host | As the "New meeting booked" notice, headed "A meeting was assigned to you by <actor>" |
| `host_booking_removed` | Email (English) | Old host | "You were removed from a meeting": page, time, new host, actor; no merchant email, phone or answers |
| `booking_notice` `reassigned` | Slack DM (existing, `SLACK_HOST_DMS`) | New host | Existing text plus "previously <name>" |
| `booking_removed` | Slack DM (`SLACK_HOST_DMS`) | Old host | "You were removed from <page> on <time>. New host: <name>." |
| `slack_channel_post` `reassigned` | Slack, `SLACK_BOOKINGS_CHANNEL` | Channel | Existing text plus "previously <name>" |
| Forced or self-assigned swap | `slack_admin_alert`, `SLACK_ADMIN_NOTIFY_CHANNEL` | Admin channel | "Host change with Assign anyway: <page>, <time ET>, <from> to <to> by <actor>. Overridden: <conflict kinds>." or "Team admin <name> assigned a meeting to themselves: <page>, <time ET>, previously <from>." Booking link. No invitee details, no reason text |
| `rep_no_show` | Slack DM (`notify` mode only) | Rep | "Rep no-show recorded for your meeting on <time> (<page>, <invitee name>). Thirty minutes after the scheduled end the Salesforce Lead still said Meeting Booked and its Status and Status Detail had not changed since the start. If the meeting took place, update the Lead and tell your admin." Booking link. No email or phone |
| Rep no-show admin post | `slack_admin_alert`, `SLACK_ADMIN_NOTIFY_CHANNEL` | Admin channel | "Rep no-show: <rep>, <page>, <time ET>." Booking link. No invitee details |

## 10. Webhooks

Webhook endpoints can be limited to one partner's (team's) booking pages and feed other systems,
including partner CRMs. A rep no-show is internal performance data, so it is kept apart (A25).

- Four new events in `WEBHOOK_EVENTS` and `WEBHOOK_EVENT_LABELS` (`src/server/webhooks/payload.ts`):
  - `booking.no_show` and `booking.no_show_removed`: merchant no-shows only; any endpoint.
  - `booking.rep_no_show` and `booking.rep_no_show_cleared`: rep no-shows in `notify` mode only;
    unscoped endpoints only (`team_id is null`).
- Enforcement of the rep-event rule in three places: the Admin > Webhooks form (`admin.ts`) refuses
  the two rep events on an endpoint limited to a team; a check constraint
  `webhook_endpoints_rep_events_unscoped check (team_id is null or not (events &&
  array['booking.rep_no_show', 'booking.rep_no_show_cleared']))`; and the dispatcher's endpoint query
  leaves out team-limited endpoints for those events.
- Migration replaces the `app.webhook_endpoints.events` check (`cardinality(events) between 1 and 8`
  and the eight names) and the `app.webhook_deliveries.event` check (adds the four names; added `not
  valid`, then validated).
- Enqueue: new 4-argument `app.enqueue_booking_webhook(p_booking uuid, p_event text, p_key text,
  p_extra jsonb)`, which merges `p_extra` into the job payload. The 3-argument function is unchanged,
  so 1958095 and 9dbd167 keep working.
- Trigger on `app.booking_no_shows`: after insert, and after update of `undone_at` from null, calls
  the 4-argument function with the event for the row's kind and mode, key
  `<booking>:webhook:<event>:<rowId>`, and `p_extra = { "noShowId": "<rowId>" }`.
- Dispatcher (`src/server/webhooks/jobs.ts`): `dispatchSchema` gains optional `noShowId` (uuid). For
  the four no-show events it builds a slim body from that row instead of `buildBookingEventBody`:

```json
{ "id": "eventId", "type": "booking.no_show", "createdAt": "iso",
  "data": {
    "booking": { "id": "uuid", "status": "confirmed", "start": "iso", "end": "iso",
                 "eventType": { "id": "uuid", "name": "...", "slug": "..." },
                 "team": { "id": "uuid", "name": "...", "slug": "...", "partnerName": "..." },
                 "hosts": [ { "name": "...", "role": "primary", "active": true } ] },
    "noShow": { "id": "uuid", "kind": "merchant", "markedAt": "iso", "markedBy": "host",
                "removedAt": null, "removedBy": null, "userId": null } } }
```

  `userId` is set for rep events only. `markedBy` and `removedBy` come from `marked_by_role` and
  `undone_by_role` (`host`, `admin`, `system`). No invitee name, email, phone, answers, location,
  notes, undo or clear reasons, mode, or Salesforce Ids. Because the block is built from the row's
  fixed fields, a mark followed by an undo before dispatch delivers two correct bodies, and a
  merchant row and a rep row on one booking are told apart by `noShowId`.
- Repeated mark and undo send only the slim body, so toggling re-sends no merchant contact details;
  marks and undos are audited and the API rate limit applies.
- `booking.reassigned` is unchanged and fires for manual swaps through `reassigned_at`.
- Existing endpoints keep working. Do not subscribe endpoints to the new events until the rollback
  window closes (the older Admin > Webhooks form would reject them, and no job is enqueued while no
  endpoint subscribes, so older dispatchers never see the new events).

## 11. Audit actions

`BookingAuditAction` (`src/server/booking/audit.ts`) and `BOOKING_ACTIONS` labels
(`src/lib/audit-diff.ts`). Booking entries are readable by anyone who can read the booking; entries
with another entity type are admin-only (`audit_log_select`).

| Action | Entity | Actor and via | Written by |
|---|---|---|---|
| `booking.reassign` (`after.manual = true`; conflict codes collapsed; no reason) | booking | Person, `web` / `api` / `mcp` | Swap transaction |
| `booking_swap.detail` (reason, conflicts with times) | `booking_swap` (admin-only) | Same | Swap transaction, forced swaps only |
| `booking.salesforce_owner` | booking | System | Owner sync job |
| `booking.salesforce_owner_resync` (`after.override`) | booking | Admin | Re-sync action |
| `booking_swap.owner_override` (reason) | `booking_swap` (admin-only) | Admin | Re-sync with the override |
| `booking.merchant_no_show` (only when a row was created), `booking.merchant_no_show_undo` | booking | Person | Mark and undo transactions |
| `rep_no_show.dispute` | `rep_no_show` (admin-only) | Person | Mark transaction, when a dispute is raised |
| `booking.rep_no_show` (`notify`) / `rep_no_show.recorded` (`record`) | booking / `rep_no_show` | System | Check job |
| `booking.rep_no_show_clear` / `rep_no_show.clear` | booking / `rep_no_show` by mode | Admin | Clear transaction |
| `booking.rep_no_show_keep` / `rep_no_show.keep` | booking / `rep_no_show` by mode | Admin | Keep transaction |
| `booking.cancel` (`after.afterStart = true` when it applies) | booking | Admin | Existing cancel paths |
| `sf_job.retry`, `sf_job.retry_bulk` (kind, range, counts) | `sf_job` (admin-only) | Admin | Admin > Salesforce jobs |
| `user.salesforce_link` | user | Admin | Salesforce user override |
| `time_off.create`, `time_off.delete` with `via` `api` or `mcp` (note never audited) | time off | Admin key | Time off API |

`docs/audit-log.md` is updated.

## 12. Settings and switches

Admin > Settings keys (`src/server/settings/keys.ts`, read through `integrationSettings()`, 30 s
cache):

| Key | Values | Deploy value | Effect |
|---|---|---|---|
| `REP_NO_SHOW_MODE` | `off`, `record`, `notify` | `off` | 6.3 and 6.4 |
| `REP_NO_SHOW_SINCE` | ISO instant | empty | Required when the mode is not `off`; the sweep ignores meetings that ended before it; on save, not more than 24 hours in the past |
| `REP_NO_SHOW_SF_TASK` | `on`, `off` | `on` | In `notify` mode, whether the Salesforce Task is written (Q10) |
| `SF_LEAD_OWNER_SYNC` | `on`, `off` | `off` | 3.1 and 3.3. Global kill switch; each page also needs `sync_owner_on_host_change` (3.7) |
| `SF_LEAD_ID_MATCH` | `on`, `off` | `off` | 4.3 |

Code constants (not settings): late-assignment threshold 2 hours, `BTC_MEETING_STATUS_DETAIL =
"Meeting Booked"`, breaker threshold 5 failures and pause 5 minutes.

Scope: there is no separate pilot list. Owner sync needs owner mode `assigned_host` and the per-page
setting `sync_owner_on_host_change` (3.7), and rep checks
need a Lead from Lead Create, and both come from B4 settings rows, which are applied in waves (test
pages, then pilot pages, then the rest). The B4 waves are the scope.

Env: `N8N_LEAD_ACTION_WEBHOOK_PATH` (section 7). `vercel.json`: the new cron.

## 13. Migrations

New files after `20261203180000` (names illustrative). All additive so 1958095 and 9dbd167 run on the
new schema (one intended exception: the cancel guard, 6.8). Applied by hand before the feature code
deploys, each followed by its `public.app_migrations` row (go-live checklist 1.2);
`20261203180000` still goes after the deploy.

| File | Contents | Lock handling |
|---|---|---|
| `20261209120000_sf_lead_link.sql` | `bookings.sf_lead_id_requested`, `bookings.sf_lead_matched_by` + column grants; `event_type_sf_settings.sync_owner_on_host_change boolean not null default false`; `bookings_sf_lead_id_idx`, `bookings_sf_lead_id_requested_idx` (`if not exists`); `app.salesforce_user_links` with RLS (`is_admin()` for all commands) and grants | Indexes built first by hand with `create index concurrently`; column adds inside `set local lock_timeout = '3s'` |
| `20261209120100_host_swap.sql` | `booking_hosts.assigned_at` (added nullable, then `set default now()`), `booking_hosts.assignment` with its check; `app.swap_host_role`, `app.can_swap_booking_host`; `app.outlook_delete_superseded(uuid, uuid, text)` (the 2-argument function is unchanged) | Column adds inside `lock_timeout` |
| `20261209120200_cancel_after_start.sql` | `app.guard_cancel_after_start()` and its trigger | `lock_timeout` |
| `20261209120300_no_shows.sql` | `app.rep_no_show_checks`, `app.booking_no_shows`, RLS (mode-aware select policy), grants, SECURITY DEFINER functions (6.2, 6.5), webhook trigger, `bookings_end_check_idx` (`if not exists`) | Index built first by hand concurrently; foreign keys to `app.bookings` inside `lock_timeout` |
| `20261209120400_webhook_no_show_events.sql` | Replaces the two event checks; adds `webhook_endpoints_rep_events_unscoped`; 4-argument `app.enqueue_booking_webhook` | `lock_timeout`; deliveries check `not valid`, then `validate constraint` |
| `20261209120500_sf_jobs.sql` | `app.sf_jobs` (security invoker, grant select), `app.retry_sf_job`, `app.retry_sf_jobs`, `app.circuit_breakers` (RLS on, no grants) | None |
| `20261209120600_api_idempotency_keys.sql` | `app.api_idempotency_keys` with RLS, grants and policies | None |

The `jobs_skip_imported_bookings` trigger is not changed (A10).

## 14. Docs to update

- `docs/PLAN.md`: data model rows for the new tables and columns; host swap, reschedule after a swap,
  cancellation after the start, and no-show behaviour.
- `docs/api-and-mcp.md`: REST table, MCP tools table, gateway classification (READ:
  `check_host_availability`, `list_time_off`; WRITE: `mark_merchant_no_show`,
  `undo_merchant_no_show`, `add_time_off`; DESTRUCTIVE: `reassign_booking_host`,
  `clear_rep_no_show`, `remove_time_off`); MCP cannot force a swap.
- `docs/webhooks.md`: new events, the unscoped-only rule for rep events, the slim body.
- `docs/audit-log.md`: section 11.
- `docs/n8n-workflows.md`: Lead Actions workflow, its sub-workflow and contract; Lead Create
  `leadId`, `contract: 2`, contact check and `matchedBy` (step 2); "Host reassignments" (manual
  swaps now sync the owner; automatic ones do not); Lead Create still resolves owners by plain Email.
- `docs/runbook.md`: host swap and re-sync, no-shows (how to read a check, disputes, clear and keep),
  switches and their limits (owner sync switch is partial; `SF_LEAD_ID_MATCH` off before restoring
  Lead Create), the Salesforce lane and breaker, single and bulk retry, token-cache note, nine crons,
  migration steps, rollback reconciliation query (18.3), query of swaps made while owner sync was off.
- `docs/settings.md`: the five keys. `docs/salesforce-changes.md`: no metadata changes; dependencies
  (`VR_Owner_Change_Lead`, `Duplicate_Check_Settings__c.Active__c` off, Status, Status Detail and
  Owner field history). `docs/slack-setup.md` and `docs/slack-notes.md`: new DMs and admin posts.
  `docs/internal-ui.md`: new buttons, filter and report. `README.md`: env var and cron.
- Confluence and Jira only after the owner confirms (organization rule).

## 15. Test plan

All in CI unless marked. `pnpm typecheck`, `pnpm lint`, `pnpm test:unit`, `pnpm test:integration`,
the public e2e suite and `pnpm build` must pass.

**Unit**

- `explainHostAvailability`: each conflict and hard block; DST day; buffers; all-day out of office;
  collapsing to `unavailable` and `canForce` per caller role and surface.
- `decideRepNoShow`: every row of the rule table in order; changes before the start and after the due
  time ignored; integration actors ignored; owner at start rewound through Owner rows; converted
  before the start and after the window; Status Detail changed before the start; other records;
  truncated and inconsistent history; unknown picklist values; the Status-only variant behind the
  constant.
- Sweep selection (pure parts), late-assignment rule (created-at tolerance, 2-hour boundary, null
  `assigned_at`), Salesforce Id normalization (15 to 18, checksum, wrong prefix).
- Payload builders for the four n8n actions, including `acceptableOwners` and `rep`; response Zod
  schemas (malformed optional parts do not block recording).
- Webhook slim body: no invitee fields, answers, notes or reasons for each of the four events.
- Email and Slack texts: escaping, no contact details in the removed-host email, DM, admin posts.
- `tests/unit/job-registry.test.ts`: the new kinds; `mainWorkerKinds` excludes `SALESFORCE_JOB_KINDS`.
  Audit labels. Nav item for admins and managers. MCP: `reassign_booking_host` is DESTRUCTIVE and
  has no `force`.

**n8n offline** (`tests/unit/n8n-sf-lead-actions-workflow.test.ts`, pattern of
`n8n-sf-lead-workflow.test.ts`): node graph (path, raw body, broker on every Salesforce call, no
Salesforce credential, settings of both workflows, sub-workflow keeps no execution data); Verify
Signature against `src/server/crypto/hmac.ts` (good, stale, bad, missing raw body, missing secret,
header and body key mismatch); per-action validation; SOQL escaping; the exact SOQL strings of
`lead_status` (TYPEOF form, never `CreatedBy.UserType`) and of the Task guard (no `Description`
filter); every response branch (found, not found, merged, converted, owner not found, ambiguous,
parking owner, hot lead, guard mismatch, guard match on an inactive user with the same email,
re-routed, Task exists, cleared Task exists); Redis storage only for final outcomes; Subject never
"Meeting Booked"; no TaskSubtype Call; no `rcsfl__*` on the no-show Task. Extend
`n8n-sf-lead-workflow.test.ts` for `leadId`, `contract: 2`, the contact mismatch branch (no write
node reached), partner check on the Lead found by Id, and the replay path returning `matchedBy`.

**Integration** (`tests/integration/`, local Postgres, injected `fetch`, `graph-mock`, `slack-fake`)

- Swap: round robin, individual, collective primary and co-host; flagged becomes confirmed; Outlook
  busy (live) refused then forced with reason; live failure gives `outlook_not_verified`; time off
  refused for a team admin even with force and allowed for an admin with force; team admin sees
  `unavailable` without times; working hours; BTC double booking refused even when forced; target
  inactive, without Outlook, already host; target previously on the booking; started, ended,
  cancelled, rescheduled, imported refused; team admin limited to own team's pages and active
  members; agent, manager and page owner refused; admin signed in as anyone refused; audit with actor
  and via, collapsed codes, and the admin-only detail entry for forced swaps (not readable by the
  page owner, team admin or hosts); admin channel post for forced swaps and team-admin
  self-assignment only; one `booking.reassigned` per swap; reminders moved; Teams link cleared only
  when the primary changes; delete job after the upsert; emails to both hosts and the invitee; Slack
  post and DMs; round-robin credit for A to B to A (B credited once, A not credited again);
  `changed: false` with `appliedSwap`; `fromUserId` omitted then another swap wins: `host_changed`;
  `idempotencyKey` replay and conflict; REST 409 shapes; MCP tools for admin tokens; non-admin keys 403.
- Reschedule after a swap: swap on an individual page then reschedule keeps the swapped host and its
  availability decides the slots; collective co-host swap then reschedule keeps the co-host;
  round-robin swap then reschedule keeps the host; a forced swap then reschedule needs the host free;
  Lead owner after each (the reschedule lead job's owner is the swapped host); bookings without a
  swapped host reschedule as before.
- Outlook delete role: former primary swapped back as a collective co-host loses the old organizer
  event; swapped back as primary keeps it (2- and 3-argument functions both tested).
- Concurrency (two connections): swap against reschedule, cancel, automatic `booking_reassign` and
  another swap of the same booking (exactly one wins, no orphan jobs); merchant mark against the
  checker's recording transaction, with the checker committing first (dispute raised) and second
  (`merchant_no_show`); clear against Task create.
- Owner sync: 200 `updated`; `unchanged` (Task still moved); each skip reason; 401, 404, 503 and
  timeout retried; 422 permanent; deferred while the lead job is pending, failed (503 backoff) or
  running, with and without `sf_lead_id`; `superseded`; switch off at enqueue (no job,
  `not_applicable: disabled`) and at run time (`skipped: disabled`); partner protection from the
  booking's own lead job and from the chain, including a swap made while that lead job is pending
  (defers, then `partner_protected`); A to B to C with the B job running after the C swap; A to B to C
  with the B job in a 503 backoff and C running first (Lead ends with C); re-sync after a skip;
  system audit entry; secrets and emails never in `job_attempts`.
- Lead link: `salesforceLeadId` 15 and 18 characters stored as 18 in `sf_lead_id_requested`;
  `sf_lead_id` null at insert; wrong prefix and bad checksum 400; public route ignores it; replay
  compares it; switch off: payload has no `leadId` and matches the no-field payload; switch on: job
  sends `leadId` and `contract: 2`; `lead_contact_mismatch` keeps `sf_lead_id` null and shows the
  reason; `matchedBy` mismatch fails without setting `sf_lead_id`; timeout then replay with
  `matchedBy` accepted; reschedule keeps the requested Id and sends `leadId`; lookup filter matches
  both columns (15 and 18 characters, chain returned).
- Time off API: create, list, delete by REST and MCP; non-admin keys 403; field errors; inactive user
  404; limit 409; idempotent replay; conflicting replay; replay after delete 409
  `idempotency_key_used`; two callers with the same key do not collide; audit via `api` and `mcp`
  without the note; slots disappear and return; OpenAPI lists the paths.
- No-shows RLS, per role and per mode: host sees own merchant rows and `notify` rep rows only;
  `record` rep rows invisible to the charged rep, page owner and team admin, visible to managers and
  admins; booking History never shows `record` entries; team Distribution counts `notify` rows only
  for team admins; removed host sees nothing; direct insert or update refused.
- Merchant no-shows: permissions and timing (before start refused, host after 7 days refused, admin
  allowed, team admin and page owner refused, signed in as someone refused in TS and SQL); replay
  writes no second audit entry; audit in the same transaction; mark while a rep row is active: 200,
  dispute raised, answer and booking audit do not mention the rep row; undo withdraws an open
  dispute.
- Clear and keep: admin only, with reason; Task clear job enqueued only for `notify` rows; create
  then clear and clear then create (both orders): no uncleared Task remains; `retry_sf_job` refuses a
  create job for a cleared row.
- Checker: cron 401 without `CRON_SECRET`; enqueues once across runs; skips future, too old, before
  `REP_NO_SHOW_SINCE`, cancelled before the start, rescheduled, imported; selects cancelled after the
  start and records `cancelled_after_start`; flagged gives `flagged`; forced swap and late
  reassignment give their reasons; missing Outlook event gives `outlook_event_missing`; lead job in
  backoff defers; mode `off` enqueues nothing; each rule row with an injected n8n response; `record`
  mode sends nothing and writes the admin-only audit; `notify` sends DM, admin post, Task job and
  webhook in the same transaction as the row; follow-up read stores `lateAction`; undo after the
  check creates attempt 2 with the original window; swap more than 2 hours before the meeting charges
  the new host only when they owned the Lead at the start; late check gives the same answer.
- Cancellation after the start: host, page owner and team admin refused in the server action and by
  the trigger on a direct update (also during the meeting); admin allowed with a reason and refused
  without; REST cancel after the start needs a reason; Outlook delta ignores deletes and moves of
  started meetings on `auto_cancel` and `flag` teams; changes before the start behave as before.
- Webhooks: existing endpoints keep their events; endpoints can subscribe to the new events; a
  team-limited endpoint cannot subscribe to rep events (form and constraint) and never receives one
  (dispatcher); mark then undo before dispatch delivers two correct slim bodies; a merchant row and a
  rep row on one booking produce distinct bodies; the 3-argument enqueue still works.
- Salesforce lane: a slow n8n (20 s responses) does not delay an `email_send` job on the main worker;
  the breaker opens after five transient failures, pauses only its own workflow's kinds, uses no
  attempts while open, and closes after a success; bulk retry applies per-job refusals.
- Bookings list: `noShow` filter for each viewer role; Host column after a swap shows one host; team
  Distribution counts a swapped booking once; report per rep across a DST boundary.
- `tests/integration/rls.test.ts`: new predicates and policies; `app_user` cannot execute
  `swap_host_role`; `app.circuit_breakers` and `booking_swap` audit entries not readable by non-admins.

**Migration and rollback**

- Apply all migrations twice (idempotent where `if not exists` is used).
- Rollback compatibility: build a database from all migrations, then run the integration suites of
  1958095 and 9dbd167 against it. Expected differences are listed and reviewed: host cancel after the
  start now fails (6.8). Added cases: an API booking with a requested Lead Id processed by the
  9dbd167 lead handler behaves as a first booking matched by email and never returns
  `already_has_lead`; new job kinds stay pending under the old registry; `sf_lead_create` runs in the
  old main worker.
- Rehearsal on local Postgres 16 with production-like row counts (synthetic data): time each file and
  confirm lock waits stay under the timeout.

**e2e** (internal suite, not in CI; run in the launch rehearsal): Change host dialog for admin and team
admin (keyboard and screen reader labels, Assign anyway requires a reason, hidden for team admins on
"unavailable", disabled while signed in as someone); Mark merchant no-show appears only after the
start; Undo; Cancel hidden for hosts after the start and requiring a reason for admins; rep no-show
notice, Clear and Keep for admins; shadow label in `record` mode; dispute label; list filter; report
page for managers (read only) and absent for agents.

## 16. Production verification

### 16.1 Script

New `scripts/verify-launch-apis.ts`, read-only, run with `BASE_URL` and an admin API key from the
environment (never printed):

1. `GET /api/v1/openapi.json` lists every new path.
2. MCP `tools/list` includes the eight new tools, and `reassign_booking_host` is DESTRUCTIVE without
   `force`.
3. `GET /api/v1/bookings?salesforceLeadId=00Qbad` gives 400; a valid unknown Id gives an empty list.
4. `GET /api/v1/bookings?noShow=rep` and `GET /api/v1/time-off` give 200.
5. `POST /api/v1/bookings/<random uuid>/reassign` gives 404 (no write).
6. `GET /api/cron/salesforce-jobs` without the cron secret gives 401.
7. Optional `--lead <Testing__c Lead Id>` (with the owner's go): a signed `lead_status` request to the
   n8n webhook-test URL, printing the status and change count only.

It prints pass or fail per line and exits non-zero on any failure.

### 16.2 Read-only SQL (Supabase SQL editor)

```sql
-- New migrations recorded
select name from public.app_migrations where name >= '20261209' order by name;
-- RLS on the new tables
select relname, relrowsecurity from pg_class
where relnamespace = 'app'::regnamespace
  and relname in ('booking_no_shows', 'rep_no_show_checks', 'salesforce_user_links',
                  'api_idempotency_keys', 'circuit_breakers');
-- New indexes valid
select indexrelid::regclass, indisvalid from pg_index
where indexrelid::regclass::text in ('app.bookings_sf_lead_id_idx', 'app.bookings_sf_lead_id_requested_idx',
                                     'app.bookings_end_check_idx');
-- Webhook checks accept the new events and keep rep events unscoped
select conrelid::regclass, conname, pg_get_constraintdef(oid) from pg_constraint
where conrelid in ('app.webhook_endpoints'::regclass, 'app.webhook_deliveries'::regclass) and contype = 'c';
-- Cancel guard present
select tgname from pg_trigger where tgrelid = 'app.bookings'::regclass and not tgisinternal;
-- Day 1 and after: new jobs by state
select kind, status, count(*) from app.jobs
where kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task')
  and created_at > now() - interval '1 day' group by 1, 2 order by 1, 2;
-- Check outcomes
select outcome, reason, count(*) from app.rep_no_show_checks
where checked_at > now() - interval '1 day' group by 1, 2 order by 3 desc;
-- Breakers
select name, consecutive_failures, open_until from app.circuit_breakers;
```

### 16.3 Salesforce and n8n (read-only by Claude)

Before the n8n files are frozen (work package D):

- Run the exact `lead_status` SOQL strings (Lead, LeadHistory with TYPEOF and Owner, User, both
  counts) and the Task guard query on a `Testing__c` Lead by read-only SOQL; the offline tests assert
  the same strings. (Shapes already verified on 2026-12-08.)

Go-live checks:

- SOQL: `FieldDefinition` for Lead `Status`, `csbs__Status_Detail__c` and `Owner` shows
  `IsFieldHistoryTracked = true`; the integration user still has `VR_Owner_Change_Lead`;
  `Duplicate_Check_Settings__c.Active__c` is false.
- SOQL: active Standard users matched against BTC users by Username and Email under both the strict
  rule and Lead Create's plain-Email rule; list of unmatched, ambiguous and rule-dependent users for
  overrides. Confirm which Salesforce user each E-test host resolves to under both rules; use hosts
  with an unambiguous address for E7 and E12.
- Partner visibility of Leads (a no-show Task's visibility follows its Lead): partner role ids
  (`SELECT Id FROM UserRole WHERE PortalType = 'Partner'`); their groups (`SELECT Id FROM Group WHERE
  RelatedId IN (<role ids>)`); public groups that contain them (`SELECT GroupId FROM GroupMember WHERE
  UserOrGroupId IN (<role groups>)`); then `SELECT COUNT() FROM LeadShare WHERE UserOrGroupId IN
  (<all those groups>)` and the same with active `PowerPartner` user ids. Any row: the owner decides
  Q10 before `notify`.
- n8n: Lead Create, Lead Actions and the sub-workflow present, settings as in 8.1, no error executions
  after the tests.

Lead Actions test-URL runs before activation (owner's go; one `Testing__c` Lead; signed requests):

1. `lead_status`: values and changes match what Salesforce shows; actors resolve through TYPEOF;
   integration changes are marked `integration`; `owner.atStart` and `rep.userIds` correct;
   `otherRecords` counts returned and the sub-workflow keeps no execution data.
2. `change_owner` to a test rep and back: two Owner history rows by the integration user,
   `ownerApplied: true`, the open "Meeting Booked" Task moved; a replay answers `replayed: true`; a
   guard mismatch answers `owner_changed_elsewhere` and is not stored (a retry after fixing the owner
   succeeds).
3. `create_task` twice with the same key, then once with the Redis key deleted: one Task; answers
   `created`, then `replayed`, then `existing`. No Slack missed-meeting message and no Lead Auto Notes
   callout fired.
4. `clear_task` on that Task: Subject and Description updated; `create_task` with the Redis key
   deleted now answers `existing` with `cleared: true`.
5. Tampered signature: 401. Stale timestamp: 401.
6. Clean up the test Lead, Tasks, notes, log rows and Redis keys (`btc-scheduler:lead:<id>`,
   `btc-scheduler:lead-action:<key>`) the same day.

### 16.4 End-to-end tests

Go-live checklist section 8 tests E7 to E14 (swap free and forced, API and collective swap, team
admin scope, merchant no-show, rep no-show in `record` then one in `notify`, Lead link and lookup,
time off API) on hidden test pages with a `Testing__c` Lead, cleaned up the same day, plus the new
cases in 18.4. E12 note: to avoid a real Salesforce missed-meeting post, change the test Lead's Status
Detail between BTC's check (end + 30 minutes) and Salesforce's (start + 60 minutes), or warn that
channel first.

## 17. Not in scope (optional)

| # | Item | Note |
|---|---|---|
| O1 | Owner sync on automatic queue reassignments (`booking_reassign`) | One enqueue call; until then rule row 4 keeps those reps from being charged |
| O2 | `reassignment: { fromUserId, toUserId, manual }` in the `booking.reassigned` payload | Consumers can read host `active` flags today |
| O3 | Dashboard "Meetings held" excluding no-shows; a rep's own no-show tile | Not requested |
| O4 | Merchant no-show written to Salesforce (Status Detail "Meeting No Show") | Not recommended: triggers partner hand-offs; undo is hard |
| O5 | Pre-flight "Salesforce user found" in the Change host dialog | Needs a `resolve_user` read action |
| O6 | Text message to the merchant on a host change | Email covers it |
| O7 | Admin alert when the daily rep no-show rate spikes | Monitoring aid |
| O8 | CSV export of the no-show report | |
| O9 | Follow a merged Lead's `MasterRecordId` and update `sf_lead_id` | Today: `lead_merged`, not evaluated |
| O11 | Salesforce change to the missed-meeting flow `Run_Booked_Meeting_Verification_NEW` for BTC meetings | Depends on Q2; a Salesforce admin change |
| O12 | Lead Create and the shared writer resolve owners with the strict rule and overrides | Would set the right owner for the mismatched rep at booking time; changes a shared, reviewed workflow |
| O13 | REST and MCP for "Keep" on a disputed rep no-show | Web only in this release |

(O10, a dedicated worker route for n8n jobs, is now in scope: section 7.)

## 18. Release and rollback

Details are in `docs/go-live-checklist.md` (added by package K); 18.4 lists the changes it needs.

### 18.1 Order

- Deploy with all switches off (`SF_LEAD_OWNER_SYNC`, `SF_LEAD_ID_MATCH`, `REP_NO_SHOW_MODE`) and
  Lead Actions inactive; nothing new reaches Salesforce or Slack.
- Migrations by hand before the deploy (section 13); `20261203180000` after.
- Release night, after the verification script and SQL: Lead Create step 1 (B3) and Lead Actions
  activated; B4 settings on the hidden test pages only; `REP_NO_SHOW_SINCE` set to the current time and
  `REP_NO_SHOW_MODE` to `record` (reads Salesforce only; nothing is sent). `SF_LEAD_OWNER_SYNC` stays
  off.
- Next morning: E-tests. `SF_LEAD_OWNER_SYNC` is turned on immediately before E7; at that point only
  the test pages have B4 settings and `sync_owner_on_host_change` on, so no real Lead can change owner. If E7 fails, it goes back off.
  When E7 and E12 pass, pilot pages get B4 settings, then waves.
- `SF_LEAD_ID_MATCH` only after task #19b is applied and its tests and E13 pass, possibly days later.
- `notify` only after the owner reviews at least five business days of `record` results (Q2), with Q7,
  Q9 and Q10 answered.

### 18.2 If Salesforce is not ready

Lead Create and Lead Actions stay inactive and all three switches stay off. The release still
delivers: the new UI, admin-only API and MCP, permissions, SMS default, the all-day fix, host swaps
(Outlook, emails, Slack, reminders, audit, webhooks; owner sync answers `not_applicable: disabled`),
reschedules that keep swapped hosts, the cancellation-after-start rule, merchant no-shows, the time off
API, and Lead Id storage and lookup. It does not deliver Lead Create, owner sync, Lead Id matching or
rep no-shows (mode `off`; in `record` every check would be `not_evaluated: no_lead`). Lead jobs for
the few pages with settings pause behind the breaker; after activation, dead ones are retried in bulk.

### 18.3 Rollback

- Switches off first; then Vercel Instant Rollback (Q5).
- New job kinds stay pending under older code (not in its registry) and run after a re-promote. The
  older deployment has no `/api/cron/salesforce-jobs`; `sf_lead_create` runs in its main worker as
  before.
- API bookings with a requested Lead Id made during the rollback are processed by the old handler as
  first bookings matched by email (the same as switch off), because `sf_lead_id` is not set at insert.
  After a re-promote, the runbook query lists bookings with `sf_lead_id_requested is not null and
  sf_lead_id is distinct from sf_lead_id_requested` created in the rollback window for admin review;
  nothing is re-sent automatically (it would write the meeting to a second Lead).
- The cancel guard (6.8) stays; old code shows an error for a host cancel after the start, which fails
  closed.
- Do not subscribe webhooks to the new events until the rollback window closes.
- Lead Create restore from a backup: `SF_LEAD_ID_MATCH` off first.

### 18.4 Changes required in `docs/go-live-checklist.md`

1. D9: replace "Refuse Salesforce parking owner `005Hp00000j5OGEIA2`" with "A swap to a rep whose
   Salesforce user is the parking owner proceeds; the owner sync is skipped with reason
   `parking_owner`, shown on the booking." Add: team admins cannot override time off or out of office;
   MCP cannot force.
2. 5.12 (22:20): rep no-show mode `record` only; owner sync stays off.
3. 15.3 (08:15): turn `SF_LEAD_OWNER_SYNC` on immediately before E7; off again if E7 fails; B4 pilot
   wave only after E7 and E12 pass.
4. New section: the "Salesforce not ready" path (18.2), with the three switches.
5. New items: pre-freeze SOQL run (16.3); partner Lead visibility check; E-test host mapping under
   both rules; Lead Create step 2 and `SF_LEAD_ID_MATCH`; nine crons; breaker state in the morning
   check.
6. New E-tests: host cancel after the start refused and admin cancel needs a reason; Outlook delete of
   a started meeting changes nothing; reschedule after a swap keeps the host and the Lead owner;
   merchant mark after a recorded rep no-show raises a dispute; team-limited webhook endpoint cannot
   take rep events; owner sync A to B to C ends with C; Lead Id mismatch writes nothing (with step 2).

## 19. Owner decisions (2026-12-08) and remaining questions

Answered:

| # | Owner answer |
|---|---|
| Phasing | Everything in this document ships in one release with 9dbd167. Switches are off at deploy and turned on as in 18.1. |
| Q1 | Status or Status Detail (A17). |
| Q2 | `record` first for the pilot plus five business days. The Salesforce missed-meeting alert question is decided with the Salesforce admin before `notify`. |
| Q3 | Yes: admins can clear a rep no-show with a reason. |
| Q4 | Replaced by a per-page setting (3.7). Within it the guard stays; an admin can override it per booking (3.6). |
| Q5 | Two pushes on the same evening. |
| Q6 | (a): the API stays admin-only for launch. |
| Q8 | Yes, 2 hours. |

Still open, needed before `notify` only: Q7, Q9, Q10. The original questions follow for reference.


| # | Question | Recommendation | Why it matters |
|---|---|---|---|
| Q1 | Rep no-show rule: count only Lead **Status** changes (your wording), or Status **and Status Detail** changes (plus conversion and the "Meeting No Show" stamp)? | Status and Status Detail | Reps record a merchant no-show by keeping Status and setting Status Detail "Meeting No Show", as a Salesforce validation rule tells them. In 388 recent meetings, Status-only flags 63%, half of them correct merchant no-shows; Status or Status Detail flags 31%. The new preconditions apply to both. |
| Q2 | Launch rep no-shows in `record` mode for the pilot plus five business days, then `notify`? Once in `notify`, Salesforce already DMs the Lead owner and team lead 60 minutes after the start when Status Detail is still "Meeting Booked": keep both, ask the Salesforce admin to exclude BTC meetings from that flow, or keep BTC's record without its own DM? | `record` first; decide with the Salesforce admin before `notify` | It counts against reps; for a 30-minute meeting both alerts fire at the same moment. |
| Q3 | May admins clear a rep no-show (with a reason, kept in history; the Salesforce Task is marked cleared)? | Yes | False positives otherwise stay on a rep's record. |
| Q4 | If the Lead is owned by someone who was never a host of the booking (a manager reassigned it in Salesforce), should a swap still change the owner? | No: skip and show "owner changed elsewhere" to admins | About 9% of meeting Leads are reassigned by people after the meeting; overwriting would undo them. |
| Q5 | Deploy the release in two pushes in the same evening (9dbd167, then these features as a merge commit) instead of one? | Two pushes | Gives a rollback target for each half; users still see one release. |
| Q6 | "By API" for reps and team admins. (a) Keep the API admin-only (reps and team admins use the booking page), or (b) add scoped personal keys: any active user can create a key limited to `merchant-no-show` (their own bookings, same rules as the button), and team admins one limited to `reassign` and `host-availability` (their team's pages, no force). Scoped keys reach no other endpoint and no MCP, and are checked by the same SQL predicates. | (a) for launch; (b) is about one work package if wanted | Widening the API gate reopens a settled security decision; (b) limits that to two actions. |
| Q7 | A host marks the merchant no-show after BTC recorded a rep no-show: should the rep record be cleared automatically (during `record` only, or always), or always wait for an admin? | Admin review during `record`; decide with the follow-up data (6.7) | Automatic clearing is easy to game; manual review costs admin time. |
| Q8 | Do not check a rep who got the meeting by "Assign anyway" or less than 2 hours before the start? Is 2 hours right? | Yes, 2 hours | A late or forced assignment is not a fair test of the rep. |
| Q9 | When the merchant has other open Leads or Contacts with the same email, record "not evaluated" (current design), or evaluate anyway once `notify` starts? | Not evaluated; review the rate in `record` | The rep may have worked another record; a false record is worse than a missed one. |
| Q10 | If partner users can see some Leads (go-live check), still write the "Rep No-Show" Task on those Leads, or turn `REP_NO_SHOW_SF_TASK` off? | Decide after the check | A partner would see a Task naming the rep. |

## 20. Work packages

Package A goes first; afterwards B to J run in parallel. Each package ends with its tests passing and
a short review. "Contract" means the interfaces in this document, fixed before parallel work starts.

| WP | Scope | Depends on | Parallel with |
|---|---|---|---|
| A. Foundations | All migrations (section 13) with RLS tests; job kinds and registry stubs; Salesforce lane route, `SALESFORCE_JOB_KINDS` and circuit breaker; settings keys; `src/lib/salesforce-id.ts`; `n8n-client.ts` `postLeadAction`; audit actions and labels; webhook event constants; `app.sf_jobs` view and retry functions | None | n8n file work (D) |
| B. Host swap core | `explainHostAvailability`, `loadPoolHost`, `swap.ts`, permission functions, side effects, idempotency, role-aware Outlook delete, pinned hosts on reschedule, REST and MCP, OpenAPI | A | C to J |
| C. Swap UI and messages | Change host dialog; `booking_host_changed` (en, es), `host_booking_assigned`, `host_booking_removed`; Slack `booking_removed`, "previously" lines and the admin posts | A; B's service signature | B, D to J |
| D. n8n Lead Actions | `n8n/sf-lead-actions.json` (four actions), `n8n/sf-lead-contact-count.json`, offline tests, pre-freeze SOQL run | Contract (section 8) | Everything |
| E. Lead link and Lead Create | `n8n/sf-lead-create.json` step 2 and tests; `sf_lead_id_requested`, `sf_lead_matched_by`; handler and enqueue changes behind `SF_LEAD_ID_MATCH`; API field; lookup; `BookingSummary.salesforce` | A | B, C, D, F to J |
| F. Owner sync | `owner-sync.ts` handler (level-triggered, run-time partner check); enqueue in the swap (one call into B); per-page `sync_owner_on_host_change` checkbox and Lead routing column (3.7); re-sync action with the override (3.6); Salesforce user links admin dialog; Admin > Salesforce jobs and overview for new kinds; single and bulk retry UI | A; contract of B | B to E, G to J |
| G. Time off API | Service, routes, MCP tools, idempotency table, tests | A | All |
| H. Merchant no-shows, disputes, cancellation rule | SQL functions with locks, service, booking page buttons and notices, REST and MCP, webhook trigger and slim payload, 4-argument enqueue, cancel-after-start guard, Outlook delta change | A | All |
| I. Rep no-show checker | Sweep, `decideRepNoShow`, handler, follow-up read, `rep_no_show` DM, admin post, `sf_rep_no_show_task` handler with the create and clear rules, clear and keep | A; contract of D | All |
| J. List and reporting | `noShow` filter and badge, Host column fix, `/admin/no-shows`, team Distribution columns and fix, API `noShow` fields | A; H's table | All |
| K. Docs and verification | Section 14 docs, `scripts/verify-launch-apis.ts`, go-live checklist changes (18.4) | Stable interfaces | All |
| L. Integration and review | Merge onto `ui-refresh`; full suite; concurrency tests; rollback-compatibility runs; migration rehearsal; security review; code review of the whole release | B to K | None |

Owner and operations track (outside the code, can run alongside): approve task #19 (reviewed file) and
task #19b (`leadId` change) separately; B3 tests and activation of Lead Create; import and test Lead
Actions and its sub-workflow; B4 settings rows in waves; Salesforce user overrides from the mismatch
list; partner Lead visibility check; confirm the Slack bot is in the admin channel; answer Q1 to Q10
before code freeze (Q7, Q9 and Q10 can wait until before `notify`).

Critical path: A, then B with F and H, then L, then the deploy window. I and the n8n work (D, E) are
needed before the switches are turned on, not before the deploy.

## 21. Critic issue map (revision 2)

Review 1:

| Issue | Fixed in |
|---|---|
| Host cancels after the start to avoid the check (blocker) | A21, 6.8 (server action, trigger, Outlook delta), 6.3 sweep selects cancellations after the start; tests in 15 |
| Merchant mark and rep recording race | 6.2 (booking row lock in every function), 6.3 step 12; dispute instead of refusal; concurrency tests |
| A to B to C leaves the Lead with A | 3.3, 3.5 (level-triggered sync, `acceptableOwners`), 8.3; tests |
| Partner protection checked only at enqueue, own lead job ignored | 3.1, 3.3 step 7 (`protectedLeadIdFor`, run-time), 2.6 response reasons; tests |
| API Lead Id not checked against the invitee | A11, 4.3 step 2 item 4 (`lead_contact_mismatch`, no write), item 5 (partner check on the Lead by Id); tests |
| Rep no-shows to partner systems; reasons and PII in no-show webhooks | A25, section 10 (separate rep events, unscoped only, slim body, no reasons); tests |
| Webhook `noShow` block cannot be built | Section 10 (4-argument enqueue with `noShowId`, dispatcher reads the row, `marked_by_role`); tests |
| `record` visibility enforced only in the UI | 6.1 (mode-aware RLS policy), 6.2 (no refusal naming the rep row; dispute audit admin-only), 6.3 step 12 (admin-only audit in `record`), 6.6 (Distribution under RLS); tests per role and mode |
| "Assign anyway" can set up a rep no-show; MCP force | A3, A4, A13, 2.2 (`canForce`), 2.5 and 9 (admin posts), 2.6 (MCP DESTRUCTIVE, no force), 6.3 step 7 |
| Task create and clear race | 6.4, 6.5, section 7 (`retry_sf_job` refusal); tests for both orders |
| Swap does not survive a reschedule | A22, 2.8 (pinned hosts); tests |
| Concurrency and idempotency details of the swap | 2.1 items 1, 6, 7; 2.4 step 3; 2.6 |
| Outlook delete after a role change | 2.5 (role in payload, 3-argument `outlook_delete_superseded`); test |
| Audit gaps | Section 11 (`sf_job.retry`, `sf_job.retry_bulk`, created-only merchant entry, collapsed codes, admin-only detail) |
| Marks attributed to the impersonated rep | A23 (marks and swaps refused while signed in as someone, in TS and SQL) |
| Team admins see time off and out of office | A26, 2.2 (`unavailable` without times) |
| Round-robin credit on back-and-forth swaps | A6, 2.4 steps 4 and 9; test |
| Retry semantics contradict | 3.1 (no job while off), 3.6 (re-sync), section 7 (`retry_sf_job` rules, live bookings only) |
| Salesforce Task visible to partners | A19, 8.5 (Lead only, no Contact or Opportunity), 16.3 (partner visibility check), Q10, `REP_NO_SHOW_SF_TASK` |
| Time off idempotency scope | Section 5 (caller-scoped key, tombstone table, 409 after delete) |
| Q6 has no fallback | Q6 option (b), scoped keys |

Review 2:

| Issue | Fixed in |
|---|---|
| `CreatedBy.UserType` fails on LeadHistory (blocker) | 8.4 (TYPEOF, verified), 15 (exact SOQL test), 16.3 (pre-freeze run) |
| Task guard filters on `Description` (blocker) | 8.5 (booking id in Subject, guard on WhoId and both Subjects, verified), 6.1 (one rep row per booking) |
| No switch before sending `leadId` (blocker) | 4.3 (`SF_LEAD_ID_MATCH`, `contract: 2`, two-step Lead Create update), 12, 18 |
| Rep charged on a Lead they do not own | A13, 6.3 rule rows 3 and 4, 8.4 (`rep`, `owner.atStart`) |
| Converted or changed before the start | A17, 6.3 rule rows 7 and 12 |
| Owner change ordering and API-linked Leads | 3.3 steps 3 and 4, 3.5 (level-triggered, defer on any open lead job), 4.1 (`sf_lead_id` never set at insert) |
| User mapping differs from Lead Create | A20, 3.2 (broad set for guard and Task move), 16.3 (E-test hosts under both rules), O12 |
| Skipped owner changes cannot be redone | 3.6 (re-sync), 8.2 (only final outcomes stored), 3.1 and 2.6 (`not_applicable: disabled` at enqueue) |
| n8n calls share the main worker | A24, section 7 (Salesforce lane, circuit breaker), 8.6; test |
| `matchedBy` missing from Lead Create replays | 4.3 step 2 item 7; tests |
| Lead job "pending or running" misses `failed` | 3.3 (definition of open), 6.3 step 9; tests |
| Late merchant mark reveals the shadow record and is refused | A12, 6.2, 6.5 (disputes), 6.7 (follow-up read), Q7 |
| Flagged bookings charged | 6.3 step 4; 6.8 (no flag after the start) |
| Switches on before the production proofs; no scope | 18.1 (owner sync on only before E7, test pages only), 12 (B4 waves are the scope), 18.2 ("Salesforce not ready"), 18.4 |
| Rollback loses API-linked lead work | 4.1 (requested Id in its own column), 18.3 (reconciliation query), 15 (rollback case) |
| Hot leads moved between reps | 3.4 (`skipped: hot_lead`, settings warning) |
| False positives from email-matched Leads | 6.3 rule row 13, 8.1 (contact count sub-workflow), 8.4, Q9 |
| Kill switches partial; dead jobs need one-by-one retry | 8.6 (stated limits), section 7 (bulk retry, longer check budget, breaker) |
| Lead Actions keeps no error executions | 8.1 (`all` during the pilot; merchant email read only in the sub-workflow with `none`) |
| Parking owner documents disagree | 3.2, 18.4 item 1 |

## 22. Considered and rejected

| Suggestion | Decision and reason |
|---|---|
| Evaluate bookings cancelled after the start (review 1, blocker) | Not chosen. After 6.8 only admins can cancel after the start, with a reason; these are recorded as `not_evaluated: cancelled_after_start` and shown in the report, so a pattern is visible without charging a rep for an admin decision. |
| One partial unique index over both kinds so a merchant row and a rep row cannot both be active (review 1) | Not chosen. A late merchant mark is now allowed while a rep row is active and raises a dispute (review 2 asked for this). Serialization comes from the booking row lock that every writer takes. |
| Look up the owner last applied by a finished job instead of sending all earlier hosts (review 1) | Not chosen. The level-triggered job with all earlier hosts as acceptable owners also covers failed and out-of-order jobs, and needs no job-history reads. |
| Debounce merchant mark and undo webhooks (review 1) | Not done. The slim body carries no merchant contact details, marks are audited and rate-limited, and debouncing would delay legitimate events. |
| A separate DESTRUCTIVE MCP tool for forced swaps with a human-written reason (review 1) | Not chosen. MCP cannot force at all; a person forces on the booking page or with REST. Simpler and safer for AI clients. |
| Flag the new booking and notify the actor when a swapped host cannot be kept on reschedule (review 1) | Not chosen. Keeping the swapped host (2.8) keeps the merchant's rep and the Lead owner consistent; the flag-and-notify path would still move the Lead. |
| Refuse to put a former primary back as a co-host while their delete job is open (review 1) | Not chosen. The role-aware superseded check (2.5) handles it without refusing a legitimate swap. |
| Keep the force reason in the booking history and document that it is visible (review 1) | Not chosen. Reasons can contain personal context; they are admin-only (`booking_swap.detail`). The booking history shows that the swap was forced and the conflict kinds. |
| `impersonator_user_id` on `booking_no_shows` (review 1) | Not chosen. Marks and swaps are refused while signed in as someone (A23), as Outlook actions already are; the column would only describe something that cannot happen. |
| State that team admins may see team members' time off and update `docs/PLAN.md` (review 1) | Not chosen. The swap check collapses time off and out of office to "unavailable" for non-managers, keeping the existing `time_off_select` decision. |
| Debit the old host's round-robin count (review 1) | Not chosen. Crediting only the first assignment of a booking stops the inflation; a debit would penalize a host for a swap they did not ask for. |
| Turning `SF_LEAD_OWNER_SYNC` on re-enqueues jobs disabled earlier (review 1) | Not chosen. No job is enqueued while the switch is off; an admin re-syncs specific bookings (3.6), and the runbook lists swaps made while it was off. Automatic reconciliation could move Leads a manager has since reassigned. |
| A private record type or a dedicated Salesforce object for the no-show record (review 1) | Not chosen for this release (metadata changes are out of scope). The Task is only ever on the Lead, the partner visibility check runs before `notify`, and `REP_NO_SHOW_SF_TASK` can turn the Task off (Q10). |
| Document that a time off replay after a delete creates a new block (review 1) | Not chosen. A tombstone table answers 409 `idempotency_key_used`, so an automation's retry never recreates a block someone deleted. |
| Classify LeadHistory actors with a second `User` query (review 2) | Not chosen. The TYPEOF form was verified on 2026-12-08 and needs one query; the exact string is tested offline and run before freeze. |
| Accept a replayed Lead Create answer without `matchedBy` when the Lead Id matches (review 2) | Not chosen. n8n now stores and replays `matchedBy`; keeping the app strict means an older workflow can never be mistaken for the new one. |
| `contract: 2` alone as protection against older Lead Create copies (review 2) | Not sufficient on its own: older workflows ignore unknown keys. It is kept for the new workflow's validation; the `SF_LEAD_ID_MATCH` switch is the protection. |
| A pilot scope setting (teams or users) for owner sync and rep checks (review 2) | Not chosen. Both features need B4 settings rows, which are applied in waves; the B4 waves are the scope (section 12), and owner sync is turned on only when just the test pages have settings (18.1). |
| A job kind that older code does not know for API-linked lead work (review 2) | Not chosen. Keeping the requested Id in its own column means older code never sees a half-confirmed `sf_lead_id`, and the existing job kind stays usable on rollback. |
| Require `set_meeting_booked_fields` in `create` mode with `assigned_host` in the settings editor (review 2) | Made a warning, not a block: existing rows and the bulk apply would otherwise fail. Correctness comes from `skipped: hot_lead` in n8n. |
| Clear `record` rep rows automatically when the host marks a merchant no-show (review 2) | Deferred to the owner (Q7), with the follow-up data (6.7) to decide on. |
| A blocklist of the parking owner in the swap's target check (review 2) | Not chosen. The parking owner is a Salesforce user that may not map to a BTC user; the owner sync skips it with a visible reason, and the checklist is aligned (18.4). |
