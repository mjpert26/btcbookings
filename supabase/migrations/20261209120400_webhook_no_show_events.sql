-- Launch APIs: no-show webhook events (spec section 10).
--
-- 1. app.webhook_endpoints.events accepts four more events: booking.no_show and
--    booking.no_show_removed (merchant no-shows, any endpoint), booking.rep_no_show and
--    booking.rep_no_show_cleared (rep no-shows in notify mode).
-- 2. webhook_endpoints_rep_events_unscoped: an endpoint limited to one team (partner) cannot
--    subscribe to the rep events, which are internal performance data.
-- 3. app.webhook_deliveries.event accepts the four events (added not valid, then validated).
-- 4. app.enqueue_booking_webhook(booking, event, key, extra): merges `extra` into the
--    webhook_dispatch payload (the no-show trigger passes { noShowId }). The 3-argument function
--    is unchanged, so 1958095 and 9dbd167 keep working.

set local lock_timeout = '3s';

alter table app.webhook_endpoints drop constraint if exists webhook_endpoints_events_check;
alter table app.webhook_endpoints
  add constraint webhook_endpoints_events_check check (
    cardinality(events) between 1 and 8
    and events <@ array[
      'booking.created', 'booking.rescheduled', 'booking.cancelled', 'booking.reassigned',
      'booking.no_show', 'booking.no_show_removed', 'booking.rep_no_show', 'booking.rep_no_show_cleared'
    ]::text[]
  );

alter table app.webhook_endpoints drop constraint if exists webhook_endpoints_rep_events_unscoped;
alter table app.webhook_endpoints
  add constraint webhook_endpoints_rep_events_unscoped
  check (team_id is null or not (events && array['booking.rep_no_show', 'booking.rep_no_show_cleared']::text[]));

alter table app.webhook_deliveries drop constraint if exists webhook_deliveries_event_check;
alter table app.webhook_deliveries
  add constraint webhook_deliveries_event_check check (event in (
    'booking.created', 'booking.rescheduled', 'booking.cancelled', 'booking.reassigned',
    'booking.no_show', 'booking.no_show_removed', 'booking.rep_no_show', 'booking.rep_no_show_cleared',
    'webhook.test'
  )) not valid;
alter table app.webhook_deliveries validate constraint webhook_deliveries_event_check;

create or replace function app.enqueue_booking_webhook(p_booking_id uuid, p_event text, p_key text, p_extra jsonb)
returns void
language plpgsql
security definer
set search_path = pg_catalog, app
as $$
begin
  if not exists (select 1 from app.webhook_endpoints e where e.enabled and p_event = any (e.events)) then
    return;
  end if;
  -- The fixed fields come last, so `p_extra` can add keys but never replace them.
  insert into app.jobs (kind, payload, idempotency_key, booking_id, max_attempts)
  values (
    'webhook_dispatch',
    coalesce(p_extra, '{}'::jsonb)
      || jsonb_build_object('bookingId', p_booking_id, 'event', p_event, 'eventId', gen_random_uuid(), 'occurredAt', now()),
    p_key,
    p_booking_id,
    5
  )
  on conflict (kind, idempotency_key) do nothing;
end;
$$;
revoke all on function app.enqueue_booking_webhook(uuid, text, text, jsonb) from public;
