-- migration: 00102_create_property_rating_summaries
-- reversible: yes
-- risk: low
-- locking: none
-- backfill: inline
-- data-loss: none
-- recovery: none
-- reviewed-by: @automation
-- reviewed-at: 2026-12-21

-- ---------------------------------------------------------------------------
-- property_rating_summaries
--
-- Persistent, upsert-managed aggregate of approved-and-visible review counts
-- and average ratings per property.  It is the denormalized projection read
-- by recalculatePropertyRating() and reconcileAllPropertyRatings() in
-- review.service.ts.
--
-- Design constraints
-- ------------------
-- • One row per property (property_id is the primary key).
-- • The stored values must equal the output of computePropertyRatingAggregate()
--   at all times.  Drift is detected by the reconciliation job and repaired
--   idempotently.
-- • recalculated_at and checkpoint are both updated on every upsert so the
--   reconciler can detect rows that have never been computed (NULL checkpoint)
--   and rows whose checkpoint predates the most recent moderation action.
-- • The table does NOT enforce referential integrity to properties with
--   ON DELETE CASCADE because the reconciler must still be able to read a
--   summary for a property that is being soft-deleted; the cleanup job removes
--   orphaned summaries in a separate pass.
--
-- Rollback notes
-- --------------
-- This migration is purely additive (new table, no changes to existing
-- tables).  To roll back: DROP TABLE property_rating_summaries; and remove
-- the \i line from setup.sql.  No data in other tables is affected.
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS property_rating_summaries (
  property_id    UUID        NOT NULL,
  review_count   INTEGER     NOT NULL DEFAULT 0 CHECK (review_count >= 0),
  average_rating NUMERIC(4,2) NOT NULL DEFAULT 0
    CHECK (average_rating >= 0 AND average_rating <= 5),
  -- Last time this row was recomputed from the canonical eligible-review query.
  recalculated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Opaque checkpoint written alongside recalculated_at so the drift detector
  -- can distinguish a row that has never been computed (NULL) from one that is
  -- simply stale.
  checkpoint      TIMESTAMPTZ,

  CONSTRAINT pk_property_rating_summaries PRIMARY KEY (property_id)
);

-- Index for the reconciler's drift scan: properties whose checkpoint is
-- older than the last review change land here first.
CREATE INDEX IF NOT EXISTS idx_property_rating_summaries_checkpoint
  ON property_rating_summaries (checkpoint NULLS FIRST);

-- ---------------------------------------------------------------------------
-- Backfill: seed one row for every existing property so the aggregate query
-- never returns NULL for a property that already has reviews.  The seeded
-- values are set to 0/0 intentionally — the reconciliation job will correct
-- them on its first run.  Using 0/0 is safer than computing on the fly inside
-- a migration, which would race with concurrent inserts.
-- ---------------------------------------------------------------------------
INSERT INTO property_rating_summaries (property_id, review_count, average_rating, recalculated_at, checkpoint)
SELECT
  id,
  0,
  0,
  NOW(),
  NULL   -- NULL checkpoint signals "never reconciled"; the job will repair it
FROM properties
ON CONFLICT (property_id) DO NOTHING;
