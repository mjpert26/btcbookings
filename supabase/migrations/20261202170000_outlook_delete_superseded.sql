-- Outlook removals that no longer apply (launch review follow-up to FB-08).
--
-- A graph_event_delete job removes a host's Outlook event after the host left a booking (it
-- was cancelled or rescheduled, or the host was reassigned or removed). When a round-robin
-- booking later returns to the same host, the new Outlook upsert can adopt the host's old
-- tagged event, so a delete that died earlier (or is still retrying) would now remove the
-- live event and send the invitee a cancellation.
--
-- 1. app.outlook_delete_superseded(p_booking_id, p_user_id): true when the booking is live
--    (confirmed or flagged) and the user is an active host of it. Such a delete is skipped
--    by the job handler (src/server/graph/jobs.ts) and left out of the Admin overview.
-- 2. app.booking_outlook_delete_failures(): leaves out removals that are superseded, so the
--    booking page no longer offers "Retry Outlook change" next to an active host.
-- 3. app.retry_dead_job(): refuses to retry a superseded removal (SQLSTATE 55000).
--
-- Additive: one new function and two replaced function bodies with unchanged signatures, so
-- the code deployed before this migration keeps working. No tables or RLS changes.

create or replace function app.outlook_delete_superseded(p_booking_id uuid, p_user_id uuid) returns boolean
language sql stable set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    join app.booking_hosts bh on bh.booking_id = b.id
    where b.id = p_booking_id and b.status in ('confirmed', 'flagged')
      and bh.user_id = p_user_id and bh.active
  )
$$;

revoke all on function app.outlook_delete_superseded(uuid, uuid) from public;
grant execute on function app.outlook_delete_superseded(uuid, uuid) to app_user;

create or replace function app.booking_outlook_delete_failures(p_booking_id uuid)
returns table (id uuid, user_id uuid, last_error text, updated_at timestamptz)
language sql stable security definer set search_path = app, pg_temp as $$
  select x.id, x.user_id, x.last_error, x.updated_at
  from (
    select distinct on (j.payload ->> 'userId')
           j.id, app.try_uuid(j.payload ->> 'userId') as user_id, j.status, j.last_error, j.updated_at
    from app.jobs j
    where j.kind = 'graph_event_delete' and j.booking_id = p_booking_id
    order by j.payload ->> 'userId', j.created_at desc, j.id desc
  ) x
  where x.status = 'dead' and x.user_id is not null and app.can_read_booking(p_booking_id)
    and not app.outlook_delete_superseded(p_booking_id, x.user_id)
$$;

revoke all on function app.booking_outlook_delete_failures(uuid) from public;
grant execute on function app.booking_outlook_delete_failures(uuid) to app_user;

create or replace function app.retry_dead_job(p_job_id uuid, p_extra_attempts int)
returns table (
  id uuid,
  kind text,
  booking_id uuid,
  status app.job_status,
  attempts int,
  max_attempts int,
  prev_status app.job_status,
  prev_max_attempts int,
  prev_last_error text
)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  j app.jobs%rowtype;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry jobs' using errcode = '42501';
  end if;
  if p_extra_attempts is null or p_extra_attempts < 1 or p_extra_attempts > 50 then
    raise exception 'p_extra_attempts must be between 1 and 50' using errcode = '22023';
  end if;

  select * into j from app.jobs where app.jobs.id = p_job_id for update;
  if not found then
    raise exception 'job not found' using errcode = 'P0002';
  end if;
  if j.kind not in ('graph_event_upsert', 'graph_event_delete', 'email_send') then
    raise exception 'jobs of kind % cannot be retried here', j.kind using errcode = '22023';
  end if;
  if j.status <> 'dead' then
    raise exception 'job is %, only dead jobs can be retried', j.status using errcode = '55000';
  end if;
  -- Reminders that cancelPendingReminders() ended on purpose (booking cancelled, host removed).
  if j.kind = 'email_send' and j.last_error in ('booking cancelled', 'host removed') then
    raise exception 'this reminder was cancelled with its booking' using errcode = '55000';
  end if;
  -- The host is on the live booking again; the delete would remove the current event.
  if j.kind = 'graph_event_delete' and app.outlook_delete_superseded(j.booking_id, app.try_uuid(j.payload ->> 'userId')) then
    raise exception 'this Outlook removal no longer applies: the host is on the booking again' using errcode = '55000';
  end if;

  -- Attempt history stays in app.job_attempts; the counter is kept and the ceiling raised.
  update app.jobs set
    status = 'pending',
    run_at = now(),
    locked_until = null,
    max_attempts = j.attempts + p_extra_attempts
  where app.jobs.id = p_job_id;

  return query
    select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts,
           j.status, j.max_attempts, j.last_error
    from app.jobs x where x.id = p_job_id;
end
$$;

revoke all on function app.retry_dead_job(uuid, int) from public;
grant execute on function app.retry_dead_job(uuid, int) to app_user;
