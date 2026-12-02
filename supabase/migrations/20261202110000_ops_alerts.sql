-- Push alerts and failure visibility (CD-H3, FB-08).
--
-- 1. app.alert_state: one row per condition the alerts cron (/api/cron/alerts) has reported,
--    so each condition is posted to the admin Slack channel once. Keys:
--      error:<error_log id>                       a new error log entry
--      job_dead:<job id>:<attempts>               a job that went dead (a retried job that dies
--                                                 again has a higher attempt count)
--      connection_broken:<user id>:<broken_at ms> an Outlook connection that turned broken
--      delta_stale:<user id>                      a healthy connection without a delta sync for
--                                                 over an hour; deleted when the sync recovers
--    Written only by the service connection. Admins may read it.
--
-- 2. calendar_connections.status_changed_at: set by a trigger whenever status changes, so the
--    cron does not report a connection as stale while its first sync after a reconnect is
--    still due. Existing rows keep null (created_at is used instead).
--
-- 3. jobs_dead_updated_idx: dead jobs by the time they died, for the cron and the dead-job
--    counts on the Admin overview.
--
-- 4. app.retry_dead_job(): admin retry of a dead graph_event_upsert, graph_event_delete or
--    email_send job. Like app.retry_sf_lead_job(), the attempt counter is kept and the
--    ceiling raised, because app_user has no grant on max_attempts.
--
-- 5. app.booking_outlook_upsert_job(): the latest Outlook upsert job of a booking for anyone
--    who can read the booking, so the booking page can show a failed Outlook write to its
--    host (app.jobs is readable by admins only).

create table app.alert_state (
  key text primary key check (char_length(key) between 1 and 200),
  category text not null check (category in ('error', 'job_dead', 'connection_broken', 'delta_stale')),
  created_at timestamptz not null default now()
);
create index alert_state_category_idx on app.alert_state (category, created_at);

alter table app.alert_state enable row level security;
grant select on app.alert_state to app_user;
create policy alert_state_select on app.alert_state for select to app_user using (app.is_admin());

alter table app.calendar_connections add column status_changed_at timestamptz;

create or replace function app.calendar_connection_status_changed() returns trigger
language plpgsql set search_path = app, pg_temp as $$
begin
  if tg_op = 'INSERT' or new.status is distinct from old.status then
    new.status_changed_at := now();
  end if;
  return new;
end
$$;

create trigger calendar_connections_status_changed
  before insert or update of status on app.calendar_connections
  for each row execute function app.calendar_connection_status_changed();

create index if not exists jobs_dead_updated_idx on app.jobs (updated_at) where status = 'dead';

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

create or replace function app.booking_outlook_upsert_job(p_booking_id uuid)
returns table (id uuid, status app.job_status, attempts int, max_attempts int, last_error text, updated_at timestamptz)
language sql stable security definer set search_path = app, pg_temp as $$
  select j.id, j.status, j.attempts, j.max_attempts, j.last_error, j.updated_at
  from app.jobs j
  where j.kind = 'graph_event_upsert' and j.booking_id = p_booking_id and app.can_read_booking(p_booking_id)
  order by j.created_at desc, j.id desc
  limit 1
$$;

revoke all on function app.booking_outlook_upsert_job(uuid) from public;
grant execute on function app.booking_outlook_upsert_job(uuid) to app_user;
