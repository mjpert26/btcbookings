-- Launch APIs: only admins can cancel a booking after it has started, with a reason.
--
-- app.guard_cancel_after_start() runs before an update that cancels a booking. For the
-- RLS-restricted app_user role (web, REST and MCP requests) and a booking whose start has
-- passed, it refuses non-admins (42501) and a reason shorter than 3 characters (23514).
-- The service connection (invitee links refuse started bookings already; jobs and Outlook
-- sync) is not affected. Security invoker, the same pattern as app.guard_team_admin_columns().
--
-- The one intended exception to "additive": code deployed before this migration gets an error
-- for a host cancel after the start, which fails closed (spec 18.3).

set local lock_timeout = '3s';

create or replace function app.guard_cancel_after_start() returns trigger
language plpgsql security invoker set search_path = app, pg_temp as $$
begin
  if current_user = 'app_user' and old.start_at <= now() then
    if not app.is_admin() then
      raise exception 'only admins can cancel a booking after it has started' using errcode = '42501';
    end if;
    if char_length(btrim(coalesce(new.cancel_reason, ''))) < 3 then
      raise exception 'cancelling a booking after it has started needs a reason of at least 3 characters'
        using errcode = '23514';
    end if;
  end if;
  return new;
end
$$;
revoke all on function app.guard_cancel_after_start() from public;

drop trigger if exists bookings_guard_cancel_after_start on app.bookings;
create trigger bookings_guard_cancel_after_start
  before update of status on app.bookings
  for each row
  when (new.status = 'cancelled' and old.status <> 'cancelled')
  execute function app.guard_cancel_after_start();
