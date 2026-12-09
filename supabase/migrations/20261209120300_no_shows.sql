-- Launch APIs: merchant and rep no-shows (spec section 6).
--
-- 1. app.rep_no_show_checks: one row per rep no-show evaluation of a booking. Readable by
--    managers and admins; written only by the service connection (the checker).
-- 2. app.booking_no_shows: one row per mark, history kept by undone_at. Rows in 'record' mode
--    are visible to managers and admins only (select policy), so the charged rep, page owners
--    and team admins never see them in any query. sf_task_id is not selectable by app_user.
--    No insert, update or delete grants: users change rows through the functions below.
-- 3. Functions for user actions (SECURITY DEFINER, search_path pinned, execute granted to
--    app_user). Every function that changes booking_no_shows first locks the booking row, so it
--    serializes with the checker's recording transaction, which takes the same lock.
--      app.can_mark_merchant_no_show(booking)
--      app.mark_merchant_no_show(booking, note, source) -> (id, created)
--      app.undo_merchant_no_show(booking, reason) -> id
--      app.clear_rep_no_show(booking, reason) -> (no_show_id, mode, task_job_id)
--      app.keep_rep_no_show(booking, note) -> (no_show_id, mode)
--    Refusals use these SQLSTATEs (src/server/no-shows/sql-errors.ts):
--      P0002 booking not found or not readable   BTC20 not allowed for this caller
--      BTC21 the meeting has not started          BTC22 the booking is not live
--      BTC23 nothing to undo, clear or keep       BTC24 refused while signed in as someone
--      BTC25 imported booking                     42501 admins only
--      22023 invalid argument (reason, note, source)
-- 4. A webhook trigger: booking.no_show / booking.no_show_removed for merchant rows, and
--    booking.rep_no_show / booking.rep_no_show_cleared for rep rows in 'notify' mode. It calls
--    the 4-argument app.enqueue_booking_webhook (migration 20261209120400) with the row id.
-- 5. bookings_end_check_idx for the rep no-show sweep. In production it is built by hand first
--    with "create index concurrently if not exists".

set local lock_timeout = '3s';

