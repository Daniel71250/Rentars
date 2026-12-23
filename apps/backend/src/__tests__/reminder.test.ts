/**
 * Tests for Feature C — Booking Reminder Scheduler
 *
 * Covers:
 *  1. markReminderSent — inserts a row; treats unique violation as already-sent
 *  2. isReminderSent — checks existence without inserting
 *  3. runReminderScheduler — sends reminders once, skips on re-run (dedup),
 *     respects notification preferences
 *  4. isInQuietHours — quiet-window evaluation (wrap-midnight, same-day,
 *     timezone handling, invalid timezone fallback)
 *  5. Scheduler quiet-hours integration — defers without consuming idempotency slot
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  markReminderSent,
  isReminderSent,
  runReminderScheduler,
  getLeadTimeHours,
  isInQuietHours,
  localDateTimeToUtc,
  isLocalAnchorDue,
  computeScheduleVersion,
  resolveSourceTimezone,
} from '../services/reminder.service.js';
import type { NotificationPreferences } from '../services/notification.service.js';

// ─── Supabase mock ────────────────────────────────────────────────────────────

const mockUpsert      = vi.fn();
const mockMaybeSingle = vi.fn();
const mockCurrentBookingMaybeSingle = vi.fn();
const mockSingle      = vi.fn();
const mockSelectEqEq  = vi.fn(() => ({ maybeSingle: mockMaybeSingle }));
const mockSelectEq    = vi.fn(() => ({
  maybeSingle: mockMaybeSingle,
  eq: mockSelectEqEq,
}));
mockSelectEqEq.mockImplementation(() => ({
  maybeSingle: mockMaybeSingle,
  eq: mockSelectEqEq,
}));

// Terminal resolved value for any booking query that doesn't have an explicit
// mockResolvedValueOnce set (e.g. payment-deadline / dispute queries in tests
// that only care about check-in/check-out behaviour).
const EMPTY_BOOKINGS = Promise.resolve({ data: [], error: null });

const mockNot = vi.fn();

// mockLte is both chainable (returns { not: mockNot }) AND directly awaitable
// (falls back to an empty result).  Object.assign attaches .not onto a Promise
// so `await chain.lte(...)` resolves to EMPTY_BOOKINGS while
// `chain.lte(...).not(...)` still works via the mocked mockNot.
const makeLteResult = () =>
  Object.assign(Promise.resolve({ data: [], error: null }), { not: mockNot });
const mockLte   = vi.fn(makeLteResult);
const mockGte   = vi.fn(() => ({ lte: mockLte }));

// eq() used by processPaymentDeadlineReminders / processDisputeReminders
const mockBookingEq = vi.fn(() => ({
  gte: mockGte,
  lte: mockLte,
  maybeSingle: mockCurrentBookingMaybeSingle,
}));
const mockBookingSelect = vi.fn(() => ({ gte: mockGte, eq: mockBookingEq }));

const mockFrom = vi.fn((table: string) => {
  if (table === 'booking_reminders') {
    return {
      upsert: mockUpsert,
      select: vi.fn(() => ({ eq: mockSelectEq })),
    };
  }
  if (table === 'bookings') {
    return { select: mockBookingSelect };
  }
  if (table === 'users') {
    return { select: vi.fn(() => ({ eq: vi.fn(() => ({ single: mockSingle })) })) };
  }
  return { select: vi.fn(() => ({ eq: vi.fn(() => ({ single: mockSingle })) })) };
});

vi.mock('../config/supabase.js', () => ({
  supabase: { from: mockFrom },
}));

// ─── Notification service mock ────────────────────────────────────────────────

const mockCreateNotificationWithEmail = vi.fn();
const mockGetPreferences              = vi.fn();

vi.mock('../services/notification.service.js', () => ({
  createNotificationWithEmail: mockCreateNotificationWithEmail,
  getPreferences:              mockGetPreferences,
}));

// Default pref: all enabled
mockGetPreferences.mockResolvedValue({
  success: true,
  data: { email_notifications: true, push_notifications: true, notification_types: {} },
});

// Default email fetch: return a fake email
mockSingle.mockResolvedValue({ data: { email: 'user@example.com' }, error: null });

// ─── markReminderSent ─────────────────────────────────────────────────────────

describe('markReminderSent()', () => {
  beforeEach(() => vi.clearAllMocks());

  it('persists the sent reminder with its UTC schedule and idempotency key', async () => {
    mockUpsert.mockResolvedValueOnce({ error: null });
    const scheduledFor = new Date('2027-03-28T07:00:00.000Z');
    const result = await markReminderSent(
      'booking-1',
      'checkin_tenant',
      123,
      scheduledFor,
      'Europe/Berlin',
    );
    expect(result).toBe(true);
    expect(mockUpsert).toHaveBeenCalledOnce();
    expect(mockUpsert.mock.calls[0][0]).toMatchObject({
      schedule_version: 123,
      idempotency_key: 'booking-1:checkin_tenant:123',
      status: 'sent',
      scheduled_utc: scheduledFor.toISOString(),
      source_timezone: 'Europe/Berlin',
    });
  });

  it('returns false on a unique_violation', async () => {
    mockUpsert.mockResolvedValueOnce({ error: { code: '23505', message: 'unique' } });
    const result = await markReminderSent('booking-1', 'checkin_tenant', 123);
    expect(result).toBe(false);
  });

  it('throws on unexpected DB errors', async () => {
    mockUpsert.mockResolvedValueOnce({ error: { code: '42P01', message: 'relation missing' } });
    await expect(markReminderSent('booking-1', 'checkin_tenant', 123)).rejects.toThrow('relation missing');
  });
});

// ─── isReminderSent ───────────────────────────────────────────────────────────

describe('isReminderSent()', () => {
  beforeEach(() => vi.clearAllMocks());

  it('returns true when a row exists', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: { id: 'row-1' }, error: null });
    const result = await isReminderSent('booking-1', 'checkin_tenant', 123);
    expect(result).toBe(true);
  });

  it('returns false when no row exists', async () => {
    mockMaybeSingle.mockResolvedValueOnce({ data: null, error: null });
    const result = await isReminderSent('booking-1', 'checkin_tenant', 123);
    expect(result).toBe(false);
  });
});

// ─── runReminderScheduler ─────────────────────────────────────────────────────

/** Build a minimal booking row returned by the Supabase query mock. */
function makeBookingRow(id = 'booking-1') {
  const eventDate = new Date().toISOString().slice(0, 10);
  return {
    id,
    tenant_id:  'tenant-1',
    check_in:   eventDate,
    check_out:  eventDate,
    total_price: 300,
    guest_count: 2,
    status: 'Confirmed',
    updated_at: new Date().toISOString(),
    properties: { title: 'Beach House', owner_id: 'host-1', timezone: 'UTC' },
  };
}

