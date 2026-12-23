# Migration Runner Documentation

## Overview

The unified migration runner (`run-migrations.ts`) provides a single, authoritative way to apply database migrations with version tracking, checksum validation, and ordering guarantees.

## Authoritative Migration Location

**All migrations are now located in `apps/backend/database/migrations/`.**

The root-level `database/migrations/` directory contains legacy blockchain sync migrations that are **NOT** part of the main schema and should be migrated separately via their own runner.

## Usage

### Apply Pending Migrations

```bash
cd apps/backend
bun run database/run-migrations.ts
```

This will:
1. Connect to the database specified by `DATABASE_URL` environment variable
2. Create `schema_migrations` table if it doesn't exist
3. Validate checksums of all applied migrations
4. Apply pending migrations in canonical order
5. Record each migration with its checksum

### Dry Run (Preview)

```bash
bun run database/run-migrations.ts --dry-run
```

Shows which migrations would be applied without making changes.

### Environment Variables

- `DATABASE_URL` — PostgreSQL connection string (default: `postgresql://postgres:postgres@localhost:5432/postgres`)

## Safety metadata requirement

Every migration file carries a machine-readable **safety-metadata header**
before any SQL. The header is defined in
[`MIGRATIONS_NAMING.md`](./MIGRATIONS_NAMING.md) ("Migration safety metadata")
and classifies the migration's reversibility, risk, lock impact, backfill
strategy, data-loss impact, and recovery path:

```sql
-- migration: 00103_add_moderation_note_to_audit_logs
-- reversible: yes | no | forward-fix-only
-- risk: low | medium | high | critical
-- locking: none | ACCESS SHARE | … | ACCESS EXCLUSIVE
-- backfill: none | inline | batched-background | manual
-- data-loss: none | <what is affected>
-- recovery: none | restore-from-backup | forward-fix:<number> | manual-sql
-- reviewed-by: <github handle or automation>
-- reviewed-at: YYYY-MM-DD
```

Enforcement happens at **three layers**:

1. **CI** — the `validate-migrations` job runs
   `bun run validate:migration-safety` after the checksum-drift check. It
   validates the header (field presence, enum values, filename match) for
   every migration that is not yet locked in `migrations.lock.json`, and
   additionally rejects destructive DDL (`DROP TABLE/COLUMN`, `TRUNCATE`,
   type narrowing, `REVOKE`, `DROP POLICY`) unless the header declares
   `risk: high|critical`, a non-`none` `data-loss` description, and a named
   human reviewer (`reviewed-by: automation` is rejected for destructive
   changes). Already-applied (locked) migrations are grandfathered.
2. **Runner** — `run-migrations.ts` performs the same header validation on
   each pending migration immediately before applying it, so an unsafe file
   cannot be applied even when the runner is invoked outside CI. A violation
   aborts the run before any transaction is opened for that file.
3. **Classification record** — every existing migration is classified as
   reversible, forward-fix-only, or irreversible, with its operator recovery
   path, in
   [`MIGRATION_REVERSIBILITY.md`](./MIGRATION_REVERSIBILITY.md). Consult it
   before applying anything to a database that already holds user data.

The same validator can be pointed at the separate root-level blockchain
migration set:

```bash
bun run scripts/validate-migration-safety.ts --dir ../../database/migrations --lock ../../database/migrations.lock.json
```

### Header rules summary

| Field | Notes |
|---|---|
| `migration` | Must equal the filename without `.sql` |
| `reversible` | `yes` (undo by dropping created objects) · `forward-fix-only` (definition swap/domain widening/backfill — recover via a NEW migration) · `no` (invariant or data removal — backup + approved forward-fix plan required) |
| `risk` | Destructive changes require `high` or `critical`; `critical` + `data-loss` ≠ none requires a real `recovery` value |
| `locking` | Strongest lock the file acquires; `ACCESS EXCLUSIVE` on hot tables must be scheduled in the deploy window |
| `backfill` | Prefer `batched-background` for large tables; `inline` backfills must be bounded |
| `data-loss` / `recovery` | Name the affected table/rows and the restore or forward-fix path; record backup IDs in the release manifest |
| `reviewed-by` / `reviewed-at` | Human reviewer required for destructive changes |

## Features

- Safety-metadata header validation for every pending migration (see
  "Safety metadata requirement" above and `MIGRATION_REVERSIBILITY.md`)

### Version Tracking

The `schema_migrations` table tracks:
- Migration filename
- Numeric prefix for ordering
- SHA-256 checksum of file content
- Timestamp and user who applied it

### Checksum Validation

Before applying new migrations, the runner validates that all previously-applied migrations have matching checksums. This detects if a migration file has been modified after being applied.

