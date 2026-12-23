# Migration Reversibility Classification

This document classifies **every migration in `apps/backend/database/migrations/`**
as reversible, forward-fix-only, or irreversible, together with the recovery
path an operator must know **before** applying it to a database that already
holds user data. It is the operator-facing companion to the machine-checked
safety-metadata header defined in
[`MIGRATIONS_NAMING.md`](./MIGRATIONS_NAMING.md) and enforced in CI by
`bun run validate:migration-safety` (see `.github/workflows/ci.yml`, job
`validate-migrations`).

Classification legend (identical semantics to the `reversible:` header field):

| Class | Meaning | Operator action before apply |
|---|---|---|
| **reversible** | The change is purely additive (new table, index, column with default, constraint or trigger whose removal restores the prior state). Undo = drop the created object; no user data is lost. | Standard review. |
| **forward-fix-only** | The change replaces a definition (CHECK constraint swap, `CREATE OR REPLACE FUNCTION/TRIGGER/POLICY/VIEW`), widens a status/domain, or backfills existing rows. Rolling the schema back could violate data written under the new definition, so recovery is a **new forward migration**, never a hand-written down-migration. | Confirm the application deploy order (code that reads the new definition ships with, or before, the migration) and identify the forward-fix migration that would restore the old semantics. |
| **irreversible** | The change removes a durable invariant or data (dropped constraint/column/table). Data written after apply cannot be made consistent with the pre-migration schema without a restore or a compensating forward migration. | Requires a backup taken immediately before apply (backup ID recorded in the release manifest) **and** an approved forward-fix plan that restores the invariant. Dual approval per `docs/RECOVERY_RUNBOOK.md` §3. |

General rollback doctrine (unchanged from `DEPLOYMENT.md` §7): migrations are
forward-only in production; rollback is a pre-release backup restore, and
destructive changes ship one release after the code that stops using them.

---

## Backfilling migrations (data written by the migration itself)

These migrations UPDATE or INSERT existing rows. They are safe to re-run
(idempotent guards are present) but cannot be un-written; classify the *data*
component as forward-fix-only even where the DDL is additive:

- `00067_enhance_review_moderation_workflow.sql` — backfills
  `reviews.original_comment` / `original_rating` and derives initial
  `moderation_state` from existing flags. The snapshots intentionally persist:
  they are the immutable record of what was submitted. Recovery: none needed;
  the values are reproducible from `comment` / `rating` for legacy rows.
- `00102_create_property_rating_summaries.sql` — seeds one `0/0` summary row
  per property with a `NULL` checkpoint so the reconciliation job marks them
  "never computed" and repairs them on first run. Recovery: delete the table;
  summaries are a derived projection of `reviews`.

---

## Reversible migrations (additive DDL)

Rollback for each is `DROP` of the objects created here (never executed
automatically; list kept for planning restores and drills).

