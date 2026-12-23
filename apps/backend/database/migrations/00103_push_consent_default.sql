-- Push delivery is opt-in. Preserve enabled preferences only for users who
-- already have a browser subscription, which indicates prior consent.
BEGIN;

ALTER TABLE notification_preferences
  ALTER COLUMN push_notifications SET DEFAULT FALSE;

UPDATE notification_preferences preferences
SET push_notifications = FALSE
WHERE preferences.push_notifications = TRUE
  AND NOT EXISTS (
    SELECT 1
    FROM push_subscriptions subscriptions
    WHERE subscriptions.user_id = preferences.user_id
  );

COMMIT;