**If a checksum mismatch is detected:**
- The runner will abort with a clear error message
- Never modify an applied migration file
- Create a new migration to make corrections

### Ordering Guarantees

Migrations with duplicate prefixes are applied in the canonical order defined in `MIGRATIONS_NAMING.md` and hardcoded in the runner. This ensures consistent schema state across all environments.

### Idempotency

Safe to run multiple times. The runner skips migrations that have already been applied (based on `schema_migrations` records).

### Transaction Safety

Each migration is wrapped in a transaction:
- If a migration fails, it rolls back automatically
- The runner aborts immediately on first failure
- No partial migrations are recorded

## CI/CD Integration

### Local Development

```bash
# In package.json
{
  "scripts": {
    "db:migrate": "bun run database/run-migrations.ts",
    "db:migrate:dry-run": "bun run database/run-migrations.ts --dry-run"
  }
}
```

### CI Pipeline

Add to `.github/workflows/ci.yml`:

```yaml
- name: Run database migrations
  env:
    DATABASE_URL: ${{ secrets.DATABASE_URL }}
  run: |
    cd apps/backend
    bun run database/run-migrations.ts
```

### Deployment

For production deployments:

1. **Always dry-run first** in staging with production data
2. Run `bun run database/run-migrations.ts` during deployment window
3. Monitor for errors; failed migrations roll back automatically
4. Verify with: `SELECT * FROM schema_migrations ORDER BY applied_at DESC LIMIT 10;`

## Migration Conflict Resolution

### Scenario: Root vs Backend Directories

The codebase previously had migrations in two locations:
- `apps/backend/database/migrations/` — main application schema
- `database/migrations/` — blockchain sync and ledger tables

**Resolution:**
- Main schema migrations remain in `apps/backend/database/migrations/`
- Root-level migrations are **separate** and handle blockchain sync only
- Use this runner for main schema
- Use a separate runner (TBD) for blockchain sync migrations

### Scenario: Duplicate Migration Names

The runner enforces canonical ordering for duplicate prefixes per `MIGRATIONS_NAMING.md`. If you encounter a migration not listed in the canonical order:

1. Check if it's already been applied to production
2. If yes: add it to the `DUPLICATE_PREFIX_ORDER` map in `run-migrations.ts`
3. If no: rename it to the next available prefix

## Schema State Validation

After running migrations, verify schema convergence:

```bash
# Generate schema dump
pg_dump -s "$DATABASE_URL" > schema-$(date +%Y%m%d).sql

# Compare with baseline
diff baseline-schema.sql schema-$(date +%Y%m%d).sql
```

Fresh and upgraded databases should produce identical schemas.

## Rollback Strategy

No automated rollback is provided. To revert a migration:

1. Create a new migration that undoes the change
2. Prefix it with the next available number
3. Apply via the runner

Manual rollback:

```sql
BEGIN;
-- Manually reverse the migration
DELETE FROM schema_migrations WHERE migration_name = '00075_schema_version_tracking';
COMMIT;
```

## Troubleshooting

### "Checksum mismatch" error

An applied migration file has been modified. This is a critical error.

**Resolution:**
1. Restore the original file from git history
2. If the change is intentional, create a new migration instead

### "Duplicate prefix found but no canonical order defined"

A new duplicate prefix was introduced without updating the runner.

**Resolution:**
1. Check `MIGRATIONS_NAMING.md` for the canonical order
2. Add the order to `DUPLICATE_PREFIX_ORDER` in `run-migrations.ts`

### "Migration file has been modified after being applied"

Similar to checksum mismatch. Never edit applied migrations.

**Resolution:**
1. Revert the file to its original state
2. Create a new migration with the correction

### "Safety metadata validation failed for <file>"

The pending migration lacks (or misdeclares) the required safety header, or a
critical-risk change with data-loss declares `recovery: none`.

**Resolution:**
1. Add the nine-field header documented in `MIGRATIONS_NAMING.md`, with
   `-- migration:` matching the filename.
2. For destructive DDL, set `risk: high|critical`, describe the affected
   table/rows in `data-loss`, name a real `recovery` path, and list a human
   reviewer in `reviewed-by` (`automation` is rejected).
3. Verify locally with `bun run validate:migration-safety` before pushing; CI
   runs the same check in the `validate-migrations` job.
4. Check the migration's class and recovery notes in
   `MIGRATION_REVERSIBILITY.md` before applying to any database with user
   data.

## Future Enhancements

- [ ] Automatic backup before migration
- [ ] Migration lock to prevent concurrent runs
- [ ] Slack/webhook notifications for production migrations
- [ ] Schema diff tool for validation
- [ ] Support for data migrations (separate from schema)
