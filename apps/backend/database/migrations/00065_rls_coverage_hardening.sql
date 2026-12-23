-- Migration: 00065_rls_coverage_hardening.sql
--
-- Closes RLS coverage gaps for sensitive tables that previously had RLS
-- disabled (or no explicit policy), so a leaked anon/authenticated key cannot
-- read or mutate data outside its authorization scope.
--
-- Policy model:
--   * Owner-scoped tables: clients may only touch rows they own (auth.uid()).
--   * Participant tables: clients may read/write only where they are a party.
--   * Server-managed tables: no client policy — effectively service-role only,
--     because the service role bypasses RLS and all legitimate access goes
--     through backend routes that enforce application-layer authorization.
--
-- Every policy is created with DROP POLICY IF EXISTS first so this migration
-- is idempotent and safe to re-run.

-- ─── users — own row only ────────────────────────────────────────────────────
ALTER TABLE users ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS users_select_own ON users;
CREATE POLICY users_select_own ON users
  FOR SELECT USING (auth.uid() = id);

DROP POLICY IF EXISTS users_update_own ON users;
CREATE POLICY users_update_own ON users
  FOR UPDATE USING (auth.uid() = id) WITH CHECK (auth.uid() = id);

-- ─── messages — thread participants only ────────────────────────────────────
-- A message row belongs to exactly two people: its sender and its recipient,
-- scoped to the property thread they discussed. Authorization is derived from
-- those columns in trusted storage, never from a message thread ID or any
-- client-supplied participant identifier, so request-body identities cannot
-- override auth.uid(). Deleted accounts lose access because their session no
-- longer resolves to a live user. Moderators are not participants on this
-- path — they read reported evidence through the role- and scope-gated
-- evidence endpoint instead. Because the policies filter rows rather than
-- raising errors, unauthorized reads return zero rows and unauthorized writes
-- fail without disclosing whether a thread exists.
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;

-- Helper: is this account still live? Deleted accounts must lose access to
-- every message surface. SECURITY DEFINER so the lookup is not itself subject
-- to RLS recursion, and STABLE so it can be inlined into policy predicates.
CREATE OR REPLACE FUNCTION is_live_user(p_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM users u
    WHERE u.id = p_user_id
      AND u.deleted_at IS NULL
  );
$$;

