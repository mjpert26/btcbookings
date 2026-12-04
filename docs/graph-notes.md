# Microsoft Graph: confirmed facts and how the app uses them

Checked against Microsoft Learn on 2026-10-02. Each section lists the source page and the
behavior the code relies on. Re-check these pages before changing the sync design.

## 1. Subscription lifetime (Outlook events, basic notifications)

Source: https://learn.microsoft.com/en-us/graph/api/resources/subscription?view=graph-rest-1.0
(page updated 2026-09-17), section "Subscription lifetime".

- Outlook message, event and contact: **10,080 minutes (under seven days)**. With resource
  data (rich notifications) the limit is 1,440 minutes. The app uses basic notifications.
- Any expirationDateTime under 45 minutes from the request is raised to 45 minutes.
- `clientState` is optional on the resource but required by the webhook guide; maximum
  length 128 characters.
- `lifecycleNotificationUrl` is only required for Teams resources (over 1 hour); it is
  optional for Outlook but recommended, and it cannot be added to an existing subscription
  by PATCH (delete and recreate instead).

App behavior (`src/server/graph/subscriptions.ts`):
- Requests `now + 10,065 minutes` (maximum minus 15 minutes).
- `changeType: "created,updated,deleted"`, `resource: "me/events"`.
- The 6-hour cron (`/api/cron/graph-subscriptions`) enqueues renewal for subscriptions that
  expire within 48 hours and creation for healthy connections without one.
- Renewal is `PATCH /subscriptions/{id}` with only `expirationDateTime`. A 404 means Graph
  dropped it, so the app creates a new one.
- Renewal keeps the subscription's `notificationUrl` and `lifecycleNotificationUrl`. After a
  change of `APP_BASE_URL`, existing subscriptions keep notifying the old hostname, which
  still serves `/api/graph/*`; only subscriptions created afterwards use the new URL. The 409
  cleanup below matches only the current `notificationUrl`, so it does not remove a leftover
  subscription on the old URL. See "Changing the main address" in `docs/runbook.md`.
- Duplicate subscriptions (same resource and changeType) fail with `409 Conflict`. The app
  then lists `/subscriptions`, deletes its own stale one (same notificationUrl and resource)
  and creates again.

## 2. Webhook delivery, validation and clientState

Source: https://learn.microsoft.com/en-us/graph/change-notifications-delivery-webhooks
(updated 2026-04-22).

- Validation: Graph POSTs to the notification URL with `?validationToken=...`. The endpoint
  must answer within **10 seconds** with `200 OK`, `Content-Type: text/plain`, and the
  URL-decoded token as the body. Both `notificationUrl` and `lifecycleNotificationUrl` are
  validated.
- Delivery: a notification counts as delivered on any 2xx within **3 seconds**. The guide
  recommends validating, queueing, and returning `202 Accepted`. Non-2xx or timeouts are
  retried with backoff for up to 4 hours.
- Throttling: more than 10% of responses over 3 seconds in 10 minutes marks the endpoint
  "slow" (10-minute delays); more than 15% over 10 seconds marks it "drop" (notifications
  discarded for 10 minutes).
- Each notification carries `subscriptionId`, `clientState`, `changeType`, `resource`,
  `resourceData`, `tenantId`. The app must check `clientState`.

App behavior (`src/server/graph/notifications.ts`, routes under `src/app/api/graph/`):
- The clientState is 32 random bytes (base64url, 43 characters). Only its SHA-256 hash is
  stored (`calendar_connections.client_state_hash`). Verification hashes the received value
  and compares hashes in constant time. Renewal does not need the plaintext, and a
  recreated subscription gets a new value, so no encrypted copy is kept.
- Each item is verified separately. Unknown subscription ids run the same comparison
  against a dummy hash. Every well-formed request gets an empty `202`, whatever the outcome.
- Valid notifications enqueue `graph_delta_sync` with idempotency key
  `delta:<userId>:<30-second bucket>` and `run_at` at the end of the bucket, so a burst of
  changes becomes one sync.

## 3. Lifecycle notifications

