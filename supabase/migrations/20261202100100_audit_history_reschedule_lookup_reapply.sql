-- Re-applies the part of 20261023080100_audit_history_reschedule_lookup.sql that production
-- is missing. That migration is not recorded as applied in production: its new
-- app.can_read_booking_audit() definition is live, but the index it drops still exists.
--
-- Booking history no longer filters audit entries on after ->> 'newBookingId', so the
-- index only adds write cost to app.audit_log. Idempotent: does nothing where the index is
-- already gone. The function is not redefined here, so this cannot undo a later change to it.

drop index if exists app.audit_log_rescheduled_to_idx;