describe('runReminderScheduler()', () => {
  const originalAnchorHour = process.env.REMINDER_LOCAL_ANCHOR_HOUR;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REMINDER_LOCAL_ANCHOR_HOUR = '0';

    // Notification succeeds
    mockCreateNotificationWithEmail.mockResolvedValue({ success: true });

    // Preferences: all enabled, no quiet hours
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: { email_notifications: true, push_notifications: true, notification_types: {} },
    });

    // Email lookup
    mockSingle.mockResolvedValue({ data: { email: 'u@example.com' }, error: null });
    mockCurrentBookingMaybeSingle.mockResolvedValue({
      data: makeBookingRow(),
      error: null,
    });

    // isReminderSent: default = not yet sent
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
    mockUpsert.mockResolvedValue({ error: null });
  });

  afterEach(() => {
    if (originalAnchorHour === undefined) delete process.env.REMINDER_LOCAL_ANCHOR_HOUR;
    else process.env.REMINDER_LOCAL_ANCHOR_HOUR = originalAnchorHour;
  });

  it('sends reminders for a booking in the window and returns sent count > 0', async () => {
    const row = makeBookingRow();

    // check-in query
    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    // check-out query
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // markReminderSent: first call = new insert (tenant), second = new insert (host)
    mockUpsert
      .mockResolvedValueOnce({ error: null }) // checkin_tenant
      .mockResolvedValueOnce({ error: null }); // checkin_host

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBeGreaterThan(0);
    expect(result.data!.errors).toBe(0);
  });

  it('skips reminders already sent (duplicate-proof across runs)', async () => {
    const row = makeBookingRow();

    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // Both reminder records already exist as sent.
    mockMaybeSingle
      .mockResolvedValueOnce({ data: { id: 'tenant-reminder' }, error: null })
      .mockResolvedValueOnce({ data: { id: 'host-reminder' }, error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    // Nothing new was sent — all skipped
    expect(result.data!.sent).toBe(0);
    expect(result.data!.skipped).toBeGreaterThan(0);
    // Notification service must NOT have been called
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
  });

  it('returns 0 sent when no bookings are in the window', async () => {
    mockNot.mockResolvedValueOnce({ data: [], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBe(0);
    expect(result.data!.skipped).toBe(0);
  });

  it('does not deliver reminders for a cancelled booking', async () => {
    const row = { ...makeBookingRow('booking-cancelled'), status: 'Cancelled' };
    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('rechecks status after fetching a booking and skips a newly cancelled booking', async () => {
    const row = makeBookingRow('booking-cancelled-after-scan');
    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });
    mockCurrentBookingMaybeSingle.mockResolvedValue({
      data: { ...row, status: 'Cancelled' },
      error: null,
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('skips a check-in reminder when the booking was rescheduled after the scan', async () => {
    const row = makeBookingRow('booking-rescheduled-after-scan');
    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });
    mockCurrentBookingMaybeSingle.mockResolvedValue({
      data: { ...row, check_in: '2099-08-02' },
      error: null,
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('respects user preference — skips if booking_reminder is disabled', async () => {
    const row = makeBookingRow('booking-pref');

    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // Preferences: booking_reminder disabled for both users
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: {
        email_notifications: true,
        push_notifications:  true,
        notification_types:  { booking_reminder: false },
      },
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    // Disabled reminders do not create an idempotency record.
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
  });

  it('sends both check-in and check-out reminders in the same run', async () => {
    const checkInRow  = makeBookingRow('b-checkin');
    const checkOutRow = makeBookingRow('b-checkout');

    // check-in query returns one booking, check-out query returns another
    mockNot
      .mockResolvedValueOnce({ data: [checkInRow],  error: null })
      .mockResolvedValueOnce({ data: [checkOutRow], error: null });

    // Upserts: tenant+host for each check-in/check-out event.
    mockUpsert
      .mockResolvedValue({ error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBeGreaterThan(0);
  });

  it('counts errors without crashing when markReminderSent throws', async () => {
    const row = makeBookingRow('booking-err');

    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // Unexpected DB error
    mockUpsert.mockResolvedValue({
      error: { code: '42P01', message: 'table missing' },
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.errors).toBeGreaterThan(0);
  });

  it('prevents duplicate sends across scheduler retries', async () => {
    const row = makeBookingRow('booking-concurrent');

    // Simulate two scheduler passes querying the same booking.
    mockNot
      .mockResolvedValueOnce({ data: [row], error: null })
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [row], error: null })
      .mockResolvedValueOnce({ data: [], error: null });

    // First invocation persists sent state; the second pass observes it.
    mockUpsert
      .mockResolvedValueOnce({ data: [{ id: 'reminder-1' }], error: null }) // A: tenant sent
      .mockResolvedValueOnce({ data: [{ id: 'reminder-2' }], error: null }); // A: host sent

    // The second run observes persisted sent rows.
    mockMaybeSingle
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: null, error: null })
      .mockResolvedValueOnce({ data: { id: 'reminder-1' }, error: null })
      .mockResolvedValueOnce({ data: { id: 'reminder-2' }, error: null });

    const resultA = await runReminderScheduler();
    const resultB = await runReminderScheduler();

    // First invocation sends reminders
    expect(resultA.data!.sent).toBeGreaterThan(0);
    // Second invocation skips (already sent)
    expect(resultB.data!.sent).toBe(0);
    expect(resultB.data!.skipped).toBeGreaterThan(0);

    // Notification service called only once per reminder
    expect(mockCreateNotificationWithEmail.mock.calls.length).toBeLessThanOrEqual(2);
  });
});

// ─── getLeadTimeHours — env-driven configuration validation ──────────────────

describe('getLeadTimeHours()', () => {
  const ORIGINAL_ENV = { ...process.env };

  afterEach(() => {
    // Restore the original env after each test so values don't leak.
    process.env.REMINDER_CHECKIN_HOURS  = ORIGINAL_ENV.REMINDER_CHECKIN_HOURS;
    process.env.REMINDER_CHECKOUT_HOURS = ORIGINAL_ENV.REMINDER_CHECKOUT_HOURS;
    if (ORIGINAL_ENV.REMINDER_CHECKIN_HOURS  === undefined) delete process.env.REMINDER_CHECKIN_HOURS;
    if (ORIGINAL_ENV.REMINDER_CHECKOUT_HOURS === undefined) delete process.env.REMINDER_CHECKOUT_HOURS;
  });

  it('returns the hard-coded defaults when env vars are unset', () => {
    delete process.env.REMINDER_CHECKIN_HOURS;
    delete process.env.REMINDER_CHECKOUT_HOURS;
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('accepts valid positive integer values from env', () => {
    process.env.REMINDER_CHECKIN_HOURS  = '48';
    process.env.REMINDER_CHECKOUT_HOURS = '6';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(48);
    expect(checkOut).toBe(6);
  });

  it('accepts valid positive fractional values from env', () => {
    process.env.REMINDER_CHECKIN_HOURS  = '0.5';
    process.env.REMINDER_CHECKOUT_HOURS = '1.5';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(0.5);
    expect(checkOut).toBe(1.5);
  });

  it('falls back to default when env var is zero', () => {
    process.env.REMINDER_CHECKIN_HOURS  = '0';
    process.env.REMINDER_CHECKOUT_HOURS = '0';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('falls back to default when env var is negative', () => {
    process.env.REMINDER_CHECKIN_HOURS  = '-5';
    process.env.REMINDER_CHECKOUT_HOURS = '-1';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('falls back to default when env var is NaN (non-numeric string)', () => {
    process.env.REMINDER_CHECKIN_HOURS  = 'badvalue';
    process.env.REMINDER_CHECKOUT_HOURS = 'alsowrong';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('falls back to default when env var is an empty string', () => {
    // Number('') === 0, which is not > 0, so the default must be used.
    process.env.REMINDER_CHECKIN_HOURS  = '';
    process.env.REMINDER_CHECKOUT_HOURS = '';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('falls back to default when env var is Infinity', () => {
    process.env.REMINDER_CHECKIN_HOURS  = 'Infinity';
    process.env.REMINDER_CHECKOUT_HOURS = 'Infinity';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);
    expect(checkOut).toBe(12);
  });

  it('returns only finite values — never NaN or Infinity', () => {
    const badValues = ['', '0', '-1', 'NaN', 'Infinity', '-Infinity', 'abc'];
    for (const v of badValues) {
      process.env.REMINDER_CHECKIN_HOURS  = v;
      process.env.REMINDER_CHECKOUT_HOURS = v;
      const { checkIn, checkOut } = getLeadTimeHours();
      expect(Number.isFinite(checkIn)).toBe(true);
      expect(Number.isFinite(checkOut)).toBe(true);
      expect(checkIn).toBeGreaterThan(0);
      expect(checkOut).toBeGreaterThan(0);
    }
  });

  it('invalid checkIn does not affect valid checkOut', () => {
    process.env.REMINDER_CHECKIN_HOURS  = '-99';
    process.env.REMINDER_CHECKOUT_HOURS = '6';
    const { checkIn, checkOut } = getLeadTimeHours();
    expect(checkIn).toBe(24);  // falls back
    expect(checkOut).toBe(6);  // valid, kept as-is
  });

  it('payment and dispute lead times default correctly', () => {
    delete process.env.REMINDER_PAYMENT_HOURS;
    delete process.env.REMINDER_DISPUTE_HOURS;
    const { payment, dispute } = getLeadTimeHours();
    expect(payment).toBe(48);
    expect(dispute).toBe(72);
  });

  it('accepts custom payment and dispute lead times from env', () => {
    process.env.REMINDER_PAYMENT_HOURS = '36';
    process.env.REMINDER_DISPUTE_HOURS = '96';
    const { payment, dispute } = getLeadTimeHours();
    expect(payment).toBe(36);
    expect(dispute).toBe(96);
    delete process.env.REMINDER_PAYMENT_HOURS;
    delete process.env.REMINDER_DISPUTE_HOURS;
  });
});

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makePrefs(
  start: string | null,
  end:   string | null,
  tz:    string | null = 'UTC',
): NotificationPreferences {
  return {
    user_id:              'user-1',
    email_notifications:  true,
    push_notifications:   true,
    notification_types:   {},
    quiet_hours_start:    start,
    quiet_hours_end:      end,
    quiet_hours_timezone: tz,
  };
}

function utcAt(hour: number, minute = 0): Date {
  const d = new Date('2027-01-15T00:00:00Z');
  d.setUTCHours(hour, minute, 0, 0);
  return d;
}

describe('reminder schedule timezone helpers', () => {
  it('resolves the property timezone before the participant preference timezone', () => {
    expect(resolveSourceTimezone('Europe/Berlin', 'America/Los_Angeles')).toBe('Europe/Berlin');
    expect(resolveSourceTimezone('invalid-zone', 'America/Los_Angeles')).toBe('America/Los_Angeles');
    expect(resolveSourceTimezone(undefined, undefined)).toBe('UTC');
  });

  it('converts the 09:00 local anchor through both DST boundaries', () => {
    expect(localDateTimeToUtc('2027-03-28', 9, 0, 'Europe/Berlin').toISOString())
      .toBe('2027-03-28T07:00:00.000Z');
    expect(localDateTimeToUtc('2027-10-31', 9, 0, 'Europe/Berlin').toISOString())
      .toBe('2027-10-31T08:00:00.000Z');
  });

  it('does not make the date reminder due before the local anchor', () => {
    expect(isLocalAnchorDue(
      '2027-03-28',
      'Europe/Berlin',
      new Date('2027-03-28T06:59:00.000Z'),
      9,
    )).toBe(false);
    expect(isLocalAnchorDue(
      '2027-03-28',
      'Europe/Berlin',
      new Date('2027-03-28T07:00:00.000Z'),
      9,
    )).toBe(true);
  });

  it('changes only the version for the rescheduled date type', () => {
    const booking = { check_in: '2027-08-01', check_out: '2027-08-05' };
    const rescheduled = { ...booking, check_in: '2027-08-02' };

    expect(computeScheduleVersion(booking, 'checkin_tenant', 'UTC', 9))
      .not.toBe(computeScheduleVersion(rescheduled, 'checkin_tenant', 'UTC', 9));
    expect(computeScheduleVersion(booking, 'checkout_tenant', 'UTC', 9))
      .toBe(computeScheduleVersion(rescheduled, 'checkout_tenant', 'UTC', 9));
  });
});

// ─── isInQuietHours ───────────────────────────────────────────────────────────

describe('isInQuietHours()', () => {

  it('returns false when both fields are null', () => {
    expect(isInQuietHours(makePrefs(null, null))).toBe(false);
  });

  it('returns false when start is null', () => {
    expect(isInQuietHours(makePrefs(null, '08:00'))).toBe(false);
  });

  it('returns false when end is null', () => {
    expect(isInQuietHours(makePrefs('22:00', null))).toBe(false);
  });

  // ── Wrap-midnight window 22:00–08:00 ──────────────────────────────────────

  it('returns true at 23:00 UTC inside a 22:00–08:00 window', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(23))).toBe(true);
  });

  it('returns true at 00:00 UTC (midnight) inside a 22:00–08:00 window', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(0))).toBe(true);
  });

  it('returns true at 07:59 UTC inside a 22:00–08:00 window', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(7, 59))).toBe(true);
  });

  it('returns false at 08:00 UTC (end is exclusive) for 22:00–08:00 window', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(8, 0))).toBe(false);
  });

  it('returns false at 14:00 UTC outside a 22:00–08:00 window', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(14))).toBe(false);
  });

  it('returns true at the start boundary exactly (22:00)', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00'), utcAt(22, 0))).toBe(true);
  });

  // ── Same-day window 09:00–17:00 ───────────────────────────────────────────

  it('returns true at 12:00 UTC inside a 09:00–17:00 window', () => {
    expect(isInQuietHours(makePrefs('09:00', '17:00'), utcAt(12))).toBe(true);
  });

  it('returns false at 08:59 UTC before a 09:00–17:00 window', () => {
    expect(isInQuietHours(makePrefs('09:00', '17:00'), utcAt(8, 59))).toBe(false);
  });

  it('returns false at 17:00 UTC (end exclusive) for 09:00–17:00 window', () => {
    expect(isInQuietHours(makePrefs('09:00', '17:00'), utcAt(17, 0))).toBe(false);
  });

  // ── Invalid timezone — fail-open ─────────────────────────────────────────

  it('returns false for an unrecognised timezone string', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00', 'Not/Real'), utcAt(23))).toBe(false);
  });

  it('returns false for an empty timezone string', () => {
    expect(isInQuietHours(makePrefs('22:00', '08:00', ''), utcAt(23))).toBe(false);
  });
});

