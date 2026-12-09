# Shared meeting types

Status: design for review. Built on branch `shared-types` (from production commit f864144).
Not applied to production.

## Goal

Every booking page belongs today to exactly one user (`owner_user_id`) or one team (`team_id`).
The Calendly import copied each rep's own copy of the same pages, so production has 655 personal
pages with only a few dozen distinct definitions. This change lets an admin define a meeting type
once and assign it to many people, merges the imported copies into such shared types, moves team
pages to top-level addresses, and keeps every existing link working.

## Decisions

1. **Shared meeting type** = an `app.event_types` row with `owner_user_id` and `team_id` both
   null and `scheduling_mode = 'individual'`. All settings (name, slug, durations, questions,
   reminders, location, Salesforce settings, language and Spanish variant) live on that one row
   and its child tables, exactly as for other pages. Only admins edit it (RLS already allows only
   admins to write a row without an owner).
2. **Assignment** = a row in the new `app.event_type_assignments (event_type_id, user_id,
   is_active, import_ready, created_by, created_at, updated_at)`. Reps cannot change any field of
   the meeting type; an admin assigns and unassigns people and turns an assignment on or off.
   A Spanish variant of a shared type is its own row with its own assignments (variants already
   route to their own hosts).
3. **Bookable** at `/{person}/{type}` when the meeting type is active, the assignment is active
   and the person is an active user. The host is fixed to that person; availability is that
   person's default schedule (or the type's own `schedule_id` if an admin sets one), their Outlook
   busy time, time off and daily cap, exactly as for a personal page today.
4. **Personal pages stay supported** (existing tests and any page not merged). After the merge no
   imported personal page is active; admins create shared types instead.
5. **Team pages are unchanged** in behaviour (round-robin, collective, `event_type_hosts`).

## Public addresses

| Address | Serves |
|---|---|
| `/{person}` | The person's listed, active personal pages and listed, active shared types assigned to them (assignment on). Team types are not listed here: a team type routes through the team, and `/{team}/{person}` is the address for booking a team type with one person. |
| `/{person}/{type}[/es]` | 1. the person's active personal page with that slug; 2. when the person had a personal page with that slug that was merged: the meeting type it was merged into, served directly when the slug is unchanged, else **308** to `/{person}/{new-slug}[/es]` (an old link never lands on a different meeting type that now uses the same slug); 3. the shared type with that slug assigned to them; else 404. |
| `/{team}` | The team's listed, active team types (was `/t/{team}`). |
| `/{team}/{type}[/es]` | Round-robin or collective booking of the team type (was `/t/{team}/{type}`). |
| `/{team}/{person}[/es]` | Team types that can be booked with that person: active, round-robin (collective types need every host and are not offered), and the person is an active member in the type's host pool. One type: the booking page is shown directly. Several: a list linking to `/{team}/{person}/{type}`. None: 404. |
| `/{team}/{person}/{type}[/es]` | Books that team type with that member only. |
| `/t/{rest}` | **308** to `/{rest}`, query string kept (`next.config.ts` redirect). |
| `/{name}-bigthinkcapital/...` | Calendly address redirect, unchanged. |

Within a team, a team type slug wins over a member slug (`/{team}/{x}` books the type when the
team has a type `x`). Spanish addresses end in `/es`; `es` and `en` are reserved, so no slug is
ever a locale.

A booking with a pinned team member does not count towards round-robin counters and skips the
sticky returning-invitee rule (the invitee chose the person). It is locked with the team's
advisory lock like any other team booking. The booking API reference for the public form is
`team:{team}:{person}`; `user:{slug}` and `team:{slug}` keep working.

## One slug namespace

Person and team slugs share the top-level namespace.

- `app.slug_is_reserved(text)` and `RESERVED_SLUGS` (`src/server/auth/slug.ts`) hold the same
  list: every top-level route (`admin`, `api`, `availability`, `b`, `bookings`, `dashboard`,
  `event-types`, `login`, `logout`, `mcp`, `oauth`, `settings`, `t`, `teams`, ...), locale codes
  and a few future words. A unit test checks that the SQL list and the TypeScript list match.
- A trigger on `app.users` and `app.teams` (insert, and update of `slug`) refuses a reserved
  slug or a slug the other table already uses (SQLSTATE 23505, message `slug_taken: ...`). Rows
  that already collide are not changed; the rehearsal reports them.
- App code checks first, with a clear message: team creation ("A person already uses the
  address /x"), sign-in and API user creation (pick the next free slug), Calendly import (one
  combined set of taken slugs).
- Resolution order for `/{slug}`: user first, then team (only matters for legacy collisions).

## Data model (migration `20261209140000_shared_meeting_types.sql`)

- Replace the check `(owner_user_id is null) <> (team_id is null)` with
  `event_types_single_owner check (owner_user_id is null or team_id is null)`.
- `event_types.merged_into_event_type_id uuid references app.event_types on delete set null`,
  `merged_at timestamptz`, `merge_key text`. Check: a merged row is a personal row and inactive.
- Unique index `event_types_shared_slug_lang (slug, language)` for shared rows.
- `app.event_type_assignments` (above). Trigger: the event type must be a shared row. RLS on;
  `app_user` may select its own rows (managers and admins all rows) and only admins write.
- `app.event_type_merges (old_event_type_id pk, shared_event_type_id, owner_user_id, was_active,
  merge_key, merged_at)`: the merge log, used for the report and for rollback. RLS on, managers
  read, nobody writes through `app_user`.