Source: https://learn.microsoft.com/en-us/graph/change-notifications-lifecycle-events
(updated 2026-04-07).

- Types: `reauthorizationRequired` (all resources), `subscriptionRemoved` (Outlook message,
  event, contact; Teams chatMessage), `missed` (Outlook message, event, contact).
- Payload items have `subscriptionId`, `subscriptionExpirationDateTime`, `tenantId`,
  `clientState`, `lifecycleEvent`. Respond `202 Accepted`, then validate.
- reauthorizationRequired: call either `POST /subscriptions/{id}/reauthorize` or
  `PATCH /subscriptions/{id}` with a new expirationDateTime (which reauthorizes and renews).
  Do not send both for the same subscription within 10 minutes.
- subscriptionRemoved: create a new subscription, then resync (delta) to recover changes.
- missed: run a full resync of the resource (delta).

App behavior (`/api/graph/lifecycle`):
- reauthorizationRequired: sets `subscription_expires_at = now()` and enqueues
  `graph_subscription_ensure`, which PATCHes the expiration (one call, no separate
  reauthorize). The idempotency key is bucketed per 10 minutes to respect the guidance above.
- subscriptionRemoved: clears the stored subscription id and hash, then enqueues
  `graph_subscription_ensure`. Creation also enqueues a delta sync.
- missed: enqueues `graph_delta_sync`.

## 4. calendarView and calendarView/delta

Sources:
- https://learn.microsoft.com/en-us/graph/api/event-delta?view=graph-rest-1.0 (updated 2026-05-14)
- https://learn.microsoft.com/en-us/graph/delta-query-overview (updated 2026-05-14)

- `GET /me/calendarView/delta?startDateTime=...&endDateTime=...`. Query parameters are given
  only on the first request; later pages and rounds use the returned `@odata.nextLink` or
  `@odata.deltaLink` URL as-is.
- **Not supported on calendarView delta: `$select`, `$expand`, `$filter`, `$orderby`,
  `$search`.** So extended properties are not available in delta results. The app recognizes
  its own events by the event id stored on `booking_hosts.graph_event_id`, by iCalUId, and by
  `transactionId` (which delta does return).
- Headers: `Prefer: odata.maxpagesize={x}` and `Prefer: outlook.timezone` (UTC when absent).
  The app sends `outlook.timezone="UTC", odata.maxpagesize=200`.
- Removed items come back as `{ "id": ..., "@removed": { "reason": "deleted" } }`. A round
  can also report items outside the date range; the app filters to its window.
- The same entity can appear more than once in a round; the last occurrence wins.
- Sync reset: `410 Gone` (with a Location header for a fresh round). Expired Outlook delta
  tokens return a 4xx with a code such as `syncStateNotFound`. Outlook delta token lifetime
  is not fixed (it depends on an internal cache). The app treats 410 and 4xx with
  `syncStateNotFound`, `syncStateInvalid` or `resyncRequired` as "start a full round".

App behavior (`src/server/graph/delta.ts`):
- Window: UTC today minus 1 day to UTC today plus the longest booking window of the active
  event types plus 7 days (`longestBookingWindowDays()`; 60 + 7 days with today's pages). A
  delta link is bound to its window, so when the window moves (daily) or the longest booking
  window changes, the next sync is a full round for the new window. A 365-day booking window
  on any active page makes every user's daily full round about six times larger.
- Full round: upserts every event and deletes cached rows in the window that were not
  returned. Incremental round: upserts changed events and deletes removed ones.
- All-day events (`is_all_day = true`) are cached from local midnight on their first date to
  local midnight after their last date in the user's zone, `users.timezone` (FB-04, changed
  2026-12-03; earlier rows held UTC midnight and were recomputed by migration
  `20261203170000_busy_blocks_all_day_local_midnight.sql`). That is the zone the slot engine
  uses for the host; the Outlook mailbox zone only seeds it at first sign-in (or the Calendly
  zone on import) and is not stored. Graph returns an all-day event at UTC midnight (Rippling
  PTO, for example) or as midnight in the event's own zone converted to UTC; a boundary that is
  already local midnight in the user's zone keeps its local date, and any other boundary takes
  the date of the nearest UTC midnight, which is correct for event zones up to 12 hours from
  UTC (every US zone). The slot engine applies the same rule again, so a row stored before a
  change of the user's zone covers the new local days until the next full round rewrites it.