// ─── Scheduler respects quiet hours without consuming idempotency slot ────────

describe('runReminderScheduler() — quiet-hours deferral', () => {
  const originalAnchorHour = process.env.REMINDER_LOCAL_ANCHOR_HOUR;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.REMINDER_LOCAL_ANCHOR_HOUR = '0';
    mockCreateNotificationWithEmail.mockResolvedValue({ success: true });
    mockSingle.mockResolvedValue({ data: { email: 'u@example.com' }, error: null });
    mockCurrentBookingMaybeSingle.mockResolvedValue({
      data: makeBookingRow(),
      error: null,
    });
  });

  afterEach(() => {
    if (originalAnchorHour === undefined) delete process.env.REMINDER_LOCAL_ANCHOR_HOUR;
    else process.env.REMINDER_LOCAL_ANCHOR_HOUR = originalAnchorHour;
  });

  it('does not mark reminder sent and skips delivery when user is in quiet hours', async () => {
    const row = makeBookingRow('booking-quiet');

    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // isReminderSent check → no row yet (maybeSingle returns null)
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });

    // Quiet window: '00:01'–'00:00' wraps midnight and covers all 24h except
    // the exact stroke of midnight — no fake clock needed.
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: {
        email_notifications:  true,
        push_notifications:   true,
        notification_types:   {},
        quiet_hours_start:    '00:01',
        quiet_hours_end:      '00:00',
        quiet_hours_timezone: 'UTC',
      },
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    // No reminders marked as sent.
    expect(mockUpsert).not.toHaveBeenCalled();
    // No notifications delivered
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
    // Both tenant+host counted as skipped
    expect(result.data!.skipped).toBeGreaterThan(0);
    expect(result.data!.sent).toBe(0);
  });

  it('delivers and marks after quiet hours end', async () => {
    const row = makeBookingRow('booking-after-quiet');

    mockNot.mockResolvedValueOnce({ data: [row], error: null });
    mockNot.mockResolvedValueOnce({ data: [], error: null });

    // isReminderSent → no row
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });

    // markReminderSent succeeds
    mockUpsert.mockResolvedValue({ error: null });

    // No quiet hours configured → should deliver
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: {
        email_notifications:  true,
        push_notifications:   true,
        notification_types:   {},
        quiet_hours_start:    null,
        quiet_hours_end:      null,
        quiet_hours_timezone: null,
      },
    });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBeGreaterThan(0);
    expect(mockCreateNotificationWithEmail).toHaveBeenCalled();
  });
});

