#!/usr/bin/env bun
/**
 * validate-migration-safety.ts
 *
 * Checks that every new migration file (those not already in
 * migrations.lock.json) carries the required safety-metadata header block
 * defined in MIGRATIONS_NAMING.md.
 *
 * Rules enforced:
 *   1. All nine header fields are present and non-empty.
 *   2. `migration` matches the filename (without .sql).
 *   3. `reversible` is one of: yes | no | forward-fix-only
 *   4. `risk` is one of: low | medium | high | critical
 *   5. `locking` is one of the seven Postgres lock modes or "none".
 *   6. `backfill` is one of: none | inline | batched-background | manual
 *   7. `data-loss` is "none" or a non-empty description.
 *   8. `recovery` is "none" or a non-empty description.
 *   9. Destructive DDL (DROP TABLE/COLUMN, TRUNCATE, ALTER … TYPE narrowing,
 *      REVOKE, DROP POLICY) requires risk=high|critical AND data-loss≠none
 *      AND reviewed-by≠automation.
 *  10. risk=critical with data-loss≠none requires recovery≠none.
 *
 * "New" means: the filename is NOT present in
 * apps/backend/database/migrations.lock.json.  Already-applied migrations are
 * grandfathered and never checked (they cannot be edited without triggering the
 * checksum validator).
 *
 * Exit codes:
 *   0 — all checks pass (or --dry-run)
 *   1 — one or more violations found
 *
 * Flags:
 *   --dry-run      Report findings but always exit 0.
 *   --all          Check ALL migrations, not just new ones.
 *   --dir <path>   Override the migrations directory.
 *   --lock <path>  Override the lock file path.
 *   --json         Emit machine-readable JSON to stdout instead of human report.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Configuration ────────────────────────────────────────────────────────────

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const argAt = (flag: string) => {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 ? process.argv[idx + 1] : undefined;
};

const DRY_RUN = process.argv.includes('--dry-run');
const CHECK_ALL = process.argv.includes('--all');
const JSON_OUTPUT = process.argv.includes('--json');

const MIGRATIONS_DIR =
  argAt('--dir') ??
  path.resolve(__dirname, '../database/migrations');

const LOCK_FILE =
  argAt('--lock') ??
  path.resolve(__dirname, '../database/migrations.lock.json');

// ─── Constants ────────────────────────────────────────────────────────────────

const REQUIRED_FIELDS = [
  'migration',
  'reversible',
  'risk',
  'locking',
  'backfill',
  'data-loss',
  'recovery',
  'reviewed-by',
  'reviewed-at',
] as const;

type RequiredField = (typeof REQUIRED_FIELDS)[number];

const VALID_REVERSIBLE = new Set(['yes', 'no', 'forward-fix-only']);
const VALID_RISK = new Set(['low', 'medium', 'high', 'critical']);
const VALID_LOCKING = new Set([
  'none',
  'access share',
  'row share',
  'row exclusive',
  'share update exclusive',
  'share',
  'share row exclusive',
  'exclusive',
  'access exclusive',
]);
const VALID_BACKFILL = new Set(['none', 'inline', 'batched-background', 'manual']);

/**
 * Patterns for DDL statements that are considered destructive.
 * Each entry carries a human-readable label used in diagnostics.
 */
const DESTRUCTIVE_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: 'DROP TABLE', pattern: /\bDROP\s+TABLE\b/i },
  { label: 'DROP COLUMN', pattern: /\bDROP\s+COLUMN\b/i },
  { label: 'TRUNCATE', pattern: /\bTRUNCATE\b/i },
  {
    label: 'ALTER COLUMN TYPE (potential narrowing)',
    pattern: /\bALTER\s+COLUMN\b.*\bTYPE\b/i,
  },
  { label: 'DROP CONSTRAINT', pattern: /\bDROP\s+CONSTRAINT\b/i },
  { label: 'REVOKE', pattern: /\bREVOKE\b/i },
  { label: 'DROP POLICY', pattern: /\bDROP\s+POLICY\b/i },
  { label: 'DROP INDEX (non-concurrent)', pattern: /\bDROP\s+INDEX\b(?!\s+CONCURRENTLY)/i },
];

// ─── Types ────────────────────────────────────────────────────────────────────

interface ParsedHeader {
  fields: Partial<Record<RequiredField, string>>;
}

interface FileFinding {
  filename: string;
  errors: string[];
  warnings: string[];
  destructiveDdl: string[];
}

interface ValidationSummary {
  checkedFiles: number;
  skippedFiles: number;
  errorFiles: number;
  findings: FileFinding[];
  valid: boolean;
}

// ─── Header parser ────────────────────────────────────────────────────────────

/**
 * Parse the leading comment block of a migration file.
 *
 * Lines of the form `-- key: value` are extracted.  Parsing stops at the first
 * non-comment line so the SQL body is never read by the header parser.
 */
