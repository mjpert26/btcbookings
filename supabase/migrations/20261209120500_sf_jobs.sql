-- Launch APIs: the Salesforce job lane (spec section 7).
--
-- 1. app.sf_jobs: a security-invoker view over the five job kinds the Salesforce lane runs, for
--    Admin > Salesforce jobs and the Admin overview. The policies of app.jobs apply (admins).
-- 2. app.retry_sf_job(job, extra_attempts default null): admin retry of one dead or failed job.
--    sf_lead_create goes through app.retry_sf_lead_job (its rules and refusals). Refusals with
--    SQLSTATE 55000: an owner sync for a booking that is not live; a rep no-show Task create
--    for a record that was cleared; a rep no-show check whose check row is no longer pending or
--    error (an error row is set back to pending). A null extra_attempts gives 12 attempts to
--    rep_no_show_check and 8 to the other kinds.
-- 3. app.retry_sf_jobs(kind, from, to, extra_attempts default null): admin bulk retry of up to
--    500 dead jobs of one kind created in [from, to), through app.retry_sf_job and its refusals.
--    Returns the retried and refused counts.
-- 4. app.circuit_breakers: state of the n8n circuit breakers. Row-level security on and no
--    app_user grants: only the service connection reads and writes it.

create or replace view app.sf_jobs as
  select j.id, j.kind, j.booking_id, j.status, j.attempts, j.max_attempts, j.run_at, j.last_error,
         j.payload, j.result, j.created_at, j.updated_at, b.sf_lead_id, b.sf_lead_status, b.event_type_id
  from app.jobs j
  left join app.bookings b on b.id = j.booking_id
  where j.kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task');
alter view app.sf_jobs set (security_invoker = true);
grant select on app.sf_jobs to app_user;

create or replace function app.retry_sf_job(p_job uuid, p_extra_attempts int default null)
returns table (
  id uuid,
  kind text,
  booking_id uuid,
  status app.job_status,
  attempts int,
  max_attempts int,
  prev_status app.job_status
)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  j app.jobs%rowtype;
  c app.rep_no_show_checks%rowtype;
  v_extra int;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry Salesforce jobs' using errcode = '42501';
  end if;
  if p_extra_attempts is not null and (p_extra_attempts < 1 or p_extra_attempts > 50) then
    raise exception 'p_extra_attempts must be between 1 and 50' using errcode = '22023';
  end if;

  select * into j from app.jobs x
  where x.id = p_job
    and x.kind in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task')
  for update;
  if not found then
    raise exception 'job not found' using errcode = 'P0002';
  end if;

  if j.kind = 'sf_lead_create' then
    perform app.retry_sf_lead_job(p_job, coalesce(p_extra_attempts, 8));
    return query
      select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts, j.status
      from app.jobs x where x.id = p_job;
    return;
  end if;

  if j.status not in ('dead', 'failed') then
    raise exception 'job is %, only dead or failed jobs can be retried', j.status using errcode = '55000';
  end if;

  if j.kind = 'sf_lead_owner_sync' and not exists (
    select 1 from app.bookings b where b.id = j.booking_id and b.status in ('confirmed', 'flagged')
  ) then
    raise exception 'the booking is no longer live; use Re-sync Salesforce owner on a live booking' using errcode = '55000';
  end if;

  if j.kind = 'sf_rep_no_show_task' and j.payload ->> 'action' = 'create' and exists (
    select 1 from app.booking_no_shows n
    where n.id = app.try_uuid(j.payload ->> 'noShowId') and n.undone_at is not null
  ) then
    raise exception 'the rep no-show was cleared, so its Task is not created' using errcode = '55000';
  end if;

  if j.kind = 'rep_no_show_check' then
    select * into c from app.rep_no_show_checks rc
    where rc.booking_id = app.try_uuid(j.payload ->> 'bookingId')
      and rc.attempt::text = j.payload ->> 'attempt'
    for update;
    if not found or c.outcome not in ('pending', 'error') then
      raise exception 'this rep no-show check was already decided' using errcode = '55000';
    end if;
    if c.outcome = 'error' then
      update app.rep_no_show_checks rc set outcome = 'pending', reason = null, checked_at = null
      where rc.id = c.id;
    end if;
  end if;

  v_extra := coalesce(p_extra_attempts, case when j.kind = 'rep_no_show_check' then 12 else 8 end);
  -- Attempt history stays in app.job_attempts; the counter is kept and the ceiling raised.
  update app.jobs x set
    status = 'pending',
    run_at = now(),
    locked_until = null,
    max_attempts = j.attempts + v_extra
  where x.id = p_job;

  return query
    select x.id, x.kind, x.booking_id, x.status, x.attempts, x.max_attempts, j.status
    from app.jobs x where x.id = p_job;
end
$$;
revoke all on function app.retry_sf_job(uuid, int) from public;
grant execute on function app.retry_sf_job(uuid, int) to app_user;

create or replace function app.retry_sf_jobs(p_kind text, p_from timestamptz, p_to timestamptz, p_extra_attempts int default null)
returns table (retried int, refused int)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  r record;
  v_retried int := 0;
  v_refused int := 0;
begin
  if not app.is_admin() then
    raise exception 'only admins can retry Salesforce jobs' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('sf_lead_create', 'sf_lead_owner_sync', 'rep_no_show_check', 'rep_no_show_followup', 'sf_rep_no_show_task') then
    raise exception 'unknown Salesforce job kind' using errcode = '22023';
  end if;
  if p_from is null or p_to is null or p_from >= p_to then
    raise exception 'the range must have a start before its end' using errcode = '22023';
  end if;

  for r in
    select x.id from app.jobs x
    where x.kind = p_kind and x.status = 'dead' and x.created_at >= p_from and x.created_at < p_to
    order by x.created_at, x.id
    limit 500
  loop
    begin
      perform app.retry_sf_job(r.id, p_extra_attempts);
      v_retried := v_retried + 1;
    exception
      when sqlstate '55000' or sqlstate 'BTC01' or sqlstate 'P0002' then
        v_refused := v_refused + 1;
    end;
  end loop;

  return query select v_retried, v_refused;
end
$$;
revoke all on function app.retry_sf_jobs(text, timestamptz, timestamptz, int) from public;
grant execute on function app.retry_sf_jobs(text, timestamptz, timestamptz, int) to app_user;

create table if not exists app.circuit_breakers (
  name text primary key check (name in ('n8n_lead_create', 'n8n_lead_actions')),
  consecutive_failures int not null default 0 check (consecutive_failures >= 0),
  open_until timestamptz,
  updated_at timestamptz not null default now()
);
alter table app.circuit_breakers enable row level security;
-- No app_user grants: the Salesforce lane and the Admin overview read it on the service connection.
revoke all on app.circuit_breakers from app_user;