// ─── Payment deadline and dispute reminders ───────────────────────────────────
//
// processPaymentDeadlineReminders uses: .select().eq('status','Pending').gte().lte()
// processDisputeReminders        uses: .select().eq('status','Disputed').lte()
//
// Both end with a terminal .lte() (mockLte is awaited directly).
// checkIn / checkOut queries end with .lte().not() — they do NOT await mockLte directly.
//
// Call order of mockLte within runReminderScheduler():
//   #1  checkIn   .gte().lte()          → chained with .not(); not terminal
//   #2  checkOut  .gte().lte()          → chained with .not(); not terminal
//   #3  paymentDeadline .eq().gte().lte() → terminal await
//   #4  dispute   .eq().lte()           → terminal await

// Helper: Object.assign thenable so .not() can still be called after .lte()
const makeNonTerminalLte = () =>
  Object.assign(Promise.resolve({ data: [], error: null }), { not: mockNot });

function setupForPaymentDeadline(
  paymentRow: ReturnType<typeof makeBookingRow>,
) {
  // check-in and check-out return empty results
  mockNot.mockResolvedValueOnce({ data: [], error: null });
  mockNot.mockResolvedValueOnce({ data: [], error: null });

  // mockLte call #1 (check-in): must have .not so the chain continues
  mockLte.mockReturnValueOnce(makeNonTerminalLte());
  // mockLte call #2 (check-out): same
  mockLte.mockReturnValueOnce(makeNonTerminalLte());
  // mockLte call #3 (payment deadline): terminal — return the test booking
  mockLte.mockResolvedValueOnce({ data: [paymentRow], error: null });
  // mockLte call #4 (dispute): terminal — return empty
  mockLte.mockResolvedValueOnce({ data: [], error: null });
}

