-- Allow a booking/reminder type to retain sent and superseded schedule versions.
-- The per-version unique constraint remains the idempotency guard. Application
-- schedule_version values are deterministic fingerprints of relevant dates and
-- timezone settings, so unrelated booking date changes do not invalidate them.
BEGIN;

ALTER TABLE booking_reminders
  DROP CONSTRAINT IF EXISTS uix_booking_reminder_type;

COMMIT;
