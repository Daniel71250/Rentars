/**
 * Unit tests for the review moderation state machine (review.service.ts).
 *
 * State machine under test (migration 00067 + review.service.ts):
 *
 *   none ──report──▶ reported ──start──▶ under_review ──action──▶ action_taken
 *                        │                                     │  │
 *                        │                                     │  └─appeal─▶ appealed ─resolve─▶ resolved
 *                        │                                     └──── keep ────▶ resolved
 *                        └─ automation: report threshold ─▶ reported + hidden (never removed)
 *
 * Visibility ('visible'|'hidden'|'removed') is independent of
 * moderation_status ('pending'|'approved'|'rejected'). Only approved AND
 * visible reviews contribute to rating aggregates.
 *
 * Covers:
 *   - reportReview: policy-code validation, state transition, removed-review
 *     guard, per-reporter deduplication, report-row persistence, reporter
 *     audit attribution, and threshold automation (auto-hide attributed to
 *     the documented `automation` actor, with rating recalculation and a
 *     safe author notification)
 *   - startModeration: state transition, invalid-state guard, moderator audit
 *   - takeModerationAction: hide/remove/keep column effects, appeal deadline,
 *     moderator audit attribution, rating-summary upserts
 *   - submitAppeal: author guard, deadline enforcement (including the expired
 *     write), duplicate/conflict guards
 *   - resolveAppeal: approve restores visibility + rating contribution,
 *     deny keeps removal, no-pending-appeal conflict guard, audit attribution
 *   - getModerationQueue / getPendingAppeals
 *   - Aggregate recalculation: visibility filter applied to getAverageRating
 *   - Original content preservation in submitReview
 *   - Static route-guard net: every moderation/appeal-resolution endpoint in
 *     review.routes.ts must carry requireRole('admin'[, 'moderator']); report
 *     and appeal submission stay available to regular authenticated users.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, mock, beforeEach } from 'bun:test';

// ─── Captured side effects ───────────────────────────────────────────────────

interface WriteCall {
  table: string;
  kind: 'insert' | 'update' | 'upsert';
  payload: Record<string, unknown>;
}
const writes: WriteCall[] = [];
const auditCalls: Array<{
  actor: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  metadata?: Record<string, unknown>;
}> = [];
const notifCalls: Array<{ userId: string; type: string; data: Record<string, unknown> }> = [];

/** Toggles the moderation-policy reason validation mock. */
let policyReasonValid = true;

// ─── Table-aware Supabase mock ────────────────────────────────────────────────
//
// `from(table)` resolves through a per-table result queue; when the queue is
// exhausted a table-appropriate default is returned. Update/insert/upsert
// payloads are captured into `writes` so assertions can inspect exactly what
// the service persisted, independent of what a queued read returned.

type Result = { data: unknown; error: { message: string } | null };

const queues: Record<string, Result[]> = {
  reviews: [],
  reports: [],
  bookings: [],
  users: [],
  properties: [],
  property_rating_summaries: [],
};

const DEFAULTS: Record<string, Result> = {
  reviews: { data: [], error: null },
  reports: { data: null, error: null },
  bookings: { data: null, error: null },
  users: { data: [], error: null },
  properties: { data: [], error: null },
  property_rating_summaries: { data: [], error: null },
};

function resultFor(table: string): Result {
  const q = queues[table];
  if (q && q.length > 0) return q.shift()!;
  return DEFAULTS[table] ?? { data: null, error: null };
}

/** Seed per-table queued results (consumed in call order). */
function setQueue(table: string, results: Array<{ data: unknown; error?: { message: string } | null }>): void {
  queues[table] = results.map((r) => ({ data: r.data, error: r.error ?? null }));
}

