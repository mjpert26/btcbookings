-- Merchant text message reminders are on by default on every booking page.
--
-- 1. New pages: the column default of app.event_types.merchant_reminder_channels becomes
--    {email,sms}. The app sets the same value on every create path
--    (DEFAULT_MERCHANT_CHANNELS in src/lib/reminders.ts).
-- 2. Existing pages: 'sms' is appended to every row that does not have it, keeping the
--    channels it has ({email} becomes {email,sms}, {} becomes {sms}). Rows that already
--    have 'sms' are not touched. reminder_offsets_min is unchanged, so merchant texts go
--    at the same times as the email reminders.
-- 3. One summary entry in app.audit_log, written as a system change (no actor, via
--    'system') with counts only, and only when rows changed. Running this file again
--    changes nothing and writes nothing.
--
-- Merchants still get texts only when they check the consent box on the booking form
-- (app.bookings.sms_consent_at), and only while the SMS provider is ready. Imported
-- bookings have no consent and never get reminder jobs (jobs_skip_imported_bookings).

alter table app.event_types alter column merchant_reminder_channels set default '{email,sms}';

do $$
declare
  updated int;
begin
  update app.event_types
  set merchant_reminder_channels = array_append(merchant_reminder_channels, 'sms')
  where not ('sms' = any (merchant_reminder_channels));
  get diagnostics updated = row_count;

  if updated > 0 then
    insert into app.audit_log (actor_user_id, action, entity_type, entity_id, before, after, via)
    values (
      null,
      'event_type.update_reminders_bulk',
      'event_type',
      null,
      jsonb_build_object('merchantReminderChannelsDefault', jsonb_build_array('email')),
      jsonb_build_object(
        'merchantReminderChannelsDefault', jsonb_build_array('email', 'sms'),
        'added', 'sms',
        'pagesUpdated', updated,
        'migration', '20261203180000_merchant_sms_default'
      ),
      'system'
    );
  end if;
end
$$;
