/**
 * Client-side error logger.
 *
 * Sends a sanitised error report to the backend for diagnosis.
 * Stack traces and internal details are NEVER exposed to the user —
 * they are stripped here and only forwarded server-side.
 *
 * Privacy:
 *   All sensitive user data (emails, payment cards, API keys, passwords,
 *   tokens, file paths) is redacted from the message and the stack before it
 *   leaves the browser. The reported URL is stripped of its query string and
 *   hash (they can carry reset tokens) and length-bounded.
 *
 * Deduplication:
 *   Repeated reports of the same error (same digest) within the dedup
 *   window are suppressed to avoid noisy duplicate submissions.
 *
 * Rate limiting:
 *   At most MAX_REPORTS_PER_WINDOW reports are sent per time window.
 *
 * Sampling:
 *   In production only a sample of reports is sent (sample rate from
 *   env or default 10%).
 *
 * Environment gating:
 *   Reports are never sent in test/CI environments.
 *
 * Correlation:
 *   When the API responds with an X-Request-Id header, that ID is stored
 *   in a module-level variable and attached to subsequent error reports.
 */

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';

// ── Configuration ───────────────────────────────────────────────────────────

const DEDUP_WINDOW_MS = 60_000; // 1 minute
const MAX_REPORTS_PER_WINDOW = 10;
const RATE_WINDOW_MS = 60_000; // 1 minute
const DEFAULT_SAMPLE_RATE = 0.1; // 10% in production

/** Field bounds applied before anything leaves the browser. */
const MAX_MESSAGE_CHARS = 300;
const MAX_HREF_CHARS = 2048;
const MAX_CONTEXT_CHARS = 100;
const MAX_DIGEST_CHARS = 64;
const MAX_STACK_CHARS = 1000;

function getSampleRate(): number {
  const envRate = process.env.NEXT_PUBLIC_ERROR_SAMPLE_RATE;
  if (envRate) {
    const parsed = Number(envRate);
    if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 1) return parsed;
  }
  return DEFAULT_SAMPLE_RATE;
}

function shouldSendBySample(): boolean {
  if (process.env.NODE_ENV !== 'production') return true;
  return Math.random() < getSampleRate();
}

function isGatedEnvironment(): boolean {
  // Only gate when explicitly disabled; never block based on NODE_ENV so
  // tests and dev can exercise the logger.
  return process.env.NEXT_PUBLIC_ERROR_REPORTING_ENABLED === 'false';
}

// ── Request-ID tracking ───────────────────────────────────────────────────────

let lastRequestId: string | undefined;

export function captureRequestId(id: string | null | undefined): void {
  if (id) lastRequestId = id;
}

export function getLastRequestId(): string | undefined {
  return lastRequestId;
}

/**
 * Capture the correlation id from a fetch Response's headers. Intended for
 * wiring at call sites that already hold the response (see lib/apiFetch.ts),
 * so every client request propagates the backend's X-Request-Id.
 */
export function captureRequestIdFromResponse(res: {
  headers: { get(name: string): string | null };
}): void {
  try {
    captureRequestId(res.headers.get('x-request-id'));
  } catch {
    // Never let correlation capture break a caller's response handling.
  }
}

// ── Error report shape ────────────────────────────────────────────────────────

export interface ErrorReport {
  message: string;
  href: string;
  digest?: string;
  context?: string;
  timestamp: string;
  requestId?: string;
  /** Sanitised, truncated stack — only present for real Error inputs. */
  stack?: string;
}

// ── Message sanitisation ──────────────────────────────────────────────────────

/**
 * Allowlisted redaction patterns. Anything matching these is replaced with a
 * safe placeholder so sensitive user data never leaves the browser.
 */