create index if not exists bookings_end_check_idx on app.bookings (end_at)
  where import_source is null and status in ('confirmed', 'flagged', 'cancelled');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists app.rep_no_show_checks (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references app.bookings (id) on delete cascade,
  attempt smallint not null check (attempt >= 1),
  due_at timestamptz not null,
  checked_at timestamptz,
  rep_user_id uuid references app.users (id) on delete set null,
  mode text check (mode in ('off', 'record', 'notify')),
  outcome text not null default 'pending'
    check (outcome in ('pending', 'held', 'rep_no_show', 'merchant_no_show', 'not_evaluated', 'error')),
  reason text check (char_length(reason) <= 100),
  evidence jsonb not null default '{}'::jsonb check (jsonb_typeof(evidence) = 'object'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (booking_id, attempt)
);
create index if not exists rep_no_show_checks_checked_idx on app.rep_no_show_checks (checked_at) where checked_at is not null;
drop trigger if exists rep_no_show_checks_touch on app.rep_no_show_checks;
create trigger rep_no_show_checks_touch before update on app.rep_no_show_checks
  for each row execute function app.touch_updated_at();

create table if not exists app.booking_no_shows (
  id uuid primary key default gen_random_uuid(),
  booking_id uuid not null references app.bookings (id) on delete cascade,
  kind text not null check (kind in ('merchant', 'rep')),
  -- Rep rows: the rep the record counts against. Users are deactivated, never deleted.
  user_id uuid references app.users (id) on delete restrict,
  marked_by uuid references app.users (id) on delete set null,
  marked_by_role text not null check (marked_by_role in ('host', 'admin', 'system')),
  source text not null check (source in ('web', 'api', 'mcp', 'system')),
  mode text check (mode in ('record', 'notify')),
  note text check (char_length(note) <= 500),
  check_id uuid references app.rep_no_show_checks (id) on delete set null,
  sf_task_id text check (sf_task_id ~ '^00T[A-Za-z0-9]{15}$'),
  disputed_at timestamptz,
  disputed_by uuid references app.users (id) on delete set null,
  dispute_closed_at timestamptz,
  dispute_closed_by uuid references app.users (id) on delete set null,
  created_at timestamptz not null default now(),
  undone_at timestamptz,
  undone_by uuid references app.users (id) on delete set null,
  undone_by_role text check (undone_by_role in ('host', 'admin', 'system')),
  undo_reason text check (char_length(undo_reason) <= 500),
  constraint booking_no_shows_rep_user check ((kind = 'rep') = (user_id is not null)),
  constraint booking_no_shows_rep_mode check ((kind = 'rep') = (mode is not null)),
  constraint booking_no_shows_merchant_note check (kind = 'merchant' or note is null),
  constraint booking_no_shows_rep_dispute check (kind = 'rep' or (disputed_at is null and dispute_closed_at is null)),
  constraint booking_no_shows_undo check ((undone_at is null) = (undone_by_role is null))
);
-- At most one active row per kind, and at most one rep row per booking ever.
create unique index if not exists booking_no_shows_active_idx on app.booking_no_shows (booking_id, kind) where undone_at is null;
create unique index if not exists booking_no_shows_one_rep_idx on app.booking_no_shows (booking_id) where kind = 'rep';
create index if not exists booking_no_shows_rep_user_idx on app.booking_no_shows (user_id, created_at)
  where kind = 'rep' and undone_at is null;

-- ---------------------------------------------------------------------------
-- Row-level security and grants
-- ---------------------------------------------------------------------------
alter table app.rep_no_show_checks enable row level security;
alter table app.booking_no_shows enable row level security;

grant select on app.rep_no_show_checks to app_user;
drop policy if exists rep_no_show_checks_select on app.rep_no_show_checks;
create policy rep_no_show_checks_select on app.rep_no_show_checks for select to app_user
  using (app.is_manager());

grant select (id, booking_id, kind, user_id, marked_by, marked_by_role, source, mode, note, check_id,
              disputed_at, disputed_by, dispute_closed_at, dispute_closed_by, created_at,
              undone_at, undone_by, undone_by_role, undo_reason)
  on app.booking_no_shows to app_user;
drop policy if exists booking_no_shows_select on app.booking_no_shows;
create policy booking_no_shows_select on app.booking_no_shows for select to app_user
  using (app.can_read_booking(booking_id) and (kind = 'merchant' or mode = 'notify' or app.is_manager()));

-- ---------------------------------------------------------------------------
-- Merchant no-show
-- ---------------------------------------------------------------------------
create or replace function app.can_mark_merchant_no_show(p_booking uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1
    from app.bookings b
    where b.id = p_booking
      and b.status in ('confirmed', 'flagged')
      and b.import_source is null
      and b.start_at <= now()
      and (
        app.is_admin()
        or (
          now() <= b.end_at + interval '7 days'
          and exists (
            select 1 from app.booking_hosts bh
            join app.users u on u.id = bh.user_id and u.is_active
            where bh.booking_id = b.id and bh.user_id = app.current_user_id()
              and bh.active and bh.reassigned_at is null
          )
        )
      )
  )
$$;
revoke all on function app.can_mark_merchant_no_show(uuid) from public;
grant execute on function app.can_mark_merchant_no_show(uuid) to app_user;

-- Locks the booking and runs the checks shared by mark and undo. Returns the booking row.
create or replace function app.lock_merchant_no_show_booking(p_booking uuid) returns app.bookings
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  b app.bookings%rowtype;
begin
  if app.current_user_id() is null then
    raise exception 'not signed in' using errcode = '42501';
  end if;
  if coalesce(current_setting('app.impersonator_id', true), '') <> '' then
    raise exception 'merchant no-shows cannot be changed while signed in as someone' using errcode = 'BTC24';
  end if;
  select * into b from app.bookings where app.bookings.id = p_booking for update;
  if not found or not app.can_read_booking(p_booking) then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
  if b.import_source is not null then
    raise exception 'imported bookings cannot be marked' using errcode = 'BTC25';
  end if;
  if b.status not in ('confirmed', 'flagged') then
    raise exception 'the booking is not live' using errcode = 'BTC22';
  end if;
  if b.start_at > now() then
    raise exception 'the meeting has not started' using errcode = 'BTC21';
  end if;
  if not app.can_mark_merchant_no_show(p_booking) then
    raise exception 'not allowed to mark this booking' using errcode = 'BTC20';
  end if;
  return b;
end
$$;
revoke all on function app.lock_merchant_no_show_booking(uuid) from public;

create or replace function app.mark_merchant_no_show(p_booking uuid, p_note text, p_source text)
returns table (id uuid, created boolean)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_row app.booking_no_shows%rowtype;
  v_rep app.booking_no_shows%rowtype;
begin
  if p_source is null or p_source not in ('web', 'api', 'mcp') then
    raise exception 'p_source must be web, api or mcp' using errcode = '22023';
  end if;
  if char_length(v_note) > 500 then
    raise exception 'the note can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_merchant_no_show_booking(p_booking);

  select * into v_row from app.booking_no_shows n
  where n.booking_id = p_booking and n.kind = 'merchant' and n.undone_at is null;
  if found then
    return query select v_row.id, false;
    return;
  end if;

  insert into app.booking_no_shows (booking_id, kind, marked_by, marked_by_role, source, note)
  values (p_booking, 'merchant', v_actor, case when app.is_admin() then 'admin' else 'host' end, p_source, v_note)
  returning * into v_row;

  -- An active rep record without an open dispute becomes disputed for admin review. The answer
  -- is the same either way and never names the rep row.
  update app.booking_no_shows r
  set disputed_at = now(), disputed_by = v_actor, dispute_closed_at = null, dispute_closed_by = null
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
    and (r.disputed_at is null or r.dispute_closed_at is not null)
  returning * into v_rep;
  if found then
    -- Admin-only entry (entity type rep_no_show), so the merchant mark's own history entry
    -- does not reveal a record-mode row and the host needs no audit rights on that entity.
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, after, via)
    values (v_actor, 'rep_no_show.dispute', 'rep_no_show', v_rep.id::text,
            jsonb_build_object('bookingId', p_booking, 'merchantNoShowId', v_row.id, 'mode', v_rep.mode), p_source);
  end if;

  return query select v_row.id, true;
