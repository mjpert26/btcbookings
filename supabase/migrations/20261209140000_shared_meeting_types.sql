-- Shared meeting types (docs/superpowers/specs/2026-12-09-shared-meeting-types-design.md).
--
-- 1. A shared meeting type is an event_types row with neither owner_user_id nor team_id. It is
--    defined once (only admins write it) and assigned to people in app.event_type_assignments.
-- 2. Personal pages merged into a shared type keep their row (bookings reference it) and point
--    to the shared type through merged_into_event_type_id. app.event_type_merges logs each merge
--    with the row's previous state, for the report and for rollback.
-- 3. Person and team slugs share one namespace, and reserved words (top-level routes, locale
--    codes) can never be used as a person or team slug. Existing collisions are not changed.

set local lock_timeout = '3s';

-- ---------------------------------------------------------------------------
-- event_types: shared rows and merge columns
-- ---------------------------------------------------------------------------
do $$
declare c record;
begin
  for c in
    select conname from pg_constraint
    where conrelid = 'app.event_types'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) = 'CHECK (((owner_user_id IS NULL) <> (team_id IS NULL)))'
  loop
    execute format('alter table app.event_types drop constraint %I', c.conname);
  end loop;
end
$$;

alter table app.event_types
  add column if not exists merged_into_event_type_id uuid references app.event_types (id) on delete set null,
  add column if not exists merged_at timestamptz,
  add column if not exists merge_key text;

alter table app.event_types drop constraint if exists event_types_single_owner;
alter table app.event_types add constraint event_types_single_owner
  check (owner_user_id is null or team_id is null);
alter table app.event_types drop constraint if exists event_types_merged_check;
alter table app.event_types add constraint event_types_merged_check
  check (merged_into_event_type_id is null or (owner_user_id is not null and not is_active and merged_into_event_type_id <> id));

-- One shared type per slug and language.
create unique index if not exists event_types_shared_slug_lang
  on app.event_types (slug, language) where owner_user_id is null and team_id is null;
create unique index if not exists event_types_shared_merge_key
  on app.event_types (merge_key) where merge_key is not null and owner_user_id is null and team_id is null;
create index if not exists event_types_merged_into_idx
  on app.event_types (merged_into_event_type_id) where merged_into_event_type_id is not null;

-- ---------------------------------------------------------------------------
-- Assignments
-- ---------------------------------------------------------------------------
create table if not exists app.event_type_assignments (
  event_type_id uuid not null references app.event_types (id) on delete cascade,
  user_id uuid not null references app.users (id) on delete cascade,
  is_active boolean not null default true,
  -- The merged copy was active in Calendly: the Calendly cutover turns this assignment on.
  import_ready boolean not null default false,
  created_by uuid references app.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (event_type_id, user_id)
);
create index if not exists event_type_assignments_user_idx on app.event_type_assignments (user_id);

drop trigger if exists event_type_assignments_touch on app.event_type_assignments;
create trigger event_type_assignments_touch before update on app.event_type_assignments
  for each row execute function app.touch_updated_at();

create or replace function app.check_event_type_assignment() returns trigger
language plpgsql security definer set search_path = app, pg_temp as $$
begin
  if not exists (
    select 1 from app.event_types et
    where et.id = new.event_type_id and et.owner_user_id is null and et.team_id is null
  ) then
    raise exception 'only shared meeting types can be assigned to people' using errcode = '23514';
  end if;
  return new;
end
$$;
revoke all on function app.check_event_type_assignment() from public;

drop trigger if exists event_type_assignments_shared_only on app.event_type_assignments;
create trigger event_type_assignments_shared_only before insert or update of event_type_id on app.event_type_assignments
  for each row execute function app.check_event_type_assignment();

alter table app.event_type_assignments enable row level security;
grant select, insert, update, delete on app.event_type_assignments to app_user;
drop policy if exists event_type_assignments_select on app.event_type_assignments;
create policy event_type_assignments_select on app.event_type_assignments for select to app_user
  using (user_id = app.current_user_id() or app.is_manager());
drop policy if exists event_type_assignments_write on app.event_type_assignments;
create policy event_type_assignments_write on app.event_type_assignments for all to app_user
  using (app.is_admin()) with check (app.is_admin());