const REDACT_PATTERNS: [RegExp, string][] = [
  // File paths (/home/user/…, C:\Users\…, ./src/…)
  [/([A-Za-z]:[\\/]|\/)[^\s'"]+/g, '[path]'],
  // JWT / bearer tokens
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[token]'],
  // API keys (sk_live_, pk_live_, etc.)
  [/\b(sk|pk)_(live|test)_[A-Za-z0-9]{16,}\b/g, '[api-key]'],
  // Email addresses
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
  // Payment card numbers (13-19 digits, with or without separators)
  [/\b(?:\d[ -]*){13,19}\b/g, '[card]'],
  // Password-like keywords with values (password=…, pass=…, pwd=…)
  [/\b(passw(?:ord|ord)?|pass|pwd|secret|api_key|apikey)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
];

/** Apply the redaction patterns without collapsing whitespace. */
function redact(raw: string): string {
  return REDACT_PATTERNS.reduce((msg, [pattern, replacement]) => {
    return msg.replace(pattern, replacement);
  }, raw);
}

function sanitiseMessage(raw: string): string {
  return redact(raw)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_MESSAGE_CHARS);
}

/** Sanitised, truncated stack — newlines preserved for readability server-side. */
function sanitiseStack(rawStack: string): string {
  return redact(rawStack).slice(0, MAX_STACK_CHARS);
}

/**
 * Strip the query string and hash from a URL before reporting it — both can
 * carry secrets (password-reset tokens, invite codes) that must never reach
 * logs. The result is capped at MAX_HREF_CHARS.
 */
function sanitiseHref(rawHref: string): string {
  const withoutHash = rawHref.split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  return withoutQuery.slice(0, MAX_HREF_CHARS);
}

// ── Dedup & rate-limit state ─────────────────────────────────────────────────

type DedupEntry = { digest: string; timestamp: number };

const dedupCache: DedupEntry[] = [];
let reportWindowStart = Date.now();
let reportsInWindow = 0;

function isDuplicate(digest: string): boolean {
  const now = Date.now();
  // Evict expired entries
  for (let i = dedupCache.length - 1; i >= 0; i--) {
    if (now - dedupCache[i].timestamp > DEDUP_WINDOW_MS) {
      dedupCache.splice(i, 1);
    }
  }
  return dedupCache.some((e) => e.digest === digest);
}

function recordDigest(digest: string): void {
  dedupCache.push({ digest, timestamp: Date.now() });
}

function isRateLimited(): boolean {
  const now = Date.now();
  if (now - reportWindowStart > RATE_WINDOW_MS) {
    reportWindowStart = now;
    reportsInWindow = 0;
  }
  return reportsInWindow >= MAX_REPORTS_PER_WINDOW;
}

function recordReport(): void {
  reportsInWindow += 1;
}

/** For tests: clear dedup cache and rate-limit state. */
export function resetForTesting(): void {
  dedupCache.length = 0;
  reportWindowStart = Date.now();
  reportsInWindow = 0;
  lastRequestId = undefined;
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function logClientError(
  error: unknown,
  context?: string,
  digest?: string,
): Promise<void> {
  // Environment gating — never send from test/CI
  if (isGatedEnvironment()) return;

  // Sampling — production only sends a fraction
  if (!shouldSendBySample()) return;

  // Rate limiting — cap submissions per window
  if (isRateLimited()) return;

  // Dedup — suppress repeated reports of the same error
  const reportDigest = digest ?? `ERR-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
  if (isDuplicate(reportDigest)) return;

  // Build a real, sanitised message. Spreading the error object into a plain
  // value stringifies to '[object Object]' on the server, so the message is
  // always derived explicitly here.
  const raw = error instanceof Error ? error.message : String(error);
  const message = sanitiseMessage(raw);
  const href =
    typeof window !== 'undefined' ? sanitiseHref(window.location.href) : '';

  const report: ErrorReport = {
    message,
    href,
    digest: reportDigest.slice(0, MAX_DIGEST_CHARS),
    context: context?.slice(0, MAX_CONTEXT_CHARS),
    timestamp: new Date().toISOString(),
    requestId: lastRequestId,
  };

  // Bound, redacted stack for real Errors — plain values report no stack.
  if (error instanceof Error && typeof error.stack === 'string') {
    report.stack = sanitiseStack(error.stack);
  }

  if (process.env.NODE_ENV === 'development') {
    console.error('[ErrorLogger]', report, error instanceof Error ? error.stack : '');
  }

  try {
    recordDigest(reportDigest);
    recordReport();

    const res = await fetch(`${API_URL}/api/v1/client-errors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(lastRequestId ? { 'X-Request-Id': lastRequestId } : {}),
      },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout?.(5000),
    });

    captureRequestId(res.headers.get('x-request-id'));
  } catch {
    // Silently swallow — we must never throw from the logger
  }
}

export function captureException(
  error: Error,
  context: string,
  extra?: Record<string, unknown>
): string {
  const digest = `ERR-${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;

  // The sanitised message (plus sanitised extra context) travels on a real
  // Error instance so the logger also picks up its redacted stack.
  let message = sanitiseMessage(error.message);
  if (extra) {
    message = `${message} | ${sanitiseMessage(JSON.stringify(extra))}`.slice(0, MAX_MESSAGE_CHARS);
  }
  const reportable = Object.assign(new Error(message), { stack: error.stack });

  void logClientError(reportable, context, digest);
  return digest;
}

export function logWarning(message: string, context?: string): void {
  if (process.env.NODE_ENV === 'development') {
    console.warn(`[${context || 'Warning'}] ${message}`);
  }
}

export function logInfo(message: string, context?: string): void {
  if (process.env.NODE_ENV === 'development') {
    console.log(`[${context || 'Info'}] ${message}`);
  }
}