end
$$;
revoke all on function app.mark_merchant_no_show(uuid, text, text) from public;
grant execute on function app.mark_merchant_no_show(uuid, text, text) to app_user;

create or replace function app.undo_merchant_no_show(p_booking uuid, p_reason text) returns uuid
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_row app.booking_no_shows%rowtype;
begin
  if char_length(v_reason) > 500 then
    raise exception 'the reason can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_merchant_no_show_booking(p_booking);

  update app.booking_no_shows n
  set undone_at = now(), undone_by = v_actor, undone_by_role = case when app.is_admin() then 'admin' else 'host' end,
      undo_reason = v_reason
  where n.booking_id = p_booking and n.kind = 'merchant' and n.undone_at is null
  returning * into v_row;
  if not found then
    raise exception 'no merchant no-show is marked on this booking' using errcode = 'BTC23';
  end if;

  -- Withdraw the open dispute this mark raised.
  update app.booking_no_shows r
  set dispute_closed_at = now(), dispute_closed_by = v_actor
  where r.booking_id = p_booking and r.kind = 'rep' and r.disputed_at is not null
    and r.dispute_closed_at is null and r.disputed_at >= v_row.created_at;

  return v_row.id;
end
$$;
revoke all on function app.undo_merchant_no_show(uuid, text) from public;
grant execute on function app.undo_merchant_no_show(uuid, text) to app_user;

-- ---------------------------------------------------------------------------
-- Rep no-show: clear and keep (admins)
-- ---------------------------------------------------------------------------
create or replace function app.lock_rep_no_show_booking(p_booking uuid) returns void
language plpgsql security definer set search_path = app, pg_temp as $$
begin
  if not app.is_admin() then
    raise exception 'only admins can clear or keep a rep no-show' using errcode = '42501';
  end if;
  perform 1 from app.bookings where app.bookings.id = p_booking for update;
  if not found then
    raise exception 'booking not found' using errcode = 'P0002';
  end if;
end
$$;
revoke all on function app.lock_rep_no_show_booking(uuid) from public;