| Migration | Creates / adds |
|---|---|
| `00001_initial_schema.sql` | Core schema (users, properties, bookings, …) |
| `00002_add_booking_blockchain_fields.sql` | Booking on-chain columns |
| `00002_storage_and_rls.sql` | Storage buckets + initial RLS enable/policies |
| `00003_triggers.sql` | Baseline trigger functions |
| `00004_create_wallet_auth_tables.sql` | Wallet auth tables |
| `00005_create_profile_table.sql` | Profile table |
| `00006_add_atomic_functions.sql` | Atomic booking functions |
| `00007_add_payment_constraints.sql` | Payment CHECK constraints |
| `00008_create_blockchain_logs.sql` | Blockchain log table |
| `00009_create_reviews_table.sql` | Reviews table + indexes |
| `00010_create_wishlists_table.sql` | Wishlists table |
| `00011_create_notifications_table.sql` | Notifications table |
| `00012_create_property_images_table.sql` | Property images table |
| `00013_add_property_search_vector.sql` | Search vector column/index |
| `00013_update_availability_ranges.sql` | Availability range columns |
| `00014_add_dynamic_pricing.sql` | Pricing tables |
| `00014_pricing_and_settings.sql` | Pricing/settings columns |
| `00014_search_analytics_and_geolocation.sql` | Search analytics + geo tables |
| `00015_add_review_moderation_and_responses.sql` | Moderation/response columns, `review_response_history`, `review_rating_rebuild_state` |
| `00016_add_notification_preferences.sql` | Notification preferences |
| `00017_add_amenities_gin_index.sql` | GIN index |
| `00017_add_email_verification.sql` | Email verification columns |
| `00017_add_geospatial_gist_index.sql` | GiST index |
| `00017_add_guest_count_to_bookings.sql` | Nullable guest-count column |
| `00017_add_password_reset_tokens.sql` | Password reset token table |
| `00018_add_house_rules_to_properties.sql` | House rules column |
| `00019_add_rules_acknowledged_to_bookings.sql` | Rules acknowledgement column |
| `00020_add_missing_indexes.sql` | Indexes |
| `00020_add_property_views.sql` | Property views table |
| `00020_add_review_eligibility_constraints.sql` | Review eligibility CHECKs |
| `00021_add_booking_reminders.sql` | Booking reminders table |
| `00021_add_flag_reason_to_reviews.sql` | Flag reason column |
| `00021_create_funnel_events.sql` | Funnel events table |
| `00021_email_delivery_tracking.sql` | Email delivery tracking columns |
| `00022_add_featured_until_to_properties.sql` | Featured-until column |
| `00022_block_list_and_abuse.sql` | Block list / abuse tables |
| `00023_create_host_follows_table.sql` | Host follows table |
| `00023_notification_monitoring.sql` | Notification monitoring objects |
| `00024_add_slug_to_properties.sql` | Slug column |
| `00025_search_analytics_aggregation_indexes.sql` | Aggregation indexes |
| `00026_booking_conflict_exclusion.sql` | Booking date exclusion constraint |
| `00027_add_stay_time_and_earnings.sql` | Stay time / earnings columns |
| `00028_add_property_type_and_bathrooms.sql` | Property type/bathroom columns |
| `00028_add_role_to_users.sql` | Users role column |
| `00028_create_audit_and_payments.sql` | Audit + payment tables |
| `00028_create_booking_status_history.sql` | Booking status history table |
| `00029_add_display_currency_to_bookings.sql` | Display currency column |
| `00029_create_reports_table.sql` | Reports table + dedup partial unique |
| `00030_add_support_cases.sql` | Support cases table |
| `00030_create_audit_logs_table.sql` | Audit logs table |
| `00031_create_messages_table.sql` | Messages table |
| `00032_add_cancellation_refund_fields.sql` | Cancellation/refund columns |
| `00032_add_soft_delete_to_properties.sql` | Soft-delete column |
| `00032_add_thumbnail_url_to_property_images.sql` | Thumbnail column |
| `00032_create_idempotency_keys_table.sql` | Idempotency keys table |
| `00034_create_saved_searches_table.sql` | Saved searches table |
| `00035_add_booking_dispute_status.sql` | Dispute status column |
| `00055_add_terms_version_to_bookings.sql` | Terms version column |
| `00059_create_data_exports_table.sql` | Data exports table |
| `00059_create_probe_results_table.sql` | Probe results table |
| `00059_enhance_audit_logs_table.sql` | Audit log columns/indexes |
| `00059_enhance_saved_searches.sql` | Saved search columns |
| `00059_search_infrastructure_validation.sql` | Validation helper functions |
| `00060_create_account_deletions_table.sql` | Account deletions table |
| `00060_geocoding_status_tracking.sql` | Geocoding status columns |
| `00061_search_performance_tracking.sql` | Search performance tables |
| `00062_add_guest_count_to_booking_modifications.sql` | Modification guest-count column |
| `00062_add_legal_holds.sql` | Legal holds table (superseded by 00061 copy; harmless) |
| `00062_add_quiet_hours_to_notification_preferences.sql` | Quiet hours columns |
| `00062_booking_date_exclusion_constraint.sql` | Exclusion constraint |
| `00062_booking_expiry_and_timeout.sql` | Expiry/timeout columns + helpers |
| `00062_booking_modifications_snapshot.sql` | Modification snapshot table |
| `00064_property_versions.sql` | Property versions table |
| `00065_account_deletion_lifecycle.sql` | Deletion lifecycle columns/tables |
| `00065_audit_logs_append_only.sql` | Append-only triggers on audit logs |
| `00065_listing_moderation_visibility.sql` | Listing visibility columns |
| `00065_notification_categories_deep_links_event_ids.sql` | Notification category/deep-link/event-id columns |
| `00065_saved_search_alert_deliveries.sql` | Alert deliveries table |
| `00066_booking_terms_snapshots.sql` | Terms snapshot table |
| `00066_message_report_evidence.sql` | Message evidence tables/policies |
| `00066_nearby_search_geolocation_eligibility.sql` | Nearby-search eligibility objects |
| `00066_on_chain_review_reconciliation.sql` | On-chain review reconciliation columns |
| `00066_wallet_challenges_address_column.sql` | Wallet challenge address column |
| `00067_preference_token_revocation.sql` | Preference token revocation table |
| `00067_saved_search_filter_version.sql` | Filter version column |
| `00068_notification_delivery_attempts.sql` | Delivery attempts table |
| `00069_booking_expiry_claim_and_warning.sql` | Expiry claim/warning columns |
| `00069_coordinate_privacy_policy.sql` | Coordinate privacy objects |
| `00069_escrow_reconciliation_durability.sql` | Escrow reconciliation durability objects |
| `00069_push_subscriptions_endpoint_ownership.sql` | Push endpoint ownership constraints |
| `00069_review_eligibility_uniqueness.sql` | Review eligibility unique index |
| `00070_booking_modification_expiry.sql` | Modification expiry columns |
| `00070_create_payment_events.sql` | Append-only payment events table (its mutation-blocking triggers are themselves droppable objects) |
| `00071_property_image_moderation.sql` | Image moderation columns |
| `00071_wallet_link_policy.sql` | Wallet link policy objects |
| `00072_property_slug_immutability.sql` | Slug immutability unique index |
| `00074_booking_pricing_snapshot.sql` | Pricing snapshot table |
| `00075_schema_version_tracking.sql` | Schema version tracking table |
| `007_create_reconciliation_cases.sql` | Reconciliation cases table |
| `00102_create_property_rating_summaries.sql` | Rating summaries table + seed backfill (see above) |

