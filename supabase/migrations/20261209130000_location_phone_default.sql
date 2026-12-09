-- Booking pages default to a phone call (the rep calls the merchant).
--
-- 1. New pages: the column default of app.event_types.location_type becomes 'phone'. The app
--    sets the same value on every create path (event type form, REST API, MCP).
-- 2. Existing pages: pages on Microsoft Teams, and custom pages that only carry the standard
--    "advisor will contact you" text, become phone call pages with no location detail. With
--    no detail the rep calls the invitee, so the invitee phone is required on those pages.
--    Other custom, in-person and phone pages (including "Call +1 ..." pages) are not touched.
-- 3. One summary entry in app.audit_log, written as a system change (no actor, via
--    'system') with counts only, and only when rows changed. Running this file again
--    changes nothing and writes nothing.
--
-- Existing bookings keep their own location (it is copied at booking time); app.bookings
-- is not touched.

set local lock_timeout = '3s';

alter table app.event_types alter column location_type set default 'phone';

do $$
declare
  updated int;
begin
  update app.event_types
  set location_type = 'phone', location_detail = null
  where (
      location_type = 'custom'
      and location_detail in (
        'Your advisor will contact you with the meeting details.',
        'Su asesor se comunicará con usted con los detalles de la reunión.'
      )
    )
    or location_type = 'teams';
  get diagnostics updated = row_count;

  if updated > 0 then
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, before, after, via)
    values (
      null,
      'event_type.update_location_bulk',
      'event_type',
      null,
      jsonb_build_object('locationTypeDefault', 'teams'),
      jsonb_build_object(
        'locationTypeDefault', 'phone',
        'pagesUpdated', updated,
        'migration', '20261209130000_location_phone_default'
      ),
      'system'
    );
  end if;
end
$$;
