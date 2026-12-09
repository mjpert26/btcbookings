-- Where a user's photo_url came from: 'salesforce' (written by the headshot sync,
-- src/server/salesforce/headshots.ts) or 'manual' (set by hand; the sync never overwrites it).
-- Null means unknown; the sync treats it like 'salesforce'.

alter table app.users add column if not exists photo_source text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'users_photo_source_check' and conrelid = 'app.users'::regclass) then
    alter table app.users add constraint users_photo_source_check
      check (photo_source is null or photo_source in ('salesforce', 'manual'));
  end if;
end $$;

-- The photos set before this migration were copied from Salesforce.
update app.users set photo_source = 'salesforce' where photo_url is not null and photo_source is null;

-- Admins run the sync under their own session (row-level security: users_update_self lets
-- admins update any row). Column grants on app.users are explicit, so add the new column.
grant update (photo_source) on app.users to app_user;