---

## Forward-fix-only migrations (definition swaps, domain widening, backfills)

Recovery for every row in this table is **a new numbered migration** that
restores the prior definition, never an edited old file and never a
hand-written down-migration on live data. The replaced definitions remain
recoverable because each prior migration file is immutable (checksum-locked).

| Migration | Why it cannot roll back | Forward-fix recovery note |
|---|---|---|
| `00021_add_rls_wishlists_notifications.sql` | Enables RLS and installs policies on existing tables; removing policies re-exposes rows and re-application order matters | Re-apply prior policy set via a new migration if a policy regression is found |
| `00028_booking_lifecycle_disputed_complete.sql` | Widens booking status domain (`Disputed`, `Completed`) — rows may exist in the new states | New migration narrowing the domain only after a cleanup pass proves no rows hold widened values |
| `00033_weighted_search_vector.sql` | Replaces the search-vector weighting function | Restore prior function body from migration 00013 via a new migration |
| `00056_update_booking_atomic_v2_terms.sql` | Replaces atomic booking functions (v2 terms) | Re-deploy v1 bodies from 00006 in a new migration |
| `00057_add_admin_roles.sql` | Widens the users role domain and seeds admin rows | New migration to narrow/unsed after role audit |
| `00058_add_deleted_user_status.sql` | Widens user status domain with `deleted` | New migration after verifying no users remain in `deleted` |
| `00060_add_property_draft_status.sql` | Widens property status domain with draft states | Same pattern as 00058 |
| `00061_enhance_reports_and_moderation.sql` | Swaps `reports` status/category CHECKs and replaces report-status triggers; installs evidence/retention/hold tables and functions | Constraint and trigger bodies are re-declarable in a new migration; evidence retention rows must not be dropped without the legal-hold check |
| `00062_booking_lifecycle_state_machine.sql` | Installs the booking status transition function/trigger — bookings may already have transitioned under it | New migration restoring the prior permissive trigger |
| `00063_idempotency_keys_status.sql` | Widens idempotency key status domain | Narrow only after backlog drain |
| `00065_rls_coverage_hardening.sql` | Drops and recreates RLS policies across users/messages tables (idempotent replace) | Policies are fully re-declared in-file; any regression fix ships as a new migration re-declaring the intended set |
| `00067_enhance_review_moderation_workflow.sql` | Replaces the `eligible_reviews` view, adds rating-rebuild trigger, and backfills immutable review snapshots | View/trigger re-declarable; snapshot backfill is intentional and retained |
| `00067_search_rollout.sql` | Batched search-column backfill across listings | Backfill is idempotent; forward-fix only re-runs remaining batches |
| `00068_create_moderation_policy.sql` | Seeds policy version rows and swaps the `reports.reason` CHECK to the expanded taxonomy | Decisions reference seeded version rows; never delete version rows — supersede with a new active version |
| `00071_booking_property_fk_restrict.sql` | Changes booking→property FK action to RESTRICT | Restore prior action via new migration after orphan cleanup |
| `00073_reserving_status_exclusion.sql` | Swaps booking status/exclusion constraints for `Reserving` handling | Re-declare prior constraints in a new migration |
| `00075_atomic_booking_status_transitions.sql` | Replaces atomic status-transition functions | Restore prior bodies (00006/00056) via a new migration |
| `00075_booking_modification_atomic.sql` | Replaces modification atomicity functions | Same pattern |
| `00100_create_exec_explain_rpc.sql` | Creates a SECURITY DEFINER `exec_explain` RPC and REVOKEs PUBLIC execute while granting `service_role` | The PUBLIC revoke must not be re-granted; forward-fix migrations may only tighten, never loosen, the grant |