function chain(table: string, result: Result) {
  const node: Record<string, unknown> = {};
  const capture = (kind: WriteCall['kind']) => (payload: Record<string, unknown>) => {
    writes.push({ table, kind, payload });
    return node;
  };
  node['select'] = mock(() => node);
  node['insert'] = mock(capture('insert'));
  node['update'] = mock(capture('update'));
  node['upsert'] = mock(capture('upsert'));
  node['delete'] = mock(() => node);
  for (const m of ['eq', 'neq', 'not', 'in', 'is', 'or', 'order', 'limit', 'single', 'maybeSingle']) {
    node[m] = mock(() => node);
  }
  node['then'] = (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return node;
}

const mockFrom = mock((table: string) => chain(table, resultFor(table)));

mock.module('../../src/config/supabase.js', () => ({
  supabase: { from: mockFrom },
}));

mock.module('../../src/services/notification.service.js', () => ({
  createNotification: mock(async (userId: string, type: string, data: Record<string, unknown>) => {
    notifCalls.push({ userId, type, data });
    return { success: true };
  }),
  shouldSendInApp: mock(async () => true),
}));

mock.module('../../src/services/cache.service.js', () => ({
  del: mock(async () => {}),
  get: mock(async () => null),
  set: mock(async () => {}),
  invalidatePattern: mock(async () => {}),
}));

mock.module('../../src/utils/sanitize.js', () => ({
  sanitizeLongText: mock((s: string) => s.trim()),
  sanitizeResponse: mock((s: string) => s.trim()),
}));

mock.module('../../src/services/auditLog.service.js', () => ({
  record: mock(
    async (
      actor: string,
      action: string,
      targetType: string,
      targetId?: string | null,
      metadata?: Record<string, unknown>,
    ) => {
      auditCalls.push({ actor, action, targetType, targetId, metadata });
      return { success: true };
    },
  ),
}));

// Policy validation is isolated from the database in these tests: the mock
// reports codes as valid/invalid per `policyReasonValid` without consuming
// any queued Supabase results.
mock.module('../../src/services/moderationPolicy.service.js', () => ({
  isValidReportReason: mock(async () => policyReasonValid),
  getCurrentModerationPolicy: mock(async () => ({
    success: true,
    data: { reasons: [], appealWindowDays: 14 },
  })),
}));

import {
  reportReview,
  startModeration,
  takeModerationAction,
  submitAppeal,
  resolveAppeal,
  approveReview,
  rejectReview,
  getModerationQueue,
  getPendingAppeals,
  getAverageRating,
  submitReview,
  REVIEW_AUTO_HIDE_REPORT_THRESHOLD,
} from '../../src/services/review.service.js';

// ─── Shared fixtures ─────────────────────────────────────────────────────────

const BASE_REVIEW = {
  id: 'r1',
  reviewer_id: 'u1',
  target_id: 'u2',
  property_id: 'p1',
  moderation_state: 'none',
  visibility: 'visible',
  moderation_status: 'approved',
};

function auditActions(): string[] {
  return auditCalls.map((a) => a.action);
}

function auditFor(action: string) {
  return auditCalls.find((a) => a.action === action);
}

function reviewsWrites(): WriteCall[] {
  return writes.filter((w) => w.table === 'reviews' && w.kind === 'update');
}

function summaryUpsert(): WriteCall | undefined {
  return writes.find((w) => w.table === 'property_rating_summaries' && w.kind === 'upsert');
}

function resetCaseState(): void {
  for (const t of Object.keys(queues)) queues[t] = [];
  writes.length = 0;
  auditCalls.length = 0;
  notifCalls.length = 0;
  policyReasonValid = true;
}

beforeEach(resetCaseState);

// ─── reportReview ────────────────────────────────────────────────────────────

describe('reportReview', () => {
  it('reports a visible review, persists the report row, and audits the reporter', async () => {
    const updated = { ...BASE_REVIEW, is_flagged: true, moderation_state: 'reported' };
    setQueue('reviews', [{ data: updated }, { data: updated }]);
    setQueue('reports', [
      { data: null }, // dedup lookup: no active report by this reporter
      { data: [] },   // threshold count after insert
    ]);

    const result = await reportReview('r1', 'u1', 'harassment', 'ongoing threats');
    expect(result.success).toBe(true);
    expect(result.data!.moderation_state).toBe('reported');

    // Report row persisted with the policy reason and pending status.
    const insert = writes.find((w) => w.table === 'reports' && w.kind === 'insert');
    expect(insert).toBeDefined();
    expect(insert!.payload).toMatchObject({
      target_type: 'review',
      target_id: 'r1',
      reporter_id: 'u1',
      reason: 'harassment',
      status: 'pending',
    });

    // Review flagged into the reported state without automation changes.
    const update = reviewsWrites()[0];
    expect(update.payload).toMatchObject({ is_flagged: true, flag_reason: 'harassment', moderation_state: 'reported' });
    expect(update.payload.visibility).toBeUndefined();
    expect(update.payload.moderation_policy_code).toBeUndefined();

    // Audit attribution: the report is attributed to the reporter.
    const entry = auditFor('review.report')!;
    expect(entry.actor).toBe('u1');
    expect(entry.targetType).toBe('review');
    expect(entry.targetId).toBe('r1');
  });

  it('rejects a reason code outside the policy taxonomy without any writes', async () => {
    policyReasonValid = false;
    setQueue('reviews', [{ data: { ...BASE_REVIEW } }]);

    const result = await reportReview('r1', 'u1', 'not_a_policy_code');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Unsupported report reason code');
    expect(writes.length).toBe(0);
    expect(auditCalls.length).toBe(0);
    // The queued review fetch must not even be consumed.
    expect(queues.reviews.length).toBe(1);
  });

  it('is idempotent per reporter: a duplicate active report writes nothing', async () => {
    setQueue('reviews', [{ data: { ...BASE_REVIEW } }]);
    setQueue('reports', [{ data: { id: 'existing-report' } }]); // dedup hit

    const result = await reportReview('r1', 'u1', 'spam');
    expect(result.success).toBe(true);
    expect(writes.length).toBe(0); // no insert, no review update
    expect(auditActions()).not.toContain('review.report');
  });

  it('auto-hides at the report threshold with an attributed automation audit entry', async () => {
    const updated = {
      ...BASE_REVIEW,
      is_flagged: true,
      moderation_state: 'reported',
      visibility: 'hidden',
      moderation_policy_code: 'report_threshold',
    };
    setQueue('reviews', [{ data: updated }, { data: updated }]);

    const activeReports = Array.from({ length: REVIEW_AUTO_HIDE_REPORT_THRESHOLD }, (_, i) => ({ id: `rep-${i}` }));
    setQueue('reports', [
      { data: null },          // dedup: no prior active report by this reporter
      { data: activeReports }, // threshold count includes the just-inserted row
    ]);

    const result = await reportReview('r1', 'u1', 'harassment');
    expect(result.success).toBe(true);

    const update = reviewsWrites()[0];
    expect(update.payload.visibility).toBe('hidden');
    expect(update.payload.moderation_status).toBeUndefined(); // automation never flips status
    expect(update.payload.moderation_policy_code).toBe('report_threshold');
    expect(update.payload.moderation_reason).toBe('auto_hidden_report_threshold');
    expect(String(update.payload.moderation_explanation)).toMatch(/temporarily hidden/i);

    // Reporter attribution + sentinel automation attribution with threshold metadata.
    expect(auditFor('review.report')!.actor).toBe('u1');
    const auto = auditFor('review.auto_hide')!;
    expect(auto.actor).toBe('automation');
    expect(auto.targetId).toBe('r1');
    expect(auto.metadata!.reportCount).toBe(REVIEW_AUTO_HIDE_REPORT_THRESHOLD);
    expect(auto.metadata!.threshold).toBe(REVIEW_AUTO_HIDE_REPORT_THRESHOLD);

    // The hidden review left the rating-eligible set: the summary was rewritten.
    const upsert = summaryUpsert();
    expect(upsert).toBeDefined();
    expect(upsert!.payload.property_id).toBe('p1');

    // The author received the safe public explanation.
    expect(
      notifCalls.some(
        (n) => n.userId === 'u1' && n.type === 'moderation_decision' && n.data.decision === 'hidden',
      ),
    ).toBe(true);
  });

  it('does not auto-hide below the report threshold', async () => {
    const updated = { ...BASE_REVIEW, moderation_state: 'reported' };
    setQueue('reviews', [{ data: updated }, { data: updated }]);
    setQueue('reports', [
      { data: null },
      { data: [{ id: 'only-one' }] }, // count below threshold
    ]);

    const result = await reportReview('r1', 'u1', 'spam');
    expect(result.success).toBe(true);
    expect(reviewsWrites()[0].payload.visibility).toBeUndefined();
    expect(auditActions()).not.toContain('review.auto_hide');
    expect(summaryUpsert()).toBeUndefined();
    expect(
      notifCalls.some((n) => n.type === 'moderation_decision'),
    ).toBe(false);
  });

  it('rejects reporting a removed review', async () => {
    setQueue('reviews', [
      { data: { ...BASE_REVIEW, moderation_state: 'resolved', visibility: 'removed' } },
    ]);
    const result = await reportReview('r1', 'u1', 'spam');
    expect(result.success).toBe(false);
    expect(result.error).toContain('removed');
    expect(writes.length).toBe(0);
  });

  it('returns error when review not found', async () => {
    setQueue('reviews', [{ data: null, error: { message: 'not found' } }]);
    const result = await reportReview('missing', 'u1', 'fraud');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Review not found');
  });
});

// ─── startModeration ─────────────────────────────────────────────────────────

describe('startModeration', () => {
  it('transitions a reported review to under_review and audits the moderator', async () => {
    const updated = { id: 'r1', moderation_state: 'under_review' };
    setQueue('reviews', [{ data: { moderation_state: 'reported' } }, { data: updated }]);

    const result = await startModeration('r1', 'mod1');
    expect(result.success).toBe(true);
    expect(result.data!.moderation_state).toBe('under_review');

    const entry = auditFor('review.start_moderation')!;
    expect(entry.actor).toBe('mod1');
    expect(entry.targetId).toBe('r1');
  });

  it('rejects starting moderation on an already-appealed review without writes', async () => {
    setQueue('reviews', [{ data: { moderation_state: 'appealed' } }]);
    const result = await startModeration('r1', 'mod1');
    expect(result.success).toBe(false);
    expect(result.error).toContain('appealed');
    expect(writes.length).toBe(0);
    expect(auditCalls.length).toBe(0);
  });

  it('returns error when review not found', async () => {
    setQueue('reviews', [{ data: null, error: null }]);
    const result = await startModeration('missing', 'mod1');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Review not found');
  });
});

// ─── takeModerationAction ────────────────────────────────────────────────────

describe('takeModerationAction', () => {
  const RATINGS = [{ rating: 2 }, { rating: 4 }]; // eligible set for summaries

  function seed(updated: Record<string, unknown>): void {
    // reviews queue: update-return row, aggregate compute rows, verify rows.
    setQueue('reviews', [
      { data: updated },
      { data: RATINGS },
      { data: RATINGS },
    ]);
  }

  it('hide: decouples visibility from moderation_status and recalculates the summary', async () => {
    const updated = { ...BASE_REVIEW, visibility: 'hidden', moderation_state: 'action_taken' };
    seed(updated);

    const result = await takeModerationAction('r1', 'mod1', 'hide', '2026-10-16.1', 'harassment', 'Harassment detected.');
    expect(result.success).toBe(true);
    expect(result.data!.visibility).toBe('hidden');

    const payload = reviewsWrites()[0].payload;
    expect(payload.visibility).toBe('hidden');
    expect(payload.moderation_status).toBe('pending');
    expect(payload.moderation_state).toBe('action_taken');
    expect(payload.moderation_policy_version).toBe('2026-10-16.1');
    expect(payload.moderation_policy_code).toBe('harassment');
    expect(payload.moderation_explanation).toBe('Harassment detected.');

    expect(auditFor('review.hide')!.actor).toBe('mod1');

    const upsert = summaryUpsert()!;
    expect(upsert.payload.property_id).toBe('p1');
    expect(upsert.payload.review_count).toBe(2);
    expect(upsert.payload.average_rating).toBe(3);
  });

  it('remove: marks rejected, sets the appeal window, and drops rating contribution', async () => {
    const updated = { ...BASE_REVIEW, visibility: 'removed', moderation_state: 'action_taken' };
    seed(updated);

    const result = await takeModerationAction('r1', 'mod1', 'remove', '2026-10-16.1', 'fraud');
    expect(result.success).toBe(true);
    expect(result.data!.visibility).toBe('removed');

    const payload = reviewsWrites()[0].payload;
    expect(payload.moderation_status).toBe('rejected');
    expect(payload.is_flagged).toBe(false);
    expect(payload.moderation_reason).toBe('fraud');
    const deadlineDays =
      (Date.parse(String(payload.appeal_deadline)) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(deadlineDays).toBeGreaterThanOrEqual(13);
    expect(deadlineDays).toBeLessThanOrEqual(15);

    expect(auditFor('review.remove')!.actor).toBe('mod1');
    const upsert = summaryUpsert()!;
    expect(upsert.payload.review_count).toBe(2);
  });

  it('keep: resolves as approved+visible and restores rating contribution', async () => {
    const updated = { ...BASE_REVIEW, visibility: 'visible', moderation_state: 'resolved', is_approved: true };
    seed(updated);

    const result = await takeModerationAction('r1', 'mod1', 'keep', '2026-10-16.1', 'spam');
    expect(result.success).toBe(true);
    expect(result.data!.visibility).toBe('visible');
    expect(result.data!.moderation_state).toBe('resolved');

    const payload = reviewsWrites()[0].payload;
    expect(payload.moderation_status).toBe('approved');
    expect(payload.visibility).toBe('visible');

    expect(auditFor('review.keep')!.actor).toBe('mod1');
    expect(summaryUpsert()!.payload.review_count).toBe(2);
  });

  it('fails closed for an unknown review id', async () => {
    setQueue('reviews', [{ data: null, error: null }]);
    const result = await takeModerationAction('r1', 'mod1', 'hide', '2026-10-16.1', 'spam');
    expect(result.success).toBe(false);
    expect(result.error).toBe('Review not found');
  });
});

// ─── Legacy approve/reject paths ─────────────────────────────────────────────

describe('approveReview / rejectReview', () => {
  const RATINGS = [{ rating: 5 }];

  it('approve is audited and the summary includes the review again', async () => {
    const updated = { ...BASE_REVIEW, moderation_state: 'resolved' };
    setQueue('reviews', [{ data: updated }, { data: RATINGS }, { data: RATINGS }]);

    const result = await approveReview('r1', 'mod1');
    expect(result.success).toBe(true);
    expect(reviewsWrites()[0].payload.moderation_status).toBe('approved');
    expect(auditFor('review.approve')!.actor).toBe('mod1');
    expect(summaryUpsert()!.payload.review_count).toBe(1);
  });

  it('reject records the explanation, appeal window, and summary exclusion', async () => {
    const updated = { ...BASE_REVIEW, moderation_state: 'action_taken', visibility: 'removed' };
    setQueue('reviews', [{ data: updated }, { data: RATINGS }, { data: RATINGS }]);

    const result = await rejectReview('r1', 'policy violation', 'mod1', '2026-10-16.1', 'fraud', 'fraudulent content');
    expect(result.success).toBe(true);

    const payload = reviewsWrites()[0].payload;
    expect(payload.moderation_status).toBe('rejected');
    expect(payload.visibility).toBe('removed');
    expect(payload.moderation_explanation).toBe('fraudulent content');
    expect(payload.moderation_policy_code).toBe('fraud');
    const deadlineDays =
      (Date.parse(String(payload.appeal_deadline)) - Date.now()) / (24 * 60 * 60 * 1000);
    expect(deadlineDays).toBeGreaterThanOrEqual(13);

    expect(auditFor('review.reject')!.actor).toBe('mod1');
    expect(summaryUpsert()!.payload.review_count).toBe(1);
  });
});

// ─── submitAppeal ─────────────────────────────────────────────────────────────

describe('submitAppeal', () => {
  function appealableRow(overrides: Record<string, unknown> = {}) {
    return {
      id: 'r1',
      reviewer_id: 'u1',
      target_id: 'u2',
      moderation_state: 'action_taken',
      appeal_status: 'none',
      appeal_deadline: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      ...overrides,
    };
  }

  it('rejects an empty appeal reason', async () => {
    const result = await submitAppeal('r1', 'u1', '  ');
    expect(result.success).toBe(false);
    expect(result.error).toContain('required');
  });

  it('rejects appeal by a non-reviewer (unauthorized appellant)', async () => {
    setQueue('reviews', [{ data: appealableRow() }]);
    const result = await submitAppeal('r1', 'other-user', 'I disagree');
    expect(result.success).toBe(false);
    expect(result.error).toContain('author');
    expect(writes.length).toBe(0);
  });

  it('rejects appeal when no moderation action was taken', async () => {
    setQueue('reviews', [{ data: appealableRow({ moderation_state: 'none' }) }]);
    const result = await submitAppeal('r1', 'u1', 'why');
    expect(result.success).toBe(false);
    expect(result.error).toContain('no moderation action to appeal');
    expect(writes.length).toBe(0);
  });

  it('rejects appeal when deadline has passed and marks it expired', async () => {
    setQueue('reviews', [
      { data: appealableRow({ appeal_deadline: new Date(Date.now() - 86_400_000).toISOString() }) },
      { data: { id: 'r1', appeal_status: 'expired' } }, // expiry update resolution
    ]);

    const result = await submitAppeal('r1', 'u1', 'I disagree');
    expect(result.success).toBe(false);
    expect(result.error).toContain('deadline');
    const payload = reviewsWrites()[0].payload;
    expect(payload.appeal_status).toBe('expired');
    expect(payload.moderation_state).toBeUndefined(); // expiry is not an outcome transition
  });

  it('rejects duplicate appeal when already pending (conflicting action)', async () => {
    setQueue('reviews', [
      { data: appealableRow({ moderation_state: 'appealed', appeal_status: 'pending' }) },
    ]);
    const result = await submitAppeal('r1', 'u1', 'I disagree');
    expect(result.success).toBe(false);
    expect(result.error).toContain('already pending');
    expect(writes.length).toBe(0);
  });

  it('rejects an already-resolved appeal', async () => {
    setQueue('reviews', [
      { data: appealableRow({ appeal_status: 'denied' }) },
    ]);
    const result = await submitAppeal('r1', 'u1', 'retry');
    expect(result.success).toBe(false);
    expect(result.error).toContain('already been appealed');
    expect(writes.length).toBe(0);
  });

  it('succeeds for a valid appeal by the review author within deadline', async () => {
    const deadline = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString();
    const updated = {
      id: 'r1',
      moderation_state: 'appealed',
      appeal_status: 'pending',
      appeal_reason: 'I disagree with the decision',
    };
    setQueue('reviews', [
      { data: appealableRow({ appeal_deadline: deadline }) },
      { data: updated },
    ]);

    const result = await submitAppeal('r1', 'u1', 'I disagree with the decision');
    expect(result.success).toBe(true);
    expect(result.data!.appeal_status).toBe('pending');

    const payload = reviewsWrites()[0].payload;
    expect(payload.moderation_state).toBe('appealed');
    expect(payload.appeal_reason).toBe('I disagree with the decision');
  });
});

// ─── resolveAppeal ────────────────────────────────────────────────────────────

describe('resolveAppeal', () => {
  const RATINGS = [{ rating: 5 }];

  function pendingAppealRow(visibility: string) {
    return {
      id: 'r1',
      reviewer_id: 'u1',
      target_id: 'u2',
      appeal_status: 'pending',
      visibility,
    };
  }

  it('refuses to resolve when no appeal is pending (conflicting action)', async () => {
    setQueue('reviews', [
      { data: { ...pendingAppealRow('visible'), appeal_status: 'none' } },
    ]);
    const result = await resolveAppeal('r1', 'mod1', true);
    expect(result.success).toBe(false);
    expect(result.error).toContain('No pending appeal');
    expect(writes.length).toBe(0);
    expect(auditCalls.length).toBe(0);
  });

  it('approved appeal restores visibility, is audited, and re-includes the review in ratings', async () => {
    const updated = {
      id: 'r1',
      reviewer_id: 'u1',
      target_id: 'u2',
      visibility: 'visible',
      moderation_state: 'resolved',
      appeal_status: 'approved',
    };
    setQueue('reviews', [
      { data: pendingAppealRow('removed') },
      { data: updated },
      { data: RATINGS },
      { data: RATINGS },
    ]);

    const result = await resolveAppeal('r1', 'mod1', true);
    expect(result.success).toBe(true);
    expect(result.data!.visibility).toBe('visible');
    expect(result.data!.appeal_status).toBe('approved');

    const payload = reviewsWrites()[0].payload;
    expect(payload.visibility).toBe('visible');
    expect(payload.moderation_status).toBe('approved');
    expect(payload.appeal_decided_by).toBe('mod1');
    expect(String(payload.appeal_decided_at)).toBeTruthy();

    expect(auditFor('appeal.approved')!.actor).toBe('mod1');
    const upsert = summaryUpsert()!;
    expect(upsert.payload.review_count).toBe(1);
    expect(upsert.payload.average_rating).toBe(5);
  });

  it('denied appeal keeps removal, is audited, and keeps the summary exclusion', async () => {
    const updated = {
      id: 'r1',
      reviewer_id: 'u1',
      target_id: 'u2',
      visibility: 'removed',
      moderation_state: 'resolved',
      appeal_status: 'denied',
    };
    setQueue('reviews', [
      { data: pendingAppealRow('removed') },
      { data: updated },
      { data: RATINGS },
      { data: RATINGS },
    ]);

    const result = await resolveAppeal('r1', 'mod1', false);
    expect(result.success).toBe(true);
    expect(result.data!.visibility).toBe('removed');
    expect(result.data!.appeal_status).toBe('denied');

    const payload = reviewsWrites()[0].payload;
    expect(payload.visibility).toBeUndefined(); // denial does not touch visibility
    expect(payload.appeal_status).toBe('denied');

    expect(auditFor('appeal.denied')!.actor).toBe('mod1');
    expect(summaryUpsert()!.payload.review_count).toBe(1);
  });

  it('a resolved appeal cannot be resolved again', async () => {
    setQueue('reviews', [
      { data: { ...pendingAppealRow('visible'), appeal_status: 'approved' } },
    ]);
    const again = await resolveAppeal('r1', 'mod1', true);
    expect(again.success).toBe(false);
    expect(again.error).toContain('No pending appeal');
  });

  it('returns error when review not found', async () => {
    setQueue('reviews', [{ data: null, error: null }]);
    const result = await resolveAppeal('missing', 'mod1', true);
    expect(result.success).toBe(false);
    expect(result.error).toBe('Review not found');
  });
});

// ─── Moderator queue reads ────────────────────────────────────────────────────

describe('getModerationQueue / getPendingAppeals', () => {
  it('getModerationQueue returns reviews in active moderation states', async () => {
    const queue = [
      { id: 'r1', moderation_state: 'reported' },
      { id: 'r2', moderation_state: 'under_review' },
    ];
    setQueue('reviews', [{ data: queue }]);
    const result = await getModerationQueue();
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(2);
  });

  it('getPendingAppeals returns only pending appeals', async () => {
    const appeals = [{ id: 'r3', appeal_status: 'pending' }];
    setQueue('reviews', [{ data: appeals }]);
    const result = await getPendingAppeals();
    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(1);
  });
});

// ─── Rating eligibility ───────────────────────────────────────────────────────

describe('getAverageRating — only visible reviews counted', () => {
  it('excludes hidden/removed reviews from the average', async () => {
    setQueue('reviews', [{ data: [{ rating: 4 }, { rating: 5 }] }]);
    const result = await getAverageRating('u1');
    expect(result.success).toBe(true);
    expect(result.data).toBe(4.5);
  });

  it('returns 0 when all reviews are hidden/removed (empty result)', async () => {
    setQueue('reviews', [{ data: [] }]);
    const result = await getAverageRating('u1');
    expect(result.success).toBe(true);
    expect(result.data).toBe(0);
  });
});

// ─── Original content preservation ────────────────────────────────────────────

describe('submitReview — original content preservation', () => {
  const PAST_CHECKOUT = '2024-01-01T00:00:00.000Z';

  it('stores original_comment and original_rating alongside displayed fields', async () => {
    const inserted = {
      id: 'r1', booking_id: 'b1', reviewer_id: 'u1', target_id: 'u2',
      rating: 4, comment: 'Great place',
      original_rating: 4, original_comment: 'Great place',
      property_id: 'p1',
    };
    setQueue('bookings', [
      { data: { id: 'b1', status: 'Completed', check_out: PAST_CHECKOUT, tenant_id: 'u1', host_id: 'u2', property_id: 'p1' } },
    ]);
    setQueue('reviews', [
      { data: null }, // eligibility: no existing review for this relationship
      { data: inserted }, // insert resolution
      { data: [{ rating: 4 }] }, // aggregate compute after insert
      { data: [{ rating: 4 }] }, // aggregate verify
    ]);

    const result = await submitReview('b1', 'u1', 'u2', 4, 'Great place');
    expect(result.success).toBe(true);
    expect(result.data!.original_rating).toBe(4);
    expect(result.data!.original_comment).toBe('Great place');

    const insert = writes.find((w) => w.table === 'reviews' && w.kind === 'insert');
    expect(insert!.payload.original_comment).toBe('Great place');
    expect(insert!.payload.original_rating).toBe(4);
  });
});

// ─── Route-level moderator authorization (static regression net) ───────────────

describe('review.routes.ts: moderator authorization guards', () => {
  const source = readFileSync(join(import.meta.dir, '../../src/routes/review.routes.ts'), 'utf-8');

  const GUARDED_ENDPOINTS = [
    '/moderation/flagged',
    '/moderation/pending',
    '/moderation/queue',
    '/moderation/appeals',
    '/:id/moderate',
    '/:id/approve',
    '/:id/reject',
    '/:id/moderation/start',
    '/:id/moderation-action',
    '/:id/appeal/resolve',
    '/ratings/reconcile',
    '/sync/reconcile',
  ];

  it('every moderation/appeal resolution route requires the admin/moderator role', () => {
    const missing: string[] = [];
    for (const endpoint of GUARDED_ENDPOINTS) {
      const idx = source.indexOf(`'${endpoint}'`);
      expect(idx).toBeGreaterThan(-1);
      const window = source.slice(idx, idx + 500);
      if (!/requireRole\(\s*'admin'(?:\s*,\s*'moderator')?\s*\)/.test(window)) {
        missing.push(endpoint);
      }
    }
    expect(missing).toEqual([]);
  });

  it('report and appeal submission stay reachable to regular authenticated users', () => {
    for (const endpoint of ['/:id/report', '/:id/appeal']) {
      const idx = source.indexOf(`'${endpoint}'`);
      expect(idx).toBeGreaterThan(-1);
      const window = source.slice(idx, idx + 400);
      expect(/authenticate/.test(window)).toBe(true);
      expect(/requireRole/.test(window)).toBe(false);
    }
  });
});
