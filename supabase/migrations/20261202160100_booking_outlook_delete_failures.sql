-- Failed Outlook removals on the booking page (FB-08 follow-up).
--
-- app.booking_outlook_delete_failures(p_booking_id): for each host of the booking, the latest
-- graph_event_delete job when it is dead, for anyone who can read the booking. The booking
-- page shows these next to the host ("Outlook could not remove the event"), with the admin
-- retry. It complements app.booking_outlook_upsert_job(); app.jobs stays readable by admins
-- only.
--
-- Additive: one new function. No new tables; RLS is unchanged.

create or replace function app.booking_outlook_delete_failures(p_booking_id uuid)
returns table (id uuid, user_id uuid, last_error text, updated_at timestamptz)
language sql stable security definer set search_path = app, pg_temp as $$
  select x.id, x.user_id, x.last_error, x.updated_at
  from (
    select distinct on (j.payload ->> 'userId')
           j.id, app.try_uuid(j.payload ->> 'userId') as user_id, j.status, j.last_error, j.updated_at
    from app.jobs j
    where j.kind = 'graph_event_delete' and j.booking_id = p_booking_id
    order by j.payload ->> 'userId', j.created_at desc, j.id desc
  ) x
  where x.status = 'dead' and x.user_id is not null and app.can_read_booking(p_booking_id)
$$;

revoke all on function app.booking_outlook_delete_failures(uuid) from public;
grant execute on function app.booking_outlook_delete_failures(uuid) to app_user;