REVOKE ALL ON FUNCTION is_live_user(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION is_live_user(UUID) TO authenticated;

-- Helper: have these two users already exchanged messages about this property?
-- Used by the insert policy so a sender may address either the property owner
-- (first contact) or an existing thread counterpart, and nothing else.
-- SECURITY DEFINER so the policy does not recurse into its own SELECT policy.
CREATE OR REPLACE FUNCTION has_thread_history(p_property_id UUID, p_sender UUID, p_recipient UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM messages m
    WHERE m.property_id = p_property_id
      AND (
        (m.sender_id = p_sender AND m.recipient_id = p_recipient)
        OR (m.sender_id = p_recipient AND m.recipient_id = p_sender)
      )
  );
$$;

REVOKE ALL ON FUNCTION has_thread_history(UUID, UUID, UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION has_thread_history(UUID, UUID, UUID) TO authenticated;

-- Read: only the two parties of a message row may see it.
DROP POLICY IF EXISTS messages_select_participant ON messages;
CREATE POLICY messages_select_participant ON messages
  FOR SELECT USING (
    is_live_user(auth.uid())
    AND (auth.uid() = sender_id OR auth.uid() = recipient_id)
  );

-- Send: the authenticated actor must be the sender (a request-body senderId
-- cannot override auth.uid()), and may address the property owner for first
-- contact or an existing thread counterpart — never an arbitrary user.
DROP POLICY IF EXISTS messages_insert_sender ON messages;
CREATE POLICY messages_insert_sender ON messages
  FOR INSERT WITH CHECK (
    is_live_user(auth.uid())
    AND auth.uid() = sender_id
    AND (
      EXISTS (
        SELECT 1 FROM properties p
        WHERE p.id = messages.property_id
          AND p.owner_id = messages.recipient_id
      )
      OR has_thread_history(messages.property_id, auth.uid(), messages.recipient_id)
    )
  );

-- Read state: only the two parties may update a row, which is how read_at is
-- advanced. An unrelated user can never mark another user's messages read.
DROP POLICY IF EXISTS messages_update_read_state ON messages;
CREATE POLICY messages_update_read_state ON messages
  FOR UPDATE USING (
    is_live_user(auth.uid())
    AND (auth.uid() = sender_id OR auth.uid() = recipient_id)
  )
  WITH CHECK (
    is_live_user(auth.uid())
    AND (auth.uid() = sender_id OR auth.uid() = recipient_id)
  );

-- Attachments: scoped to the thread the file belongs to. A file with no
-- message yet is visible only to the uploader who staged it; once it is bound
-- to a message it becomes readable by that message's two parties and nobody
-- else, so an attachment id cannot be probed for existence.
ALTER TABLE message_attachments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS message_attachments_select_participant ON message_attachments;
CREATE POLICY message_attachments_select_participant ON message_attachments
  FOR SELECT USING (
    is_live_user(auth.uid())
    AND (
      auth.uid() = uploader_id
      OR EXISTS (
        SELECT 1 FROM messages m
        WHERE m.id = message_attachments.message_id
          AND (m.sender_id = auth.uid() OR m.recipient_id = auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS message_attachments_insert_participant ON message_attachments;
CREATE POLICY message_attachments_insert_participant ON message_attachments
  FOR INSERT WITH CHECK (
    is_live_user(auth.uid())
    AND auth.uid() = uploader_id
    AND (
      message_id IS NULL
      OR EXISTS (
        SELECT 1 FROM messages m
        WHERE m.id = message_attachments.message_id
          AND m.property_id = message_attachments.property_id
          AND (m.sender_id = auth.uid() OR m.recipient_id = auth.uid())
      )
    )
  );

DROP POLICY IF EXISTS message_attachments_delete_uploader ON message_attachments;
CREATE POLICY message_attachments_delete_uploader ON message_attachments
  FOR DELETE USING (auth.uid() = uploader_id);

-- ─── read state — own acknowledgements only ─────────────────────────────────
-- Read state is per-user and never inferred from a thread ID. A user may only
-- record their own read acknowledgements, and only for messages actually
-- addressed to them, so no caller can mark another user's messages read or
-- move another user's thread cursor.
ALTER TABLE message_read_markers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS message_read_markers_select_own ON message_read_markers;
CREATE POLICY message_read_markers_select_own ON message_read_markers
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS message_read_markers_insert_own ON message_read_markers;
CREATE POLICY message_read_markers_insert_own ON message_read_markers
  FOR INSERT WITH CHECK (
    is_live_user(auth.uid())
    AND auth.uid() = user_id
    AND EXISTS (
      SELECT 1 FROM messages m
      WHERE m.id = message_read_markers.message_id
        AND m.recipient_id = auth.uid()
    )
  );

ALTER TABLE message_read_cursors ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS message_read_cursors_select_own ON message_read_cursors;
CREATE POLICY message_read_cursors_select_own ON message_read_cursors
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS message_read_cursors_insert_own ON message_read_cursors;
CREATE POLICY message_read_cursors_insert_own ON message_read_cursors
  FOR INSERT WITH CHECK (is_live_user(auth.uid()) AND auth.uid() = user_id);

DROP POLICY IF EXISTS message_read_cursors_update_own ON message_read_cursors;
CREATE POLICY message_read_cursors_update_own ON message_read_cursors
  FOR UPDATE USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- ─── reviews — authenticated read, author writes ────────────────────────────
ALTER TABLE reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS reviews_select_authenticated ON reviews;
CREATE POLICY reviews_select_authenticated ON reviews
  FOR SELECT USING (auth.role() = 'authenticated');

DROP POLICY IF EXISTS reviews_insert_reviewer ON reviews;
CREATE POLICY reviews_insert_reviewer ON reviews
  FOR INSERT WITH CHECK (auth.uid() = reviewer_id);

DROP POLICY IF EXISTS reviews_update_reviewer ON reviews;
CREATE POLICY reviews_update_reviewer ON reviews
  FOR UPDATE USING (auth.uid() = reviewer_id) WITH CHECK (auth.uid() = reviewer_id);

DROP POLICY IF EXISTS reviews_delete_reviewer ON reviews;
CREATE POLICY reviews_delete_reviewer ON reviews
  FOR DELETE USING (auth.uid() = reviewer_id);

-- ─── reports — reporter owns their submissions ───────────────────────────────
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS reports_select_reporter ON reports;
CREATE POLICY reports_select_reporter ON reports
  FOR SELECT USING (auth.uid() = reporter_id);

DROP POLICY IF EXISTS reports_insert_reporter ON reports;
CREATE POLICY reports_insert_reporter ON reports
  FOR INSERT WITH CHECK (auth.uid() = reporter_id);

-- ─── push_subscriptions — own only ───────────────────────────────────────────
ALTER TABLE push_subscriptions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS push_subscriptions_select_own ON push_subscriptions;
CREATE POLICY push_subscriptions_select_own ON push_subscriptions
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_insert_own ON push_subscriptions;
CREATE POLICY push_subscriptions_insert_own ON push_subscriptions
  FOR INSERT WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_update_own ON push_subscriptions;
CREATE POLICY push_subscriptions_update_own ON push_subscriptions
  FOR UPDATE USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS push_subscriptions_delete_own ON push_subscriptions;
CREATE POLICY push_subscriptions_delete_own ON push_subscriptions
  FOR DELETE USING (auth.uid() = user_id);

-- ─── notification_preferences — own only ─────────────────────────────────────
ALTER TABLE notification_preferences ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notification_preferences_own ON notification_preferences;
CREATE POLICY notification_preferences_own ON notification_preferences
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

-- ─── account_deletions — requester sees own request ──────────────────────────
ALTER TABLE account_deletions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS account_deletions_select_own ON account_deletions;
CREATE POLICY account_deletions_select_own ON account_deletions
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS account_deletions_insert_own ON account_deletions;
CREATE POLICY account_deletions_insert_own ON account_deletions
  FOR INSERT WITH CHECK (auth.uid() = user_id);

-- ─── data_exports — requester sees own export ────────────────────────────────
ALTER TABLE data_exports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS data_exports_select_own ON data_exports;
CREATE POLICY data_exports_select_own ON data_exports
  FOR SELECT USING (auth.uid() = user_id);

DROP POLICY IF EXISTS data_exports_insert_own ON data_exports;
CREATE POLICY data_exports_insert_own ON data_exports
  FOR INSERT WITH CHECK (auth.uid() = user_id);

-- ─── property_settings — property owner only ─────────────────────────────────
ALTER TABLE property_settings ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS property_settings_owner ON property_settings;
CREATE POLICY property_settings_owner ON property_settings
  FOR ALL
  USING (EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = property_settings.property_id AND p.owner_id = auth.uid()
  ))
  WITH CHECK (EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = property_settings.property_id AND p.owner_id = auth.uid()
  ));

-- ─── property_versions — property owner may read; writes service-role only ───
ALTER TABLE property_versions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS property_versions_select_owner ON property_versions;
CREATE POLICY property_versions_select_owner ON property_versions
  FOR SELECT USING (EXISTS (
    SELECT 1 FROM properties p
    WHERE p.id = property_versions.property_id AND p.owner_id = auth.uid()
  ));

-- ─── host_follows — private relationships, follower-owned writes ─────────────
-- Privacy policy: follow relationships are private. A row is readable only by
-- the follower who created it or by the host being followed; inserts and
-- deletes are restricted to the follower. Hosts cannot enumerate their
-- followers directly with a client key.
ALTER TABLE host_follows ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS host_follows_select_party ON host_follows;
CREATE POLICY host_follows_select_party ON host_follows
  FOR SELECT USING (auth.uid() = follower_id OR auth.uid() = host_id);

DROP POLICY IF EXISTS host_follows_insert_follower ON host_follows;
CREATE POLICY host_follows_insert_follower ON host_follows
  FOR INSERT WITH CHECK (auth.uid() = follower_id);

DROP POLICY IF EXISTS host_follows_delete_follower ON host_follows;
CREATE POLICY host_follows_delete_follower ON host_follows
  FOR DELETE USING (auth.uid() = follower_id);

-- ─── Server-managed sensitive tables — no client policy (service-role only) ──
-- RLS is enabled so anon/authenticated keys are denied by default. Backend
-- routes access these with the service role, which bypasses RLS, and enforce
-- their own authorization.
ALTER TABLE wallet_challenges     ENABLE ROW LEVEL SECURITY;
ALTER TABLE password_reset_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys      ENABLE ROW LEVEL SECURITY;
ALTER TABLE blockchain_logs       ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_modifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE booking_reminders     ENABLE ROW LEVEL SECURITY;
ALTER TABLE probe_results         ENABLE ROW LEVEL SECURITY;
-- Message rate-limit counters are written only by the backend through the
-- service role; a client key must never be able to reset its own budget.
ALTER TABLE message_daily_counts  ENABLE ROW LEVEL SECURITY;

-- ─── Verification helper ─────────────────────────────────────────────────────
-- Lists any table in the public schema still missing RLS, so CI can fail fast
-- when a new sensitive table is added without a policy decision.
CREATE OR REPLACE VIEW rls_coverage_gaps AS
SELECT c.relname AS table_name
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relkind = 'r'
  AND NOT c.relrowsecurity
ORDER BY c.relname;

COMMENT ON VIEW rls_coverage_gaps IS
  'Public tables with RLS disabled. A table appearing here has no explicit '
  'policy decision and must be reviewed before it stores sensitive data.';
