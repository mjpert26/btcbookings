-- Launch APIs: host swap.
--
-- 1. app.booking_hosts.assigned_at: when the host got the booking. New rows default to now();
--    rows that existed before this migration stay null, read as "assigned when the booking was
--    created".
-- 2. app.booking_hosts.assignment: 'swap' or 'swap_forced' for a manual host change (null for
--    every other assignment). Reschedules keep swapped hosts (spec 2.8); the rep no-show check
--    never charges a host who got the booking by a forced swap (spec 6.3).
-- 3. app.swap_host_role(actor, booking, to): 'admin', 'team_admin' or null. Service connection
--    only: execute is not granted to app_user.
-- 4. app.can_swap_booking_host(booking, to) for the signed-in user, and
--    app.can_swap_booking_host(booking) for "some target is possible" (the booking page button).
-- 5. app.outlook_delete_superseded(booking, user, role): a role-aware overload. A delete whose
--    payload names role 'primary' is skipped only when the user is again an active primary. The
--    2-argument function is unchanged; a null role behaves like it.
-- 6. app.retry_dead_job() and app.booking_outlook_delete_failures() use the role from the job
--    payload when there is one.
-- 7. audit_log_select: entries with entity type booking_swap (forced swap reasons and owner
--    override reasons) are readable by admins only, not by managers.
--
-- Additive for 1958095 and 9dbd167: new nullable columns, new functions, unchanged signatures.

set local lock_timeout = '3s';

alter table app.booking_hosts add column if not exists assigned_at timestamptz;
alter table app.booking_hosts alter column assigned_at set default now();
alter table app.booking_hosts add column if not exists assignment text;
alter table app.booking_hosts drop constraint if exists booking_hosts_assignment_check;
alter table app.booking_hosts
  add constraint booking_hosts_assignment_check check (assignment is null or assignment in ('swap', 'swap_forced')) not valid;
alter table app.booking_hosts validate constraint booking_hosts_assignment_check;

-- ---------------------------------------------------------------------------
-- Permission
-- ---------------------------------------------------------------------------
create or replace function app.swap_host_role(p_actor uuid, p_booking uuid, p_to uuid) returns text
language sql stable security definer set search_path = app, pg_temp as $$
  select case
    when p_actor is null or p_booking is null or p_to is null then null
    when not exists (select 1 from app.bookings b where b.id = p_booking and b.import_source is null) then null
    when not exists (select 1 from app.users t where t.id = p_to and t.is_active) then null
    when exists (select 1 from app.users a where a.id = p_actor and a.role = 'admin' and a.is_active) then 'admin'
    when exists (
      select 1
      from app.bookings b
      join app.event_types et on et.id = b.event_type_id
      left join app.event_types pet on pet.id = et.parent_event_type_id
      join app.users a on a.id = p_actor and a.is_active
      join app.team_admins ta on ta.team_id = coalesce(et.team_id, pet.team_id) and ta.user_id = p_actor
      join app.team_members tm on tm.team_id = ta.team_id and tm.user_id = p_to and tm.status = 'active'
      where b.id = p_booking
    ) then 'team_admin'
    else null
  end
$$;
revoke all on function app.swap_host_role(uuid, uuid, uuid) from public;
revoke all on function app.swap_host_role(uuid, uuid, uuid) from app_user;

create or replace function app.can_swap_booking_host(p_booking uuid, p_to uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select app.current_user_id() is not null
     and app.swap_host_role(app.current_user_id(), p_booking, p_to) is not null
$$;
revoke all on function app.can_swap_booking_host(uuid, uuid) from public;
grant execute on function app.can_swap_booking_host(uuid, uuid) to app_user;

-- True when the signed-in user could swap some host on this booking: an active admin, or a
-- team admin (team_admins row, not app.is_team_admin()) of the page's team. The booking is
-- not imported. State checks (live, not started) are the caller's.
create or replace function app.can_swap_booking_host(p_booking uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    join app.event_types et on et.id = b.event_type_id
    left join app.event_types pet on pet.id = et.parent_event_type_id
    join app.users a on a.id = app.current_user_id() and a.is_active
    where b.id = p_booking and b.import_source is null
      and (
        a.role = 'admin'
        or exists (
          select 1 from app.team_admins ta
          where ta.team_id = coalesce(et.team_id, pet.team_id) and ta.user_id = a.id
        )
      )
  )
$$;
revoke all on function app.can_swap_booking_host(uuid) from public;
grant execute on function app.can_swap_booking_host(uuid) to app_user;

-- ---------------------------------------------------------------------------
-- Role-aware Outlook delete check
-- ---------------------------------------------------------------------------
create or replace function app.outlook_delete_superseded(p_booking_id uuid, p_user_id uuid, p_role text) returns boolean
language sql stable set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    join app.booking_hosts bh on bh.booking_id = b.id
    where b.id = p_booking_id and b.status in ('confirmed', 'flagged')
      and bh.user_id = p_user_id and bh.active
      and (p_role is null or bh.role::text = p_role)
  )
$$;
revoke all on function app.outlook_delete_superseded(uuid, uuid, text) from public;
grant execute on function app.outlook_delete_superseded(uuid, uuid, text) to app_user;

create or replace function app.booking_outlook_delete_failures(p_booking_id uuid)
returns table (id uuid, user_id uuid, last_error text, updated_at timestamptz)
language sql stable security definer set search_path = app, pg_temp as $$
  select x.id, x.user_id, x.last_error, x.updated_at
  from (
    select distinct on (j.payload ->> 'userId')
           j.id, app.try_uuid(j.payload ->> 'userId') as user_id, j.payload ->> 'role' as role,
           j.status, j.last_error, j.updated_at
    from app.jobs j
    where j.kind = 'graph_event_delete' and j.booking_id = p_booking_id
    order by j.payload ->> 'userId', j.created_at desc, j.id desc
  ) x
  where x.status = 'dead' and x.user_id is not null and app.can_read_booking(p_booking_id)
    and not app.outlook_delete_superseded(p_booking_id, x.user_id, x.role)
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
  -- The host is on the live booking again (in the same role, when the payload names one); the
  -- delete would remove the current event.
  if j.kind = 'graph_event_delete'
     and app.outlook_delete_superseded(j.booking_id, app.try_uuid(j.payload ->> 'userId'), j.payload ->> 'role') then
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

-- ---------------------------------------------------------------------------
-- Audit: booking_swap entries are admin-only
-- ---------------------------------------------------------------------------
alter policy audit_log_select on app.audit_log
  using (app.is_manager() and (entity_type is distinct from 'booking_swap' or app.is_admin()));