-- ---------------------------------------------------------------------------
-- Merge log
-- ---------------------------------------------------------------------------
create table if not exists app.event_type_merges (
  old_event_type_id uuid primary key references app.event_types (id) on delete cascade,
  shared_event_type_id uuid not null references app.event_types (id) on delete cascade,
  owner_user_id uuid not null references app.users (id) on delete cascade,
  was_active boolean not null,
  old_slug text not null,
  merge_key text not null,
  merged_at timestamptz not null default now()
);
create index if not exists event_type_merges_shared_idx on app.event_type_merges (shared_event_type_id);
alter table app.event_type_merges enable row level security;
grant select on app.event_type_merges to app_user;
drop policy if exists event_type_merges_select on app.event_type_merges;
create policy event_type_merges_select on app.event_type_merges for select to app_user
  using (app.is_manager());

-- ---------------------------------------------------------------------------
-- Read access: people read the shared types assigned to them
-- ---------------------------------------------------------------------------
create or replace function app.is_assigned_to_event_type(p_event_type_id uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1 from app.event_type_assignments a
    where a.event_type_id = p_event_type_id and a.user_id = app.current_user_id()
  )
$$;
revoke all on function app.is_assigned_to_event_type(uuid) from public;
grant execute on function app.is_assigned_to_event_type(uuid) to app_user;

create or replace function app.can_read_event_type(p_event_type_id uuid) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (
    select 1 from app.event_types et
    where et.id = p_event_type_id
      and (
        et.owner_user_id = app.current_user_id()
        or app.is_manager()
        or (et.team_id is not null and (app.is_team_admin(et.team_id) or app.is_team_member(et.team_id)))
        or (et.owner_user_id is null and et.team_id is null and app.is_assigned_to_event_type(et.id))
      )
  )
$$;

alter policy event_types_select on app.event_types using (
  owner_user_id = app.current_user_id()
  or app.is_manager()
  or (team_id is not null and (app.is_team_admin(team_id) or app.is_team_member(team_id)))
  or (owner_user_id is null and team_id is null and app.is_assigned_to_event_type(id))
);

-- ---------------------------------------------------------------------------
-- One namespace for person and team slugs
-- ---------------------------------------------------------------------------
-- Keep in sync with RESERVED_SLUGS in src/server/auth/slug.ts (a unit test compares them).
create or replace function app.slug_is_reserved(p_slug text) returns boolean
language sql immutable set search_path = app, pg_temp as $$
  select p_slug = any (array[
    '_next', 'about', 'admin', 'api', 'auth', 'availability', 'b', 'book', 'booking', 'bookings',
    'dashboard', 'embed', 'en', 'es', 'event-types', 'favicon', 'favicon-ico', 'health', 'help',
    'icon', 'icon-png', 'login', 'logout', 'manifest', 'mcp', 'not-found', 'oauth', 'public',
    'robots', 'robots-txt', 'settings', 'sitemap', 'sitemap-xml', 'static', 'status', 'support',
    't', 'team', 'teams', 'well-known'
  ]::text[])
$$;
grant execute on function app.slug_is_reserved(text) to app_user;

create or replace function app.check_slug_namespace() returns trigger
language plpgsql security definer set search_path = app, pg_temp as $$
begin
  if tg_op = 'UPDATE' and new.slug is not distinct from old.slug then
    return new;
  end if;
  if app.slug_is_reserved(new.slug) then
    raise exception 'slug_reserved: % is reserved', new.slug using errcode = '23514';
  end if;
  -- Serializes concurrent claims of the same slug across both tables.
  perform pg_advisory_xact_lock(hashtext('slug-namespace:' || new.slug));
  if tg_table_name = 'users' and exists (select 1 from app.teams t where t.slug = new.slug) then
    raise exception 'slug_taken: a team uses %', new.slug using errcode = '23505';
  end if;
  if tg_table_name = 'teams' and exists (select 1 from app.users u where u.slug = new.slug) then
    raise exception 'slug_taken: a person uses %', new.slug using errcode = '23505';
  end if;
  return new;
end
$$;
revoke all on function app.check_slug_namespace() from public;

drop trigger if exists users_slug_namespace on app.users;
create trigger users_slug_namespace before insert or update of slug on app.users
  for each row execute function app.check_slug_namespace();
drop trigger if exists teams_slug_namespace on app.teams;
create trigger teams_slug_namespace before insert or update of slug on app.teams
  for each row execute function app.check_slug_namespace();
