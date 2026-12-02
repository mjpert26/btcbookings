-- Queue-sync alerts in the admin Slack alerts (CD-H3 follow-up).
--
-- The alerts cron (/api/cron/alerts) now also reports open app.sync_alerts rows (a blocked
-- mass removal, a stale queue snapshot, kept bookings of a removed member, the push removal
-- budget) to the admin Slack channel, each once. It records them in app.alert_state under
-- the key sync_alert:<sync_alerts id> in a new category, 'sync_alert'.
--
-- Additive: the category check only gains a value. No new tables; RLS is unchanged.

alter table app.alert_state drop constraint alert_state_category_check;
alter table app.alert_state add constraint alert_state_category_check
  check (category in ('error', 'job_dead', 'connection_broken', 'delta_stale', 'sync_alert'));
