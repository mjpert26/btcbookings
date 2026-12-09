-- Archived teams and booking pages.
--
-- 1. app.teams and app.event_types get archived_at and archived_by. Admins archive and restore
--    from the internal UI (audited as team.archive / team.restore and event_type.archive /
--    event_type.restore). Nothing is deleted; existing rows are not changed.
-- 2. An archived booking page is never bookable: archiving turns it off, and
--    event_types_archived_check keeps it off until it is restored. Public queries already
--    require is_active, so they need no change for event types. Every existing row has
--    archived_at null, so the constraint validates without touching data.
-- 3. An archived team's public pages are not found (findOwner() in src/server/booking/load.ts).
--    Existing bookings keep their reminders and cancel and reschedule links.
-- 4. Only global admins may change a team's archive columns: app.guard_team_admin_columns()
--    lists them alongside the other admin-only columns.
--
-- Additive for code deployed before this migration, which never sets archived_at.

set local lock_timeout = '3s';

alter table app.teams
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references app.users (id) on delete set null;

alter table app.event_types
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references app.users (id) on delete set null;

alter table app.event_types drop constraint if exists event_types_archived_check;
alter table app.event_types add constraint event_types_archived_check
  check (archived_at is null or not is_active);

create or replace function app.guard_team_admin_columns() returns trigger
language plpgsql security invoker set search_path = app, pg_temp as $$
begin
  if current_user = 'app_user' and not app.is_admin() and (
       new.membership_source is distinct from old.membership_source
    or new.removal_policy is distinct from old.removal_policy
    or new.mass_removal_threshold_pct is distinct from old.mass_removal_threshold_pct
    or new.mass_removal_approved_until is distinct from old.mass_removal_approved_until
    or new.last_synced_at is distinct from old.last_synced_at
    or new.sync_health is distinct from old.sync_health
    or new.slug is distinct from old.slug
    or new.archived_at is distinct from old.archived_at
    or new.archived_by is distinct from old.archived_by
  ) then
    raise exception 'only admins can change sync, safety-rail, slug or archive settings' using errcode = '42501';
  end if;
  return new;
end
$$;
