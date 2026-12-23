-- Allow account and security events to be filtered separately from general
-- system alerts.
ALTER TABLE notifications
  DROP CONSTRAINT IF EXISTS notifications_category_check;

ALTER TABLE notifications
  ADD CONSTRAINT notifications_category_check
    CHECK (category IS NULL OR category IN (
      'booking',
      'payment',
      'review',
      'dispute',
      'message',
      'moderation',
      'social',
      'account',
      'system'
    ));

UPDATE notifications
   SET category = 'payment'
 WHERE type = 'payment_failed'
   AND category IS DISTINCT FROM 'payment';
