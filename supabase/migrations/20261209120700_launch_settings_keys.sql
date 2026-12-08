-- Launch APIs: Admin > Settings switches (spec section 12).
--
-- Adds five plain (not secret) keys to the keys app.integration_settings accepts:
--   REP_NO_SHOW_MODE     off, record or notify (deploy: unset, read as off)
--   REP_NO_SHOW_SINCE    ISO instant; required when the mode is not off
--   REP_NO_SHOW_SF_TASK  on or off (deploy: unset, read as on)
--   SF_LEAD_OWNER_SYNC   on or off (deploy: unset, read as off)
--   SF_LEAD_ID_MATCH     on or off (deploy: unset, read as off)
-- The secret-kind constraint, the column grants and the row-level security policies of the
-- table are unchanged: plain keys already require is_secret = false.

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
    'SF_LEAD_ID_MATCH'
  ));