---

## Irreversible migrations (invariant/data removal)

| Migration | What is lost | Approved recovery path |
|---|---|---|
| `00101_reports_drop_permanent_pair_unique.sql` | Drops `reports` table-level UNIQUE `(reporter_id, target_type, target_id)`, removing the permanent one-report-per-target invariant. Duplicate-prevention now relies on the service cooldown plus the partial active-report unique indexes (`idx_reports_dedup_active` from 00029, `idx_reports_dedupe_active` from 00061). | **Forward-fix**: a future migration may re-add a windowed partial unique index if abuse of the unlimited re-report path is observed; re-adding the original permanent constraint is only valid after a dedup pass proves no violating rows exist. **Restore path**: pre-apply backup (record the backup ID in the release manifest) if the constraint must be reinstated exactly. Because no rows are deleted, risk is limited to duplicate-report accounting, and the report cooldown (service layer) remains enforced. |

Classification rule applied: any `DROP COLUMN`, `DROP TABLE`, `TRUNCATE`,
narrowing `ALTER COLUMN … TYPE`, removal of a business-invariant constraint,
or RLS revocation on booking/payment/PII tables is irreversible. No migration
before 00101 in the backend set performs those operations; the constraint and
policy `DROP`s listed in the forward-fix table are replace-style drops
immediately followed by a re-declaration inside the same file.

---

## Operator pre-deployment checklist (per new migration)

1. Read the migration's safety header (`reversible`, `risk`, `locking`,
   `backfill`, `data-loss`, `recovery`, `reviewed-by/at`). The header is
   enforced by CI for every migration not yet locked in
   `migrations.lock.json`.
2. If `data-loss` is not `none`: confirm a fresh backup exists, record its ID
   in the release manifest, and confirm the named recovery path
   (`restore-from-backup` or `forward-fix:<number>`) is approved by a second
   owner per `docs/RECOVERY_RUNBOOK.md` §3 dual-approval table.
3. If `locking` is `ACCESS EXCLUSIVE` on a hot table: schedule the apply
   inside the deployment window and verify connection-pool headroom
   (health-gate `db_pool_usage` < 90%).
4. If `backfill` is `inline`: check batch bounds; prefer `batched-background`
   for tables with more than ~1M rows.
5. Run the apply through the canonical entrypoint only
   (`psql … -v ON_ERROR_STOP=1 -f setup.sql`, or `bun run
   database/run-migrations.ts`, which validates checksums and refuses
   unrecorded unsafe migrations).
6. Post-apply, run the restore/upgrade rehearsal evidence expected by
   `docs/backup-restore-verification.md` and the quarterly drill schedule in
   `DEPLOYMENT.md` §8.8.

---

## Appendix — root-level blockchain sync migrations (`database/migrations/`)

These belong to the **separate blockchain-sync runner** (see
`MIGRATION_RUNNER.md`, "Root vs Backend directories") and are classified here
only so operators have one place covering every SQL file in the repository.

| Migration | Class | Note |
|---|---|---|
| `001_create_sync_tables.sql` | reversible | Sync tables |
| `002_add_review_moderation.sql` | forward-fix-only | Review moderation projection columns |
| `002_create_blockchain_logs.sql` | reversible | Chain log table |
| `003_add_rating_denormalization.sql` | forward-fix-only | Adds denormalized rating columns + checkpoint table and a recalculation function writing property averages |
| `004_ensure_notification_preferences.sql` | forward-fix-only | Idempotent ensure-style preference rows |
| `005_create_push_subscriptions.sql` | reversible | Push subscription table |
| `006_create_booking_modifications.sql` | reversible | Modification table |
| `007_create_earnings_ledger_entries.sql` | reversible | Ledger entries table |
| `007_create_ledger_sync_tables.sql` | reversible | Ledger sync tables |
| `008_create_refund_snapshots_and_requests.sql` | reversible | Refund snapshot/request tables |
| `009_payment_escrow_reconciliation.sql` | forward-fix-only | Swaps payments/bookings status CHECKs and escrow-state constraints; sets `amount_stroops NOT NULL` |
| `010_reconciliation_refunds_receipts.sql` | reversible | Reconciliation checkpoint/refund/receipt tables |

New files added to that runner must carry the same safety header; the
backend validator can be pointed at the directory with
`bun run validate:migration-safety --dir <path> --lock <path>`.
