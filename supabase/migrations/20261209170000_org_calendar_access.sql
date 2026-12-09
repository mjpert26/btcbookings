-- Outlook organization connection (docs/outlook-org-connection-admin-steps.md).
--
-- With the OUTLOOK_ORG_CONNECTION switch on, a user without a healthy delegated Outlook
-- connection (app.calendar_connections) is served through the app's own application
-- permission (client credentials), scoped by the Microsoft 365 admin to a group of mailboxes.
--
-- 1. app.org_calendar_access: one row per user that has been probed.
--      status       ok (the app can read and write the mailbox's calendar), denied (Graph
--                   refused: the mailbox is outside the allowed group, or does not exist) or
--                   unknown (never probed or the last probe failed for another reason).
--      checked_at   When the status was last set.
--      last_error   Short error code of the last failed probe or request. Never a token.
--      delta_*      Delta sync state of the org path, kept apart from the delegated state in
--                   app.calendar_connections so that switching paths always starts a full round.
--    Rows are written only by the service connection (probe job, Graph client). Admins read
--    them for Admin > Settings; each user reads their own row.
--
-- 2. app.calendar_connected(user, org_on): the single SQL definition of "this user's
--    calendar can be used": a healthy delegated connection, or (org_on and org status ok and
--    at least one delta sync done on the org path, so busy times are cached before the user
--    is offered as a host).
--    org_on is the switch value resolved by the application (Admin > Settings, else Vercel),
--    passed in so SQL and TypeScript always agree.
--
-- 3. OUTLOOK_ORG_CONNECTION is added to the keys app.integration_settings accepts (plain,
--    on or off; unset reads as off).

create table app.org_calendar_access (
  user_id uuid primary key references app.users (id) on delete cascade,
  status text not null default 'unknown' check (status in ('ok', 'denied', 'unknown')),
  checked_at timestamptz,
  last_error text check (last_error is null or char_length(last_error) <= 300),
  delta_link_enc text,
  delta_window_start timestamptz,
  delta_window_end timestamptz,
  last_synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index org_calendar_access_status_idx on app.org_calendar_access (status);

create trigger org_calendar_access_touch before update on app.org_calendar_access
  for each row execute function app.touch_updated_at();

alter table app.org_calendar_access enable row level security;

-- The delta link is never granted to app_user.
grant select (user_id, status, checked_at, last_error, last_synced_at, created_at, updated_at)
  on app.org_calendar_access to app_user;
create policy org_calendar_access_select on app.org_calendar_access for select to app_user
  using (user_id = app.current_user_id() or app.is_admin());

create or replace function app.calendar_connected(p_user_id uuid, p_org_on boolean) returns boolean
language sql stable security definer set search_path = app, pg_temp as $$
  select exists (select 1 from app.calendar_connections cc where cc.user_id = p_user_id and cc.status = 'healthy')
      or (coalesce(p_org_on, false) and exists (
            select 1 from app.org_calendar_access o
            where o.user_id = p_user_id and o.status = 'ok' and o.last_synced_at is not null
          ))
$$;
revoke all on function app.calendar_connected(uuid, boolean) from public;
grant execute on function app.calendar_connected(uuid, boolean) to app_user;

alter table app.integration_settings
  drop constraint integration_settings_key_check,
  add constraint integration_settings_key_check check (key in (
    'RESEND_API_KEY',
    'SENDBLUE_API_KEY',
    'SENDBLUE_API_SECRET',
    'SENDBLUE_WEBHOOK_SECRET',
    'TWILIO_AUTH_TOKEN',
    'SLACK_BOT_TOKEN',
    'TURNSTILE_SECRET_KEY',
    'N8N_SIGNING_SECRET',
    'N8N_LOOKUP_TOKEN',
    'SF_SYNC_SIGNING_SECRET',
    'SF_QUEUE_PUSH_BEARER',
    'EMAIL_FROM',
    'SENDBLUE_FROM_NUMBER',
    'TWILIO_ACCOUNT_SID',
    'TWILIO_FROM_NUMBER',
    'SLACK_ADMIN_NOTIFY_CHANNEL',
    'SLACK_BOOKINGS_CHANNEL',
    'SLACK_HOST_DMS',
    'TURNSTILE_SITE_KEY',
    'REP_NO_SHOW_MODE',
    'REP_NO_SHOW_SINCE',
    'REP_NO_SHOW_SF_TASK',
    'SF_LEAD_OWNER_SYNC',
    'SF_LEAD_ID_MATCH',
    'OUTLOOK_ORG_CONNECTION'
  ));
