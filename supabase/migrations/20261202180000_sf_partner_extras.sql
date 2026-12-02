-- Per-page partner extras (opt-in, off by default). See docs/partner-extras.md.
--   log_skipped_converted        n8n writes a Lead_Log_Detail__c row (Outcome 'Skipped Converted')
--                                when it skips a booking because the invitee only has a converted Lead.
--   partner_notify_lead_created  email the partner "Meeting Booked" when the booking created a new Lead.
--   partner_duplicate_check      n8n checks for an existing Lead or Opportunity before writing and the
--                                partner gets one of four duplicate notices.
--   partner_email_to/bcc/reply_to  recipients of both partner emails.
--
-- No new table: the existing grant on app.event_type_sf_settings to app_user and the
-- admin-only policy event_type_sf_settings_admin cover the new columns. No data backfill.

alter table app.event_type_sf_settings
  add column log_skipped_converted boolean not null default false,
  add column partner_notify_lead_created boolean not null default false,
  add column partner_duplicate_check boolean not null default false,
  add column partner_email_to text[] not null default '{}',
  add column partner_email_bcc text[] not null default '{}',
  add column partner_email_reply_to text;

-- True when every element is a lowercase email address of at most 254 characters.
-- An empty array is valid. Used by the check constraints below.
create function app.is_email_list(p text[]) returns boolean
language sql immutable parallel safe set search_path = pg_catalog, pg_temp as $$
  select coalesce(bool_and(
           e is not null and length(e) <= 254 and e = lower(e)
           and e ~ '^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$'), true)
  from unnest(p) as e
$$;
revoke all on function app.is_email_list(text[]) from public;
grant execute on function app.is_email_list(text[]) to app_user;

alter table app.event_type_sf_settings
  add constraint event_type_sf_settings_partner_to_check
    check (cardinality(partner_email_to) <= 5 and app.is_email_list(partner_email_to)),
  add constraint event_type_sf_settings_partner_bcc_check
    check (cardinality(partner_email_bcc) <= 3 and app.is_email_list(partner_email_bcc)),
  add constraint event_type_sf_settings_partner_reply_to_check
    check (partner_email_reply_to is null or app.is_email_list(array[partner_email_reply_to])),
  add constraint event_type_sf_settings_partner_recipients_required
    check ((not partner_notify_lead_created and not partner_duplicate_check) or cardinality(partner_email_to) >= 1);

comment on column app.event_type_sf_settings.log_skipped_converted is
  'n8n inserts Lead_Log_Detail__c (Outcome Skipped Converted) when a booking is skipped because the invitee only has a converted Lead. Ignored in lead_mode create.';
comment on column app.event_type_sf_settings.partner_notify_lead_created is
  'Email partner_email_to "Meeting Booked" when the booking created a new Lead. See docs/partner-extras.md.';
comment on column app.event_type_sf_settings.partner_duplicate_check is
  'n8n runs the partner duplicate check before writing; the partner gets one of four duplicate notices. See docs/partner-extras.md.';
comment on column app.event_type_sf_settings.partner_email_to is 'Partner email recipients (1 to 5 when an email option is on).';
comment on column app.event_type_sf_settings.partner_email_bcc is 'Partner email BCC (at most 3).';
comment on column app.event_type_sf_settings.partner_email_reply_to is 'Reply-To of partner emails; null uses EMAIL_FROM.';