- The delta link is stored encrypted (`calendar_connections.delta_link_enc`, AES-GCM with the
  user id as AAD). Absolute next and delta links are only followed on graph.microsoft.com.
- The 15-minute cron (`/api/cron/graph-delta`) enqueues a sync, due within the next 10
  minutes, for every healthy connection that has none waiting. Delta sync jobs run only on
  their own per-minute worker (`/api/cron/graph-delta-jobs`), never on the main outbox worker,
  so a slow or failing mailbox delays only other delta syncs. Each user has at most one
  waiting sync plus one follow-up behind a running one; a change notification moves a waiting
  sync forward. A delta sync job gets 3 attempts; the next notification or cron run starts a
  new one. Succeeded delta sync jobs are deleted after 7 days.
- The same cron re-queues the Outlook event write (`graph_event_upsert`) of confirmed future
  bookings whose primary host has a healthy connection but no event and no open upsert job,
  at most once per booking per 6-hour window.
- Outlook event writes (`graph_event_upsert`, `graph_event_delete`) get 14 attempts, about
  3.5 to 7 hours of retries, so a Graph outage of a few hours does not leave a booking without
  its event. A throttled job waits at least 60 seconds.
- `syncCalendarWindow` in `busy.ts` uses plain calendarView (which does support `$select`
  and `$expand`) to rebuild an arbitrary window, expanding the BtcBookingId property. It stores
  all-day events at local midnight in `users.timezone`, like the delta sync.

## 5. getSchedule

Source: https://learn.microsoft.com/en-us/graph/api/calendar-getschedule?view=graph-rest-1.0
(updated 2026-05-19).

- `POST /me/calendar/getSchedule` with `schedules` (SMTP addresses), `startTime` and
  `endTime` (dateTimeTimeZone), optional `availabilityViewInterval` (minutes; default 30,
  minimum 5, maximum 1440).
- Response `value[]` of scheduleInformation: `scheduleId`, `availabilityView` (one digit per
  interval: 0 free, 1 tentative, 2 busy, 3 oof, 4 workingElsewhere), `scheduleItems[]`
  (`status`, `start`, `end`, and optionally `subject`, `location`, `isPrivate`),
  `workingHours`, and `error` per schedule.
- Times in the response are UTC unless `Prefer: outlook.timezone` is sent.
- More than 1,000 entries in the period returns error 5006.