function parseHeader(content: string): ParsedHeader {
  const fields: Partial<Record<RequiredField, string>> = {};

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    // Stop at the first non-comment, non-blank line.
    if (line.length > 0 && !line.startsWith('--')) break;
    if (!line.startsWith('--')) continue;

    // Strip leading `-- ` and split on the first `:`.
    const body = line.replace(/^--\s*/, '');
    const colonIdx = body.indexOf(':');
    if (colonIdx === -1) continue;

    const key = body.slice(0, colonIdx).trim().toLowerCase() as RequiredField;
    const value = body.slice(colonIdx + 1).trim();

    if ((REQUIRED_FIELDS as readonly string[]).includes(key)) {
      fields[key] = value;
    }
  }

  return { fields };
}

// ─── Destructive DDL detector ─────────────────────────────────────────────────

/**
 * Return labels for every destructive DDL pattern found in the SQL body.
 * The header comment block (leading `--` lines) is excluded so a comment
 * mentioning "DROP TABLE" does not trigger a false positive.
 */
function detectDestructiveDdl(content: string): string[] {
  // Strip the leading header comment block before scanning.
  const bodyLines: string[] = [];
  let headerDone = false;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!headerDone) {
      if (line.length === 0 || line.startsWith('--')) continue;
      headerDone = true;
    }
    bodyLines.push(rawLine);
  }
  const body = bodyLines.join('\n');

  const found: string[] = [];
  for (const { label, pattern } of DESTRUCTIVE_PATTERNS) {
    if (pattern.test(body)) {
      found.push(label);
    }
  }
  return found;
}

// ─── Single-file validator ────────────────────────────────────────────────────

