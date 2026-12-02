-- Admin > Settings: Slack booking notifications.
--
-- Adds two plain (not secret) keys to the keys app.integration_settings accepts:
--   SLACK_BOOKINGS_CHANNEL  Slack channel id that receives a post for every booking created,
--                           rescheduled, cancelled or reassigned in the app.
--   SLACK_HOST_DMS          "on" or "off": direct messages to the assigned host when a booking
--                           changes and 5 minutes before it starts.
-- Both are unset by default, so nothing is sent until an admin sets them. The secret-kind
-- constraint, the column grants and the row-level security policies of the table are
-- unchanged: plain keys already require is_secret = false.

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
    'TURNSTILE_SITE_KEY'
  ));