create or replace function app.clear_rep_no_show(p_booking uuid, p_reason text)
returns table (no_show_id uuid, mode text, task_job_id uuid)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_reason text := btrim(coalesce(p_reason, ''));
  v_row app.booking_no_shows%rowtype;
  v_job uuid;
begin
  if char_length(v_reason) < 3 or char_length(v_reason) > 500 then
    raise exception 'the reason must be 3 to 500 characters' using errcode = '22023';
  end if;
  perform app.lock_rep_no_show_booking(p_booking);

  update app.booking_no_shows r
  set undone_at = now(), undone_by = v_actor, undone_by_role = 'admin', undo_reason = v_reason,
      dispute_closed_at = case when r.disputed_at is not null and r.dispute_closed_at is null then now() else r.dispute_closed_at end,
      dispute_closed_by = case when r.disputed_at is not null and r.dispute_closed_at is null then v_actor else r.dispute_closed_by end
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
  returning * into v_row;
  if not found then
    raise exception 'no rep no-show is recorded on this booking' using errcode = 'BTC23';
  end if;

  -- Only notify-mode records have a Salesforce Task. The handler waits for an open create job.
  if v_row.mode = 'notify' then
    insert into app.jobs (kind, payload, idempotency_key, booking_id, max_attempts)
    values ('sf_rep_no_show_task',
            jsonb_build_object('bookingId', p_booking, 'noShowId', v_row.id, 'action', 'clear'),
            p_booking::text || ':sf_task:rep_no_show_clear:' || v_row.id::text,
            p_booking,
            8)
    on conflict (kind, idempotency_key) do nothing
    returning app.jobs.id into v_job;
  end if;

  return query select v_row.id, v_row.mode, v_job;
end
$$;
revoke all on function app.clear_rep_no_show(uuid, text) from public;
grant execute on function app.clear_rep_no_show(uuid, text) to app_user;

create or replace function app.keep_rep_no_show(p_booking uuid, p_note text)
returns table (no_show_id uuid, mode text)
language plpgsql security definer set search_path = app, pg_temp as $$
declare
  v_actor uuid := app.current_user_id();
  v_row app.booking_no_shows%rowtype;
begin
  if char_length(btrim(coalesce(p_note, ''))) > 500 then
    raise exception 'the note can be at most 500 characters' using errcode = '22023';
  end if;
  perform app.lock_rep_no_show_booking(p_booking);

  update app.booking_no_shows r
  set dispute_closed_at = now(), dispute_closed_by = v_actor
  where r.booking_id = p_booking and r.kind = 'rep' and r.undone_at is null
    and r.disputed_at is not null and r.dispute_closed_at is null
  returning * into v_row;
  if not found then
    raise exception 'no open dispute on this booking' using errcode = 'BTC23';
  end if;

  return query select v_row.id, v_row.mode;
end
$$;
revoke all on function app.keep_rep_no_show(uuid, text) from public;
grant execute on function app.keep_rep_no_show(uuid, text) to app_user;

-- ---------------------------------------------------------------------------
-- Webhook events
-- ---------------------------------------------------------------------------
create or replace function app.booking_no_shows_webhook_events() returns trigger
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
declare
  v_event text;
begin
  if exists (select 1 from app.bookings b where b.id = new.booking_id and b.import_source is not null) then
    return null;
  end if;
  if tg_op = 'INSERT' then
    v_event := case when new.kind = 'merchant' then 'booking.no_show'
                    when new.mode = 'notify' then 'booking.rep_no_show' end;
  elsif old.undone_at is null and new.undone_at is not null then
    v_event := case when new.kind = 'merchant' then 'booking.no_show_removed'
                    when new.mode = 'notify' then 'booking.rep_no_show_cleared' end;
  end if;
  if v_event is not null then
    perform app.enqueue_booking_webhook(
      new.booking_id,
      v_event,
      new.booking_id::text || ':webhook:' || v_event || ':' || new.id::text,
      jsonb_build_object('noShowId', new.id)
    );
  end if;
  return null;
end;
$$;
revoke all on function app.booking_no_shows_webhook_events() from public;

drop trigger if exists booking_no_shows_webhook_events on app.booking_no_shows;
create trigger booking_no_shows_webhook_events
  after insert or update of undone_at on app.booking_no_shows
  for each row execute function app.booking_no_shows_webhook_events();