function setupForDispute(disputeRow: ReturnType<typeof makeBookingRow>) {
  // check-in and check-out return empty results
  mockNot.mockResolvedValueOnce({ data: [], error: null });
  mockNot.mockResolvedValueOnce({ data: [], error: null });

  // mockLte call #1 (check-in): non-terminal
  mockLte.mockReturnValueOnce(makeNonTerminalLte());
  // mockLte call #2 (check-out): non-terminal
  mockLte.mockReturnValueOnce(makeNonTerminalLte());
  // mockLte call #3 (payment deadline): terminal — empty
  mockLte.mockResolvedValueOnce({ data: [], error: null });
  // mockLte call #4 (dispute): terminal — return the test booking
  mockLte.mockResolvedValueOnce({ data: [disputeRow], error: null });
}

describe('runReminderScheduler() — payment deadline reminders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateNotificationWithEmail.mockResolvedValue({ success: true });
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: { email_notifications: true, push_notifications: true, notification_types: {} },
    });
    mockSingle.mockResolvedValue({ data: { email: 'u@example.com' }, error: null });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  it('sends a payment_deadline_tenant reminder for a Pending booking approaching its deadline', async () => {
    const row = {
      ...makeBookingRow('booking-payment-dl'),
      status: 'Pending',
      created_at: new Date(Date.now() - 47 * 3_600_000).toISOString(), // ~1 h from 48-h deadline
    };

    setupForPaymentDeadline(row);
    mockCurrentBookingMaybeSingle.mockResolvedValue({ data: row, error: null });

    // isReminderSent → not yet sent
    mockUpsert.mockResolvedValue({ error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBeGreaterThan(0);
    expect(mockCreateNotificationWithEmail).toHaveBeenCalledWith(
      row.tenant_id,
      'booking_reminder',
      expect.objectContaining({ event: 'payment_deadline' }),
      expect.objectContaining({ eventId: expect.any(String) }),
    );
  });

  it('does not send a duplicate payment deadline reminder on re-run', async () => {
    const row = {
      ...makeBookingRow('booking-payment-dl-dup'),
      status: 'Pending',
      created_at: new Date(Date.now() - 47 * 3_600_000).toISOString(),
    };

    setupForPaymentDeadline(row);
    mockCurrentBookingMaybeSingle.mockResolvedValue({ data: row, error: null });

    // Already sent.
    mockMaybeSingle.mockResolvedValueOnce({ data: { id: 'existing-reminder' }, error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBe(0);
    expect(result.data!.skipped).toBeGreaterThan(0);
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
  });
});

describe('runReminderScheduler() — dispute reminders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateNotificationWithEmail.mockResolvedValue({ success: true });
    mockGetPreferences.mockResolvedValue({
      success: true,
      data: { email_notifications: true, push_notifications: true, notification_types: {} },
    });
    mockSingle.mockResolvedValue({ data: { email: 'u@example.com' }, error: null });
    mockMaybeSingle.mockResolvedValue({ data: null, error: null });
  });

  it('sends dispute reminders to both tenant and host for a long-open Disputed booking', async () => {
    const row = {
      ...makeBookingRow('booking-dispute'),
      status: 'Disputed',
      updated_at: new Date(Date.now() - 100 * 3_600_000).toISOString(),
    };

    setupForDispute(row);
    mockCurrentBookingMaybeSingle.mockResolvedValue({ data: row, error: null });

    mockUpsert.mockResolvedValue({ error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBeGreaterThan(0);

    const notifTypes = mockCreateNotificationWithEmail.mock.calls.map((c) => c[1]);
    expect(notifTypes.every((t) => t === 'booking_reminder')).toBe(true);

    const eventValues = mockCreateNotificationWithEmail.mock.calls.map(
      (c) => (c[2] as Record<string, unknown>).event,
    );
    expect(eventValues.every((e) => e === 'dispute_unresolved')).toBe(true);
  });

  it('skips dispute reminders already sent (at-most-once delivery)', async () => {
    const row = {
      ...makeBookingRow('booking-dispute-dup'),
      status: 'Disputed',
      updated_at: new Date(Date.now() - 100 * 3_600_000).toISOString(),
    };

    setupForDispute(row);
    mockCurrentBookingMaybeSingle.mockResolvedValue({ data: row, error: null });

    mockMaybeSingle
      .mockResolvedValueOnce({ data: { id: 'tenant-reminder' }, error: null })
      .mockResolvedValueOnce({ data: { id: 'host-reminder' }, error: null });

    const result = await runReminderScheduler();

    expect(result.success).toBe(true);
    expect(result.data!.sent).toBe(0);
    expect(result.data!.skipped).toBeGreaterThan(0);
    expect(mockCreateNotificationWithEmail).not.toHaveBeenCalled();
  });
});