function validateFile(filename: string, content: string): FileFinding {
  const finding: FileFinding = {
    filename,
    errors: [],
    warnings: [],
    destructiveDdl: [],
  };

  const { fields } = parseHeader(content);
  const baseName = filename.replace(/\.sql$/, '');

  // ── 1. All fields present ────────────────────────────────────────────────
  for (const field of REQUIRED_FIELDS) {
    if (!fields[field] || fields[field]!.trim().length === 0) {
      finding.errors.push(`Missing required header field: "${field}"`);
    }
  }

  // If the header is completely absent, stop — further checks would all fire
  // on undefined values and obscure the root cause.
  if (finding.errors.length === REQUIRED_FIELDS.length) {
    finding.errors = ['No safety-metadata header found. Add the header block described in MIGRATIONS_NAMING.md.'];
    return finding;
  }

  // ── 2. migration matches filename ───────────────────────────────────────
  if (fields.migration && fields.migration !== baseName) {
    finding.errors.push(
      `Header "migration: ${fields.migration}" does not match filename "${baseName}". ` +
        'Update the migration field or rename the file.',
    );
  }

  // ── 3. Enum fields ────────────────────────────────────────────────────────
  if (fields.reversible && !VALID_REVERSIBLE.has(fields.reversible)) {
    finding.errors.push(
      `Invalid "reversible" value "${fields.reversible}". Must be one of: ${[...VALID_REVERSIBLE].join(' | ')}`,
    );
  }

  if (fields.risk && !VALID_RISK.has(fields.risk)) {
    finding.errors.push(
      `Invalid "risk" value "${fields.risk}". Must be one of: ${[...VALID_RISK].join(' | ')}`,
    );
  }

  if (fields.locking && !VALID_LOCKING.has(fields.locking.toLowerCase())) {
    finding.errors.push(
      `Invalid "locking" value "${fields.locking}". Must be one of: ${[...VALID_LOCKING].join(' | ')}`,
    );
  }

  if (fields.backfill && !VALID_BACKFILL.has(fields.backfill)) {
    finding.errors.push(
      `Invalid "backfill" value "${fields.backfill}". Must be one of: ${[...VALID_BACKFILL].join(' | ')}`,
    );
  }

  // ── 4. Destructive DDL checks ─────────────────────────────────────────────
  const destructive = detectDestructiveDdl(content);
  finding.destructiveDdl = destructive;

  if (destructive.length > 0) {
    const risk = fields.risk ?? '';
    const dataLoss = fields['data-loss'] ?? '';
    const reviewedBy = fields['reviewed-by'] ?? '';

    if (risk !== 'high' && risk !== 'critical') {
      finding.errors.push(
        `Destructive DDL detected (${destructive.join(', ')}) but risk="${risk}". ` +
          'Destructive migrations must have risk=high or risk=critical.',
      );
    }

    if (dataLoss === 'none' || dataLoss.trim() === '') {
      finding.errors.push(
        `Destructive DDL detected (${destructive.join(', ')}) but data-loss="none". ` +
          'Describe which table/column/rows are affected.',
      );
    }

    if (reviewedBy === 'automation') {
      finding.errors.push(
        `Destructive DDL detected (${destructive.join(', ')}) but reviewed-by="automation". ` +
          'Destructive migrations require a named human reviewer.',
      );
    }
  }

  // ── 5. Critical risk requires recovery path ───────────────────────────────
  const risk = fields.risk ?? '';
  const dataLoss = fields['data-loss'] ?? '';
  const recovery = fields.recovery ?? '';

  if (risk === 'critical' && dataLoss !== 'none' && recovery === 'none') {
    finding.errors.push(
      'risk=critical with data-loss≠none requires a non-"none" recovery value. ' +
        'Document restore-from-backup or forward-fix procedure.',
    );
  }

  // ── 6. Warnings ────────────────────────────────────────────────────────────

  // Warn if reversible=no but no backup instruction in recovery
  if (
    fields.reversible === 'no' &&
    recovery !== 'none' &&
    !recovery.toLowerCase().includes('backup') &&
    !recovery.toLowerCase().includes('forward-fix') &&
    !recovery.toLowerCase().includes('restore')
  ) {
    finding.warnings.push(
      'reversible=no but recovery does not mention "backup", "restore", or "forward-fix". ' +
        'Consider being explicit about the recovery path.',
    );
  }

  // Warn about inline backfill on critical tables
  if (fields.backfill === 'inline' && risk === 'high') {
    finding.warnings.push(
      'backfill=inline with risk=high may cause long table locks. ' +
        'Consider batched-background to reduce lock duration.',
    );
  }

  return finding;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

function loadLockedFiles(): Set<string> {
  if (!fs.existsSync(LOCK_FILE)) return new Set();
  const raw = fs.readFileSync(LOCK_FILE, 'utf-8');
  const lock = JSON.parse(raw) as Record<string, string>;
  return new Set(Object.keys(lock));
}

function run(): ValidationSummary {
  if (!fs.existsSync(MIGRATIONS_DIR)) {
    console.error(`\nFatal: migrations directory not found: ${MIGRATIONS_DIR}`);
    process.exit(1);
  }

  const lockedFiles = loadLockedFiles();

  const allSql = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const toCheck = CHECK_ALL
    ? allSql
    : allSql.filter((f) => !lockedFiles.has(f));

  const skipped = allSql.length - toCheck.length;

  const findings: FileFinding[] = [];

  for (const filename of toCheck) {
    const filepath = path.join(MIGRATIONS_DIR, filename);
    const content = fs.readFileSync(filepath, 'utf-8');
    const finding = validateFile(filename, content);
    if (finding.errors.length > 0 || finding.warnings.length > 0) {
      findings.push(finding);
    }
  }

  const errorFiles = findings.filter((f) => f.errors.length > 0).length;

  return {
    checkedFiles: toCheck.length,
    skippedFiles: skipped,
    errorFiles,
    findings,
    valid: errorFiles === 0,
  };
}

function printHumanReport(summary: ValidationSummary): void {
  if (DRY_RUN) {
    console.log('\n[DRY RUN] Findings reported but exit code will be 0.\n');
  }

  console.log(`\n📋 Migration safety validator`);
  console.log(`   Checked : ${summary.checkedFiles} file(s)`);
  console.log(`   Skipped : ${summary.skippedFiles} already-applied (locked) file(s)`);
  console.log(`   Errors  : ${summary.errorFiles} file(s)\n`);

  if (summary.findings.length === 0) {
    console.log('✅ All new migration files pass safety checks.\n');
    return;
  }

  for (const f of summary.findings) {
    const hasErrors = f.errors.length > 0;
    const icon = hasErrors ? '❌' : '⚠️ ';
    console.log(`${icon} ${f.filename}`);

    if (f.destructiveDdl.length > 0) {
      console.log(`   Destructive DDL: ${f.destructiveDdl.join(', ')}`);
    }
    for (const err of f.errors) {
      console.log(`   ERROR  : ${err}`);
    }
    for (const warn of f.warnings) {
      console.log(`   WARN   : ${warn}`);
    }
    console.log('');
  }

  if (!summary.valid && !DRY_RUN) {
    console.error(
      '❌ One or more new migration files are missing required safety metadata.\n' +
        '   See MIGRATIONS_NAMING.md for the header format.\n',
    );
  }
}

const summary = run();

if (JSON_OUTPUT) {
  process.stdout.write(
    JSON.stringify(
      {
        ...summary,
        generatedAt: new Date().toISOString(),
        lockFile: LOCK_FILE,
        migrationsDir: MIGRATIONS_DIR,
        checkAll: CHECK_ALL,
      },
      null,
      2,
    ) + '\n',
  );
} else {
  printHumanReport(summary);
}

process.exit(summary.valid || DRY_RUN ? 0 : 1);
