-- Launch APIs: Salesforce Lead link, per-page owner sync setting, Salesforce user overrides.
--
-- 1. app.bookings.sf_lead_id_requested: the Lead Id an admin's API booking supplied
--    (salesforceLeadId), stored as 18 characters with the 00Q prefix. It is never copied into
--    sf_lead_id at insert: sf_lead_id is only set from a Lead Create answer, so older code and
--    the owner sync see a booking whose Lead is not confirmed yet.
-- 2. app.bookings.sf_lead_matched_by: how Lead Create found the Lead (lead_id, email, created).
-- 3. Partial indexes for the lookup by Lead Id. In production they are built by hand first with
--    "create index concurrently if not exists" after the columns exist; "if not exists" makes
--    the statements below a no-op then.
-- 4. app.event_type_sf_settings.sync_owner_on_host_change: the per-page setting "Change the
--    Salesforce Lead owner when the host changes" (off by default). The existing admin-only
--    policy and table grants of event_type_sf_settings cover it.
-- 5. app.salesforce_user_links: an admin-set Salesforce User Id per BTC user, for people whose
--    email differs between the two systems. Admin-only for every command.
--
-- Additive: code deployed before this migration (1958095, 9dbd167) keeps working.

set local lock_timeout = '3s';

alter table app.bookings
  add column if not exists sf_lead_id_requested text,
  add column if not exists sf_lead_matched_by text;

alter table app.bookings drop constraint if exists bookings_sf_lead_id_requested_check;
alter table app.bookings
  add constraint bookings_sf_lead_id_requested_check
  check (sf_lead_id_requested is null or sf_lead_id_requested ~ '^00Q[A-Za-z0-9]{15}$') not valid;
alter table app.bookings validate constraint bookings_sf_lead_id_requested_check;

alter table app.bookings drop constraint if exists bookings_sf_lead_matched_by_check;
alter table app.bookings
  add constraint bookings_sf_lead_matched_by_check
  check (sf_lead_matched_by is null or sf_lead_matched_by in ('lead_id', 'email', 'created')) not valid;
alter table app.bookings validate constraint bookings_sf_lead_matched_by_check;

grant select (sf_lead_id_requested, sf_lead_matched_by) on app.bookings to app_user;

create index if not exists bookings_sf_lead_id_idx on app.bookings (sf_lead_id) where sf_lead_id is not null;
create index if not exists bookings_sf_lead_id_requested_idx on app.bookings (sf_lead_id_requested)
  where sf_lead_id_requested is not null;

alter table app.event_type_sf_settings
  add column if not exists sync_owner_on_host_change boolean not null default false;

create table if not exists app.salesforce_user_links (
  user_id uuid primary key references app.users (id) on delete cascade,
  sf_user_id text not null check (sf_user_id ~ '^005[A-Za-z0-9]{15}$'),
  set_by uuid references app.users (id) on delete set null,
  set_at timestamptz not null default now()
);

alter table app.salesforce_user_links enable row level security;
grant select, insert, update, delete on app.salesforce_user_links to app_user;
drop policy if exists salesforce_user_links_admin on app.salesforce_user_links;
create policy salesforce_user_links_admin on app.salesforce_user_links for all to app_user
  using (app.is_admin()) with check (app.is_admin());