- `can_read_event_type()` and the `event_types_select` policy also let a person read a shared
  type assigned to them.
- Slug namespace function, reserved-slug function and triggers (above).

## The merge (migration `20261209140100_merge_personal_meeting_types.sql`)

Input: personal rows (`owner_user_id` set) that are not merged yet, are not language variants and
have no variants. Personal families with variants are left as they are and reported (production
has none).

1. **Group** by normalised name (lower case, trimmed, inner whitespace collapsed), language,
   sorted durations and default duration.
2. **Signature** within a group: location type and detail, questions (key, type, required,
   normalised English and Spanish label, options; order ignored), reminder settings (offsets and
   channels for invitees and agents), Salesforce settings (every column except keys and update
   stamps), and availability settings (schedule, buffers, notice, window, interval, daily cap).
   Copies with the same group and signature merge into one shared type. **Copies that differ
   are split, never merged into another copy's settings**: each distinct signature becomes its
   own shared type. Larger sets of copies are created first, across all groups, so the most
   used pages keep their slug; a slug already taken by a meeting type gets `-2`, `-3`, ...
   Descriptions, listing, accent colour and name casing are not part of the signature; they come
   from the source copy and differences are reported.
3. **Source copy** of a signature (its settings, questions and Salesforce settings are copied):
   active first, then most bookings, then most recently updated, then lowest id.
4. **Slug**: the slug most copies use (ties: the source copy's), made unique among shared types
   of that language with `-2`, `-3`.
5. **Create** the shared type (active; `import_source` null; `merge_key` = group and signature),
   copy questions and Salesforce settings, then **assign** each copy's owner: `is_active` = the
   copy was active, `import_ready` = the copy was active in Calendly (`import_meta.active`). A
   person with two copies in one signature gets one assignment (on if either copy was on).
6. **Mark** each copy: `merged_into_event_type_id`, `merged_at`, `is_active = false`, and log it
   in `event_type_merges` with its previous `is_active`.

The migration is idempotent: it only reads unmerged rows, and a re-run (or a copy created later)
reuses the shared type with the same `merge_key`. It never updates or inserts `app.bookings`
rows. It sets `lock_timeout` before changing `app.event_types`.

Result: exactly the pages bookable today stay bookable (three in production), now as shared
types; every other assignment waits for the Calendly cutover, as the copies did.

## Old rows and existing bookings

- Bookings keep their `event_type_id`. Reminders, jobs, Salesforce, webhooks, host swap and
  no-shows of a booking on a merged row read that row's settings as before (the row and its
  questions and Salesforce settings are not deleted).
- The invitee manage page and booking emails link "book again" and allow rescheduling through
  the row the copy was merged into, for the booking's host. A reschedule creates the new
  booking on the shared type.
- Home-page routing and the default personal page use shared assignments too.

## Engine

`LoadedEventType` gains `fixedHostUserId`. For a shared type it is the assigned person; for a team
type booked through `/{team}/{person}` it is that member. The pool is that one person (a shared
type behaves as an individual page; a pinned team type is restricted to the member, keeping the
member's weight, tier and daily cap). Manage flows derive the person from the booking's primary
host. Everything else (slots, buffers, caps, reminders, Outlook, Salesforce lead job, emails,
Slack, webhooks, host swap, no-shows, phone location and required phone) runs unchanged on the
loaded row.

## REST API and MCP

- Event type summaries report a meeting type with `owner.kind = "shared"`, `owner.id` and `owner.slug` null and `url`
  null (each person has their own address). Merged personal pages are left out of lists and stay readable by id.
- Scheduling a booking or listing open times on a meeting type needs `hostUserId`, an assigned person (400 without it,
  404 when that person's assignment is off or missing).

## Known limits

- A booking made through `/{team}/{person}` is not marked as pinned. When the invitee reschedules it, round-robin runs
  again and prefers the original host, as for any team booking.
- There is no screen to re-point a merged page to another meeting type (for consolidating split groups later); it is
  one `update app.event_types set merged_into_event_type_id = ...` per page.

## Calendly cutover

Merged rows are excluded from the per-page cutover. Going live for a person or for everyone also
turns on that person's assignments with `import_ready`; pausing turns them off. The import page
counts assignments for people.

## Admin and rep UI (internal, English)

- **Booking pages** list: a "Meeting types" section shows each shared type once, with the number
  and names of the people assigned. Merged personal rows are hidden. The editor of a shared type
  has a **People** section: add a person, turn an assignment on or off, remove it, copy each
  person's link. Every change calls `writeAudit()` in the same transaction
  (`event_type.assign`, `event_type.assignment_on`, `event_type.assignment_off`,
  `event_type.unassign`).
- **New booking page**: owner "Shared meeting type (assign people after creating)".
- A rep sees "Your meeting types": their assigned types, read-only, with their own link to copy.
- Team pages and search show the new top-level addresses.

## Rollout

1. Deploy code and both migrations together (the merge runs once, in seconds).
2. Check Admin > Booking pages: shared types, people, and the three live links.
3. Run the cutover as planned; it now turns on assignments.

## Rollback

Code rollback alone is not enough after the merge (old code cannot read shared rows). To undo
the data change before rolling the code back:

```sql
begin;
update app.event_types e set is_active = m.was_active, merged_into_event_type_id = null, merged_at = null
from app.event_type_merges m where m.old_event_type_id = e.id;
-- Bookings made on shared types after the merge stay; reassign or keep the shared rows.
update app.event_types set is_active = false where owner_user_id is null and team_id is null;
commit;
```

The schema migration is additive and can stay.
