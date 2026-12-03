-- FB-04: all-day Outlook events in app.busy_blocks run from local midnight on their first date
-- to local midnight after their last date, in the owner's zone (app.users.timezone), which is
-- the zone the slot engine uses for the host. The Graph sync now stores them that way
-- (parseEvent in src/server/graph/busy.ts). Rows cached earlier hold the event's dates at UTC
-- midnight, or for older rows midnight in the event's own zone converted to UTC; this
-- recomputes start_at and end_at of every is_all_day row with the rule the code uses
-- (allDayDateIn and allDayBoundary in src/server/scheduling/slots.ts):
--
--   1. The date a boundary stands for: when the boundary is at local midnight in the owner's
--      zone, that local date; otherwise the date of the nearest UTC midnight.
--   2. The new boundary is local midnight on that date in the owner's zone. When midnight does
--      not exist that day it is the transition instant; when it occurs twice, the earlier one.
--   3. An owner zone that PostgreSQL does not know is replaced by UTC.
--   4. The zone names CET, MET, EET and WET are replaced by their tzdata link targets
--      (Europe/Brussels, Europe/Brussels, Europe/Athens and Europe/Lisbon). In "at time zone"
--      PostgreSQL reads these names as fixed-offset abbreviations (CET is always UTC+1), while
--      Luxon, and so the code, reads them as zones with summer time.
--
-- A recomputed row is at local midnight in the owner's zone, so running this again changes
-- nothing (rows whose values do not change are not updated).

create or replace function pg_temp.all_day_boundary(ts timestamptz, zone text) returns timestamptz
language sql stable
as $$
  with dated as (
    select case
      when (ts at time zone zone)::time = time '00:00' then (ts at time zone zone)::date
      else ((ts + interval '12 hours') at time zone 'UTC')::date
    end as d
  ),
  midnight as (
    -- PostgreSQL reads a local time in a gap with the offset before the transition (which
    -- gives the transition instant) and an ambiguous one as the later instant.
    select (dated.d::timestamp at time zone zone) as later from dated
  ),
  offsets as (
    select later,
           (later at time zone zone) - (later at time zone 'UTC') as off_at,
           ((later - interval '6 hours') at time zone zone) - ((later - interval '6 hours') at time zone 'UTC') as off_before
    from midnight
  )
  -- The earlier instant of an ambiguous midnight, as localToInstant chooses it.
  select case
    when later + (off_at - off_before) < later
     and ((later + (off_at - off_before)) at time zone zone)
         - ((later + (off_at - off_before)) at time zone 'UTC') = off_before
    then later + (off_at - off_before)
    else later
  end
  from offsets
$$;

with owner_zone as (
  select u.id as user_id,
         case
           when upper(u.timezone) in ('CET', 'MET') then 'Europe/Brussels'
           when upper(u.timezone) = 'EET' then 'Europe/Athens'
           when upper(u.timezone) = 'WET' then 'Europe/Lisbon'
           when exists (select 1 from pg_timezone_names z where lower(z.name) = lower(u.timezone)) then u.timezone
           else 'UTC'
         end as zone
  from app.users u
  where u.id in (select user_id from app.busy_blocks where is_all_day)
),
anchored as (
  select b.id,
         pg_temp.all_day_boundary(b.start_at, z.zone) as start_at,
         pg_temp.all_day_boundary(b.end_at, z.zone) as end_at
  from app.busy_blocks b
  join owner_zone z on z.user_id = b.user_id
  where b.is_all_day
)
update app.busy_blocks b
set start_at = a.start_at, end_at = a.end_at
from anchored a
where b.id = a.id
  and a.end_at > a.start_at
  and (b.start_at <> a.start_at or b.end_at <> a.end_at);

drop function pg_temp.all_day_boundary(timestamptz, text);