App behavior (`liveFreeBusy` in `busy.ts`): one call per host with that host's own token, in
parallel, each bounded to 2 seconds (including any token refresh) with no retries. The request
covers the checked range plus one day on each side, and only items overlapping the checked
range are kept. Items with status `free` are dropped. Schedule items carry no `isAllDay`
flag: an item whose start and end are both at UTC midnight is taken to be an all-day event
stored in UTC and is anchored to the host's local days in `users.timezone`, as in the cache.
Other items are used as they are (an all-day event created in the host's own zone already
starts at local midnight; one created in a different zone is treated as timed here, while
its cached row still blocks the host's local day). A host whose call fails or times out falls
back to the `busy_blocks` cache. Live results are returned to the caller, not written to the
cache (schedule items carry no event id).

Known limitation: because the rule looks only at the times, a timed item that runs exactly from
one UTC midnight to another is also taken to be all-day and moved to the host's local days. For
a host in `America/New_York`, a busy item from 7:00 PM EST on 3 December to 7:00 PM EST on 4
December (00:00Z to 00:00Z) is checked as 4 December, local midnight to local midnight. The
live check runs only when a booking is made or rescheduled, and its blocks are added to the
cached ones (`loadAvailability()` in `src/server/booking/load.ts`). Once the delta sync has
cached the item with its real `isAllDay = false` and real times, the only effect is that a
booking between 7:00 PM and midnight on 4 December is refused at the final check even when the
slot list, which reads only the cache, offers it. Before the item reaches the cache (usually
within 15 minutes), 7:00 PM to midnight on 3 December is not blocked by the live check either.
Items like this are rare: a timed event must start at the local time that is UTC midnight (7:00
PM EST, 8:00 PM EDT) and last whole days. Nothing in the cache is changed by the live check.

Time off entered in the app (`app.time_off`, see the README section "Availability and time
off") is not an Outlook event and is not read from or written to Graph. The slot engine merges
it with the busy blocks for the host, and it always blocks, whatever the host's Outlook
statuses setting. A person who also wants the time off in Outlook adds it there separately.

## 6. Creating the app's events

Sources:
- https://learn.microsoft.com/en-us/graph/api/user-post-events?view=graph-rest-1.0 (updated 2026-08-03)
- https://learn.microsoft.com/en-us/graph/outlook-calendar-online-meetings (updated 2025-08-06)
- https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-post-singlevalueextendedproperties?view=graph-rest-1.0 (updated 2026-09-02)
- https://learn.microsoft.com/en-us/graph/api/singlevaluelegacyextendedproperty-get?view=graph-rest-1.0 (updated 2026-09-02)

- Teams meeting: set `isOnlineMeeting: true` and `onlineMeetingProvider: "teamsForBusiness"`
  (the calendar's `allowedOnlineMeetingProviders` must include it). The join link is
  `onlineMeeting.joinUrl` on the returned event. `onlineMeetingUrl` is being deprecated.
  Once online, `onlineMeetingProvider` cannot be changed and `isOnlineMeeting` cannot be set
  back to false, so updates omit the provider.
- `transactionId`: an optional client-supplied id that lets the server avoid duplicate
  creates on client retries. The app sets it to the booking id.
- Extended property on create: include
  `singleValueExtendedProperties: [{ "id": "String {guid} Name BtcBookingId", "value": "<bookingId>" }]`
  in the POST body. The response does not echo the property; read it with
  `$expand=singleValueExtendedProperties($filter=id eq '<property id>')`.
- Filtering by a string extended property:
  `GET /me/events?$filter=singleValueExtendedProperties/Any(ep: ep/id eq '<property id>' and ep/value eq '<value>')`.
  Spaces, colons and slashes in the filter must be URL-encoded (the app encodes spaces as
  `%20`, not `+`). The name part of the id is case-sensitive; the value comparison is not.

App behavior (`src/server/graph/jobs.ts`, `event-payload.ts`):
- Property id: `String {66f5a359-4659-4638-81a3-d1d2b2f5c5b4} Name BtcBookingId`.
- graph_event_upsert: PATCH the stored event; if none is stored, search by the property
  filter (finds an event created by an earlier attempt whose id was not saved) and PATCH it;
  otherwise POST with `transactionId`. A PATCH 404 falls through to create.
- Times are sent as `{ dateTime: "yyyy-MM-ddTHH:mm:ss", timeZone: "UTC" }`.
- graph_event_delete: `DELETE /me/events/{id}` on the organizer's calendar (Outlook sends
  cancellations to attendees). 404 and 410 count as success.

## 7. Throttling

Source: https://learn.microsoft.com/en-us/graph/throttling (general guidance, not re-read in
detail on this date).

The client retries 429, 503 and 504 up to 3 times, honoring `Retry-After` (seconds or HTTP
date) when it is 20 seconds or less. Longer waits are not slept in-process: the job fails with
`RetryAfterError` and the worker reschedules it after the given delay. A 401 triggers one
forced token refresh and one retry.

Jobs hold their requests to lower limits (`runWithGraphLimits`). Delta syncs use a 10-second
timeout, one retry and inline waits of at most 5 seconds (`DELTA_GRAPH_LIMITS`). Outlook event
writes (`graph_event_upsert`, `graph_event_delete`) run on the main worker, so their inline
waits are also capped at 5 seconds (`OUTLOOK_WRITE_GRAPH_LIMITS`): during a throttling incident
each attempt fails at once and is retried after at least a minute, instead of sleeping in the
worker while booking emails and other outbox jobs wait. They keep the default 15-second
timeout, because creating an event with a Teams meeting can take several seconds.
