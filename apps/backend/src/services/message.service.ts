/**
 * Message service — rate-limited, property-scoped inquiries between a
 * prospective tenant and a host.
 *
 * #1152 (message delivery / unread-state consistency):
 *  - Source of truth for read state: the durable per-user read markers
 *    (`message_read_markers`) plus the per-thread cursor
 *    (`message_read_cursors`). The legacy `messages.read_at` column is kept in
 *    sync as a recipient-scoped projection so single-message queries stay cheap,
 *    but unread counts are always computed from durable message rows — never
 *    from notification delivery events.
 *  - Idempotent read markers: marker inserts use ON CONFLICT DO NOTHING and
 *    `read_at` updates only touch rows that are still unread, so retries and
 *    duplicate realtime replays converge instead of double-applying.
 *  - Stable event identity: every message row carries an immutable `event_id`.
 *    Message notifications derive their `event_id` from the message id
 *    (`message:<id>`), so a retried send/notification fan-out cannot create a
 *    second notification or increment unread counts twice.
 *  - Delivery is not a read receipt: creating or delivering a notification
 *    never marks a message read; reading one thread marks only that thread.
 */

import { supabase } from '../config/supabase.js';
import { sanitizeResponse } from '../utils/sanitize.js';
import { checkAndSanitizeLinks } from '../utils/linkSafety.js';
import {
  createNotification,
  markMessageThreadAsRead,
  messageNotificationEventId,
  shouldSendInApp,
} from './notification.service.js';
import { isBlocked, createAbuseReport } from './blockList.service.js';
import { isUserSuspended } from './userModeration.service.js';
import { record as recordAuditLog } from './auditLog.service.js';
import { generateSignedUrl } from './fileUpload.service.js';
import type { ServiceResponse } from './index.js';

// ─── Access control ────────────────────────────────────────────────────────────

/**
 * Non-enumerating error returned whenever a caller is not an eligible
 * participant of a property thread. It deliberately does not distinguish
 * between "thread does not exist", "property not found", and "not a
 * participant", so callers cannot probe for the existence of threads.
 */
const ACCESS_DENIED_ERROR = 'Conversation not found';

// ─── Constants ─────────────────────────────────────────────────────────────────

/** Maximum message body length (characters, after sanitisation). */
const MAX_BODY_LENGTH = 2_000;

/**
 * Maximum raw payload size accepted before sanitisation. Anything larger is
 * rejected outright so oversized payloads never reach the sanitiser.
 */
const MAX_RAW_BODY_LENGTH = 10_000;

/**
 * Maximum messages exchanged in a single (property, conversation) pair per day.
 * Hosts and tenants share this budget so each side effectively gets ~15 sends.
 */
const MESSAGE_DAILY_LIMIT = 30;

/** Per-user burst guard across all conversations within a rolling hour. */
const USER_HOURLY_LIMIT = 60;

/** Minimum interval (ms) between two consecutive messages from the same user. */
const USER_MIN_INTERVAL_MS = 1_000;

/** Maximum abuse reports a single user may file per rolling hour. */
const REPORT_HOURLY_LIMIT = 20;

/** Allowed report reasons — must stay within the abuse_reports reason CHECK. */
const REPORT_REASONS = new Set([
  'spam',
  'harassment',
  'hate_speech',
  'phishing',
  'unsafe_link',
  'impersonation',
  'inappropriate_content',
  'other',
]);

/** Roles permitted to review reported message evidence. */
const REVIEWER_ROLES = new Set(['moderator', 'admin', 'support']);

/** Attachment content types accepted for message threads. */
const ATTACHMENT_CONTENT_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

/** Maximum accepted attachment size in bytes (25 MB). */
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

// ─── Types ─────────────────────────────────────────────────────────────────────

export interface Message {
  id: string;
  property_id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  read_at: string | null;
  created_at: string;
  /** Immutable stable event identity used by realtime/notification dedup. */
  event_id: string;
  /** Convenience projection: true when the recipient has read this message. */
  read?: boolean;
}

export interface ThreadSummary {
  /** Property thread identifier (property id). */
  threadId: string;
  propertyId: string;
  /** The other participant of this thread (never the caller). */
  counterpartId: string;
  lastMessageId: string | null;
  lastMessageAt: string | null;
  /** Unread messages addressed to the caller in this thread. */
  unread: number;
}

export interface UnreadMessageCounts {
  /** Total unread messages addressed to the user across all threads. */
  total: number;
  /** Unread count keyed by property thread id. */
  threads: Record<string, number>;
}

export interface MessageReportEvidence {
  report_id: string;
  message_id: string;
  property_id: string;
  sender_id: string;
  recipient_id: string;
  body: string;
  message_created_at: string;
  captured_at: string;
}

export interface MessageAttachment {
  id: string;
  property_id: string;
  message_id: string | null;
  uploader_id: string;
  file_name: string;
  content_type: string;
  size_bytes: number;
  storage_path: string;
  created_at: string;
}

interface PropertyRow {
  id: string;
  owner_id: string;
  deleted_at: string | null;
}

interface UserRow {
  id: string;
  status: string | null;
  deleted_at: string | null;
}

// ─── Participant / thread resolution ──────────────────────────────────────────

/**
 * Load the users relevant to a thread and verify both are eligible
 * participants (present, not deleted). Suspended callers are still allowed to
 * resolve — sending is blocked separately so read paths keep working.
 */
async function loadEligibleUsers(userIds: string[]): Promise<Map<string, UserRow>> {
  const unique = Array.from(new Set(userIds.filter((id) => !!id)));
  const map = new Map<string, UserRow>();

  if (unique.length === 0) return map;

  const { data, error } = await supabase
    .from('users')
    .select('id, status, deleted_at')
    .in('id', unique);

  if (error) return map;

  for (const row of (data ?? []) as UserRow[]) {
    map.set(row.id, row);
  }
  return map;
}

function isEligibleUser(row: UserRow | undefined): boolean {
  if (!row) return false;
  if (row.deleted_at) return false;
  const status = (row.status ?? '').toLowerCase();
  return status === '' || status === 'active' || status === 'suspended';
}

/** True when a message row exists between the two users inside the thread. */
async function conversationExists(
  propertyId: string,
  userA: string,
  userB: string,
): Promise<boolean> {
  const { data, error } = await supabase
    .from('messages')
    .select('id')
    .eq('property_id', propertyId)
    .or(
      `and(sender_id.eq.${userA},recipient_id.eq.${userB}),and(sender_id.eq.${userB},recipient_id.eq.${userA})`,
    )
    .limit(1);

  if (error) return false;
  return ((data ?? []) as unknown[]).length > 0;
}

interface ResolvedThread {
  propertyId: string;
  ownerId: string;
  /** The other eligible participant (never the caller). */
  counterpartId: string;
  isOwner: boolean;
}

/**
 * Resolve a property thread and the caller's counterpart inside it.
 *
 * Rules:
 *  - The property must exist and not be soft-deleted.
 *  - The caller and counterpart must both be eligible participants.
 *  - A non-owner caller always converses with the property owner; any
 *    caller-supplied counterpart id is ignored (tenants cannot pick arbitrary
 *    recipients).
 *  - The owner may only reply to a tenant who already has a message in the
 *    thread, so hosts cannot cold-message arbitrary users via property ids.
 *
 * `requireExisting` is set for every read path. It forces a non-owner caller
 * to already have a message in the thread, so an unrelated user probing a
 * thread id receives exactly the same non-enumerating error as a caller
 * probing a thread that does not exist — a thread id alone never discloses
 * whether a conversation is present.
 */
async function resolveThread(
  propertyId: string,
  userId: string,
  requestedCounterpartId?: string | null,
  options: { requireExisting?: boolean } = {},
): Promise<ResolvedThread | { error: string }> {
  if (!propertyId || !userId) return { error: ACCESS_DENIED_ERROR };

  const { data: propertyData, error: propertyError } = await supabase
    .from('properties')
    .select('id, owner_id, deleted_at')
    .eq('id', propertyId)
    .maybeSingle();

  if (propertyError || !propertyData) return { error: ACCESS_DENIED_ERROR };

  const property = propertyData as PropertyRow;
  if (property.deleted_at) return { error: ACCESS_DENIED_ERROR };
  if (!property.owner_id) return { error: ACCESS_DENIED_ERROR };

  const users = await loadEligibleUsers([userId, property.owner_id]);
  const caller = users.get(userId);
  const owner = users.get(property.owner_id);

  if (!isEligibleUser(caller) || !isEligibleUser(owner)) {
    return { error: ACCESS_DENIED_ERROR };
  }

  const isOwner = userId === property.owner_id;

  if (!isOwner) {
    // Read paths must prove participation. Without this check an unrelated
    // caller would receive an empty success for a real thread and an error for
    // a missing one, which is an enumeration oracle.
    if (options.requireExisting) {
      const known = await conversationExists(propertyId, userId, property.owner_id);
      if (!known) return { error: ACCESS_DENIED_ERROR };
    }

    return {
      propertyId,
      ownerId: property.owner_id,
      counterpartId: property.owner_id,
      isOwner,
    };
  }

  // Owner path: the counterpart must already be a thread participant.
  const counterpartId = requestedCounterpartId ?? '';
  if (!counterpartId || counterpartId === userId) return { error: ACCESS_DENIED_ERROR };

  const counterpart = users.get(counterpartId) ?? (await loadEligibleUsers([counterpartId])).get(counterpartId);
  if (!isEligibleUser(counterpart)) return { error: ACCESS_DENIED_ERROR };

  const known = await conversationExists(propertyId, userId, counterpartId);
  if (!known) {
    return { error: ACCESS_DENIED_ERROR };
  }

  return { propertyId, ownerId: property.owner_id, counterpartId, isOwner };
}

// ─── Daily limit helpers ──────────────────────────────────────────────────────

/**
 * Returns canonical (participant_a, participant_b) where participant_a < participant_b.
 * Ensures the message_daily_counts PK is always the same regardless of send direction.
 */
function canonicalPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

function todayKey(): string {
  return new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
}

/**
 * Check whether the daily message limit for this conversation has been reached.
 */
async function checkDailyLimit(
  propertyId: string,
  senderId: string,
  recipientId: string,
): Promise<{ allowed: boolean; current: number }> {
  const [pa, pb] = canonicalPair(senderId, recipientId);

  const { data } = await supabase
    .from('message_daily_counts')
    .select('message_count')
    .eq('property_id', propertyId)
    .eq('participant_a', pa)
    .eq('participant_b', pb)
    .eq('day', todayKey())
    .maybeSingle();

  const current = (data as { message_count: number } | null)?.message_count ?? 0;
  return { allowed: current < MESSAGE_DAILY_LIMIT, current };
}

/**
 * Atomically increment the daily counter for this conversation.
 * Uses upsert so the first message of the day creates the row.
 */
async function incrementDailyCount(
  propertyId: string,
  senderId: string,
  recipientId: string,
): Promise<void> {
  const [pa, pb] = canonicalPair(senderId, recipientId);

  // Read-then-write is acceptable here: the daily limit is a soft guard,
  // not a financial boundary, so a rare race condition that lets one extra
  // message through is acceptable.
  const { data: existing } = await supabase
    .from('message_daily_counts')
    .select('message_count')
    .eq('property_id', propertyId)
    .eq('participant_a', pa)
    .eq('participant_b', pb)
    .eq('day', todayKey())
    .maybeSingle();

  const current = (existing as { message_count: number } | null)?.message_count ?? 0;

  await supabase.from('message_daily_counts').upsert(
    {
      property_id: propertyId,
      participant_a: pa,
      participant_b: pb,
      day: todayKey(),
      message_count: current + 1,
      updated_at: new Date().toISOString(),
    },
    { onConflict: 'property_id,participant_a,participant_b,day' },
  );
}

// ─── Per-user rate limit helpers ──────────────────────────────────────────────

/**
 * Per-user rate guard: enforces a minimum interval between sends and a rolling
 * hourly cap across all conversations. Fails open on infrastructure errors so
 * legitimate users are not blocked by storage blips.
 */
async function checkUserRateLimit(
  senderId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  const { data: recent, error } = await supabase
    .from('messages')
    .select('created_at')
    .eq('sender_id', senderId)
    .gte('created_at', since)
    .order('created_at', { ascending: false });

  if (error) {
    console.error('[checkUserRateLimit] Query failed:', error.message);
    return { allowed: true };
  }

  const rows = (recent ?? []) as { created_at: string }[];

  if (rows.length >= USER_HOURLY_LIMIT) {
    return {
      allowed: false,
      reason: 'You are sending messages too quickly. Please try again later.',
    };
  }

  if (rows.length > 0) {
    const lastSent = new Date(rows[0].created_at).getTime();
    if (Date.now() - lastSent < USER_MIN_INTERVAL_MS) {
      return {
        allowed: false,
        reason: 'Please wait a moment before sending another message.',
      };
    }
  }

  return { allowed: true };
}

// ─── Read-state helpers (durable markers + cursor) ────────────────────────────

/** Marked rows for the caller: key `${message_id}` → read_at. */
async function loadReadMarkers(
  userId: string,
  messageIds: string[],
): Promise<Set<string>> {
  const ids = Array.from(new Set(messageIds.filter((id) => !!id)));
  const marked = new Set<string>();
  if (ids.length === 0) return marked;

  const { data, error } = await supabase
    .from('message_read_markers')
    .select('message_id')
    .eq('user_id', userId)
    .in('message_id', ids);

  if (error) return marked;
  for (const row of (data ?? []) as { message_id: string }[]) {
    marked.add(row.message_id);
  }
  return marked;
}

/**
 * Idempotently record read state for a set of messages addressed to `userId`:
 *  1. insert per-user read markers (ON CONFLICT DO NOTHING),
 *  2. advance `messages.read_at` only for rows still unread,
 *  3. advance the per-thread cursor monotonically.
 *
 * Only the message ids supplied by the caller are touched, so a message that
 * races in between the thread fetch and the read update stays unread — that is
 * the convergence property the unread counts rely on.
 */
async function applyReadState(
  userId: string,
  propertyId: string,
  messages: Array<{ id: string; created_at: string; event_id?: string | null }>,
): Promise<number> {
  if (messages.length === 0) return 0;

  const nowIso = new Date().toISOString();

  // 1. Per-user markers — duplicates are no-ops.
  const markerRows = messages.map((m) => ({
    message_id: m.id,
    user_id: userId,
    read_at: nowIso,
    source_event_id: m.event_id ?? null,
  }));

  await supabase
    .from('message_read_markers')
    .upsert(markerRows, { onConflict: 'message_id,user_id', ignoreDuplicates: true });

  // 2. Recipient-scoped projection on the message rows themselves.
  const messageIds = messages.map((m) => m.id);
  const { data: updated } = await supabase
    .from('messages')
    .update({ read_at: nowIso })
    .in('id', messageIds)
    .eq('recipient_id', userId)
    .is('read_at', null)
    .select('id');

  const applied = ((updated ?? []) as { id: string }[]).length;

  // 3. Advance the per-thread cursor monotonically.
  const newest = messages.reduce((acc, m) => {
    const seq = Date.parse(m.created_at);
    return Number.isFinite(seq) && seq > acc.seq ? { id: m.id, seq } : acc;
  }, { id: messages[0].id, seq: Number.NaN });

  const lastReadMessageId = Number.isFinite(newest.seq) ? newest.id : messages[messages.length - 1].id;
  const lastReadSequence = Number.isFinite(newest.seq) ? Math.floor(newest.seq / 1000) : 0;

  const { data: existingCursor } = await supabase
    .from('message_read_cursors')
    .select('last_read_sequence')
    .eq('user_id', userId)
    .eq('property_id', propertyId)
    .maybeSingle();

  const priorSequence =
    (existingCursor as { last_read_sequence?: number } | null)?.last_read_sequence ?? 0;

  if (lastReadSequence >= priorSequence) {
    await supabase.from('message_read_cursors').upsert(
      {
        user_id: userId,
        property_id: propertyId,
        last_read_message_id: lastReadMessageId,
        last_read_at: nowIso,
        last_read_sequence: Math.max(lastReadSequence, priorSequence),
        updated_at: nowIso,
      },
      { onConflict: 'user_id,property_id' },
    );
  }

  return applied;
}

/** Attach the derived per-user read flag to message rows for the recipient. */
function withReadProjection(rows: Message[], userId: string): Message[] {
  return rows.map((m) => ({
    ...m,
    read: m.recipient_id === userId ? m.read_at !== null : true,
  }));
}

// ─── Public API: send ─────────────────────────────────────────────────────────

/**
 * Send a message about a property. The thread is resolved from trusted storage
 * and the authenticated `senderId` must be an eligible participant; any
 * caller-supplied `recipientId` is only honoured for owner replies to an
 * existing thread participant and can never override the resolved counterpart.
 */
export async function sendMessage(
  senderId: string,
  propertyId: string,
  body: string,
  recipientId?: string | null,
): Promise<ServiceResponse<Message>> {
  // ── Resolve thread & counterpart ────────────────────────────────────────────
  const resolved = await resolveThread(propertyId, senderId, recipientId ?? null);
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  const { counterpartId } = resolved;

  // ── 0. Suspension check ────────────────────────────────────────────────────
  // Suspended accounts cannot initiate or reply to messages. Read access is
  // intentionally preserved (see getConversation) so disputes can still be
  // reviewed by moderators and the affected parties.
  if (await isUserSuspended(senderId)) {
    return {
      success: false,
      error: 'Your account is suspended and cannot send messages. Contact support for review.',
    };
  }

  // ── 1. Block check ─────────────────────────────────────────────────────────
  if (await isBlocked(senderId, counterpartId)) {
    return { success: false, error: 'You cannot send messages to this user' };
  }

  // ── 2. Payload size guard ──────────────────────────────────────────────────
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { success: false, error: 'Message body is required' };
  }
  if (body.length > MAX_RAW_BODY_LENGTH) {
    return {
      success: false,
      error: `Message is too long. Maximum length is ${MAX_BODY_LENGTH} characters.`,
    };
  }

  // ── 2b. Per-user rate limit ────────────────────────────────────────────────
  const userRate = await checkUserRateLimit(senderId);
  if (!userRate.allowed) {
    return { success: false, error: userRate.reason ?? 'Rate limit exceeded' };
  }

  // ── 2c. Daily limit ────────────────────────────────────────────────────────
  const { allowed, current } = await checkDailyLimit(propertyId, senderId, counterpartId);
  if (!allowed) {
    return {
      success: false,
      error: `Daily message limit of ${MESSAGE_DAILY_LIMIT} reached for this conversation. Please try again tomorrow.`,
    };
  }

  // ── 3. Link safety ─────────────────────────────────────────────────────────
  const linkCheck = checkAndSanitizeLinks(body);

  if (linkCheck.hasUnsafe) {
    return { success: false, error: 'Your message contains unsafe links and cannot be sent.' };
  }

  // ── 4. Sanitise body ───────────────────────────────────────────────────────
  const cleanBody = sanitizeResponse(linkCheck.sanitizedText, MAX_BODY_LENGTH);
  if (!cleanBody) {
    return { success: false, error: 'Message body is required' };
  }
  if (cleanBody.length > MAX_BODY_LENGTH) {
    return {
      success: false,
      error: `Message is too long. Maximum length is ${MAX_BODY_LENGTH} characters.`,
    };
  }

  // ── 5. Persist ────────────────────────────────────────────────────────────
  const { data, error } = await supabase
    .from('messages')
    .insert({
      property_id: propertyId,
      sender_id: senderId,
      recipient_id: counterpartId,
      body: cleanBody,
    })
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  const message = data as Message;

  // ── 6. Increment daily counter ────────────────────────────────────────────
  await incrementDailyCount(propertyId, senderId, counterpartId).catch((err) =>
    console.error('[sendMessage] Failed to increment daily count:', err),
  );

  // ── 7. Auto-flag shortener links for moderation review ────────────────────
  if (linkCheck.hasShortener) {
    createAbuseReport(
      senderId,
      'message',
      message.id,
      'unsafe_link',
      `Message contains URL shortener links: ${linkCheck.classifications
        .filter((c) => c.verdict === 'shortener')
        .map((c) => c.url)
        .join(', ')
        .slice(0, 500)}`,
    ).catch((err) =>
      console.error('[sendMessage] Failed to auto-flag shortener link:', err),
    );
  }

  // ── 8. Notify recipient (delivery never marks the message read) ────────────
  try {
    const send = await shouldSendInApp(counterpartId, 'message_received');
    if (send) {
      const eventId = messageNotificationEventId(message.id);
      await createNotification(
        counterpartId,
        'message_received',
        {
          messageId: message.id,
          threadId: propertyId,
          propertyId,
          senderId,
        },
        {
          eventId,
          deepLink: `/dashboard/messages?threadId=${propertyId}`,
        },
      );
    }
  } catch (err) {
    console.error(`[sendMessage] Failed to notify recipient ${counterpartId}:`, err);
  }

  return { success: true, data: { ...message, read: false } };
}

// ─── Public API: read paths ───────────────────────────────────────────────────

/**
 * List the conversation between the caller and a counterpart inside a property
 * thread. Both parties must be eligible participants; deleted accounts and
 * non-participants receive the same non-enumerating error.
 *
 * Read access is deliberately NOT gated on suspension status: suspended users
 * (and moderators reviewing a dispute) must still be able to read existing
 * threads. Only sending is blocked while suspended.
 */
export async function getConversation(
  userId: string,
  otherUserId: string,
  propertyId: string,
): Promise<ServiceResponse<Message[]>> {
  const resolved = await resolveThread(propertyId, userId, otherUserId, {
    requireExisting: true,
  });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  // Always query against the resolved counterpart. A caller-supplied
  // `otherUserId` is only honoured for the property owner (and only when that
  // user already participates); for everyone else the counterpart is fixed to
  // the owner, so a request body or query parameter can never widen the set of
  // messages the authenticated actor is shown.
  const { counterpartId } = resolved;

  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('property_id', propertyId)
    .or(
      `and(sender_id.eq.${userId},recipient_id.eq.${counterpartId}),and(sender_id.eq.${counterpartId},recipient_id.eq.${userId})`,
    )
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: ACCESS_DENIED_ERROR };

  const rows = (data ?? []) as Message[];
  return { success: true, data: withReadProjection(rows, userId) };
}

/**
 * List every message in a property thread for an eligible participant.
 * The thread id alone is not authorization: the caller must be the property
 * owner or a sender/recipient of a message in the thread.
 */
export async function getThread(
  userId: string,
  threadId: string,
): Promise<ServiceResponse<Message[]>> {
  const resolved = await resolveThread(threadId, userId, null, { requireExisting: true });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  const { data, error } = await supabase
    .from('messages')
    .select('*')
    .eq('property_id', threadId)
    .or(`sender_id.eq.${userId},recipient_id.eq.${userId}`)
    .order('created_at', { ascending: true });

  if (error) return { success: false, error: ACCESS_DENIED_ERROR };

  const rows = (data ?? []) as Message[];
  return { success: true, data: withReadProjection(rows, userId) };
}

/**
 * Thread summaries for the caller's inbox: last message, counterpart, and the
 * durable unread count per thread. Unread values are computed from message
 * rows (never from notification delivery state), so every surface converges
 * to the same numbers after refreshes and retries.
 */
export async function getThreadSummaries(userId: string): Promise<ServiceResponse<ThreadSummary[]>> {
  if (!userId) return { success: false, error: 'user_id is required' };

  const { data, error } = await supabase
    .from('messages')
    .select('id, property_id, sender_id, recipient_id, created_at, read_at')
    .or(`sender_id.eq.${userId},recipient_id.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(500);

  if (error) return { success: false, error: error.message };

  const summaries = new Map<string, ThreadSummary>();

  for (const row of (data ?? []) as Array<{
    id: string;
    property_id: string;
    sender_id: string;
    recipient_id: string;
    created_at: string;
    read_at: string | null;
  }>) {
    const counterpartId = row.sender_id === userId ? row.recipient_id : row.sender_id;
    const existing = summaries.get(row.property_id);

    if (!existing) {
      summaries.set(row.property_id, {
        threadId: row.property_id,
        propertyId: row.property_id,
        counterpartId,
        lastMessageId: row.id,
        lastMessageAt: row.created_at,
        unread: row.recipient_id === userId && row.read_at === null ? 1 : 0,
      });
      continue;
    }

    // Rows arrive newest-first, so the first-seen row per thread is the latest.
    if (row.recipient_id === userId && row.read_at === null) {
      existing.unread += 1;
    }
  }

  return { success: true, data: Array.from(summaries.values()) };
}

/**
 * Durable unread message counts for a user: the total across all threads and a
 * per-thread breakdown. This is the single source of truth that dashboards and
 * notification surfaces must converge to.
 */
export async function getUnreadMessageCounts(userId: string): Promise<ServiceResponse<UnreadMessageCounts>> {
  if (!userId || !userId.trim()) {
    return { success: false, error: 'user_id is required' };
  }

  const { count, error } = await supabase
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('recipient_id', userId)
    .is('read_at', null);

  if (error) return { success: false, error: error.message };

  const { data: unreadRows, error: unreadError } = await supabase
    .from('messages')
    .select('property_id')
    .eq('recipient_id', userId)
    .is('read_at', null)
    .limit(1_000);

  if (unreadError) return { success: false, error: unreadError.message };

  const threads: Record<string, number> = {};
  for (const row of (unreadRows ?? []) as { property_id: string }[]) {
    threads[row.property_id] = (threads[row.property_id] ?? 0) + 1;
  }

  return { success: true, data: { total: count ?? 0, threads } };
}

// ─── Public API: read markers ─────────────────────────────────────────────────

/**
 * Mark a single message read. Only the message's recipient may mark it read;
 * everyone else gets the same non-enumerating error so message existence is
 * never disclosed. The marker write is idempotent and advances the thread
 * cursor, and it also clears the message notifications belonging to that
 * thread only — never another thread's notifications.
 */
export async function markMessageRead(
  messageId: string,
  userId: string,
): Promise<ServiceResponse<Message>> {
  if (!messageId || !userId) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  const { data: existing, error: fetchError } = await supabase
    .from('messages')
    .select('id, property_id, sender_id, recipient_id, read_at, created_at, event_id')
    .eq('id', messageId)
    .maybeSingle();

  if (fetchError || !existing) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  const message = existing as {
    id: string;
    property_id: string;
    sender_id: string;
    recipient_id: string;
    read_at: string | null;
    created_at: string;
    event_id: string | null;
  };

  if (message.recipient_id !== userId) {
    return { success: false, error: ACCESS_DENIED_ERROR };
  }

  // Verify the caller is still an eligible participant of the thread.
  const resolved = await resolveThread(message.property_id, userId, null, {
    requireExisting: true,
  });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  await applyReadState(userId, message.property_id, [
    {
      id: message.id,
      created_at: message.created_at,
      event_id: message.event_id,
    },
  ]);

  // Clear only this thread's message notifications (scoped by threadId in the
  // notification payload). Delivery of a notification is never itself a read.
  await markMessageThreadAsRead(userId, message.property_id).catch((err) =>
    console.error('[markMessageRead] Failed to sync thread notifications:', err),
  );

  const readAtIso = new Date().toISOString();
  return {
    success: true,
    data: { ...message, read_at: message.read_at ?? readAtIso, read: true } as Message,
  };
}

/**
 * Mark every currently-unread message addressed to the caller in one thread as
 * read, idempotently. Messages that race in after the thread snapshot was
 * fetched remain unread, and no other thread's state is touched.
 */
export async function markThreadRead(
  userId: string,
  threadId: string,
): Promise<ServiceResponse<{ marked: number }>> {
  const resolved = await resolveThread(threadId, userId, null, { requireExisting: true });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  // Snapshot the unread messages addressed to the caller in this thread.
  const { data, error } = await supabase
    .from('messages')
    .select('id, created_at, event_id')
    .eq('property_id', threadId)
    .eq('recipient_id', userId)
    .is('read_at', null)
    .order('created_at', { ascending: true })
    .limit(1_000);

  if (error) return { success: false, error: ACCESS_DENIED_ERROR };

  const unread = (data ?? []) as Array<{
    id: string;
    created_at: string;
    event_id: string | null;
  }>;

  const marked = await applyReadState(
    userId,
    threadId,
    unread.map((m) => ({ id: m.id, created_at: m.created_at, event_id: m.event_id })),
  );

  await markMessageThreadAsRead(userId, threadId).catch((err) =>
    console.error('[markThreadRead] Failed to sync thread notifications:', err),
  );

  return { success: true, data: { marked } };
}

// ─── Public API: attachments ──────────────────────────────────────────────────

/**
 * Record attachment metadata for a thread. Only durable metadata is stored
 * here; the bytes are uploaded out-of-band to object storage and referenced by
 * `storage_path`. Participant checks run against the thread, so an attachment
 * can never be attached to a thread the caller cannot read.
 */
export async function attachThreadFile(
  userId: string,
  threadId: string,
  input: {
    messageId?: string | null;
    fileName: string;
    contentType: string;
    sizeBytes: number;
    storagePath: string;
  },
): Promise<ServiceResponse<MessageAttachment>> {
  const resolved = await resolveThread(threadId, userId, null, { requireExisting: true });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  if (!input || typeof input.fileName !== 'string' || input.fileName.trim().length === 0) {
    return { success: false, error: 'fileName is required' };
  }
  if (input.fileName.length > 255) {
    return { success: false, error: 'fileName is too long' };
  }
  if (!ATTACHMENT_CONTENT_TYPES.has(input.contentType)) {
    return { success: false, error: 'Unsupported attachment content type' };
  }
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0 || input.sizeBytes > ATTACHMENT_MAX_BYTES) {
    return { success: false, error: 'Attachment size is invalid or exceeds the limit' };
  }
  if (typeof input.storagePath !== 'string' || input.storagePath.trim().length === 0) {
    return { success: false, error: 'storagePath is required' };
  }

  // When the attachment is bound to a message, verify the caller participates
  // in that message's thread (same thread, sender or recipient).
  if (input.messageId) {
    const { data: messageRow } = await supabase
      .from('messages')
      .select('id, property_id, sender_id, recipient_id')
      .eq('id', input.messageId)
      .maybeSingle();

    const row = messageRow as
      | { id: string; property_id: string; sender_id: string; recipient_id: string }
      | null;

    if (!row || row.property_id !== threadId) {
      return { success: false, error: ACCESS_DENIED_ERROR };
    }
    if (row.sender_id !== userId && row.recipient_id !== userId) {
      return { success: false, error: ACCESS_DENIED_ERROR };
    }
  }

  const { data, error } = await supabase
    .from('message_attachments')
    .insert({
      property_id: threadId,
      message_id: input.messageId ?? null,
      uploader_id: userId,
      file_name: input.fileName.trim(),
      content_type: input.contentType,
      size_bytes: Math.floor(input.sizeBytes),
      storage_path: input.storagePath.trim(),
    })
    .select()
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: data as MessageAttachment };
}

/**
 * Fetch attachment metadata plus a short-lived signed URL. Access is scoped to
 * thread participants; unauthorized responses do not disclose whether the
 * attachment exists.
 */
export async function getAttachment(
  userId: string,
  attachmentId: string,
): Promise<ServiceResponse<MessageAttachment & { url: string | null }>> {
  if (!attachmentId) return { success: false, error: ACCESS_DENIED_ERROR };

  const { data, error } = await supabase
    .from('message_attachments')
    .select('*')
    .eq('id', attachmentId)
    .maybeSingle();

  if (error || !data) return { success: false, error: ACCESS_DENIED_ERROR };

  const attachment = data as MessageAttachment;

  const resolved = await resolveThread(attachment.property_id, userId, null, {
    requireExisting: true,
  });
  if ('error' in resolved) {
    return { success: false, error: resolved.error };
  }

  return {
    success: true,
    data: { ...attachment, url: generateSignedUrl(attachment.storage_path) },
  };
}

// ─── Public API: abuse reports ─────────────────────────────────────────────────

/**
 * Report a message for abuse. Only a participant in the message (sender or
 * recipient) may report it. The message body is snapshotted into
 * `message_report_evidence` so reviewers can inspect it even if the original
 * message is later deleted or the reporter's account is removed.
 *
 * Idempotency: an open report by the same reporter for the same message is
 * returned as `Already reported`, and a rolling hourly cap throttles report
 * floods without blocking legitimate escalation.
 */
export async function reportMessage(
  reporterId: string,
  messageId: string,
  reason: string,
  details?: string,
): Promise<ServiceResponse<{ reportId: string }>> {
  if (!REPORT_REASONS.has(reason)) {
    return { success: false, error: 'Invalid report reason' };
  }

  const { data: message, error: messageError } = await supabase
    .from('messages')
    .select('id, property_id, sender_id, recipient_id, body, created_at')
    .eq('id', messageId)
    .maybeSingle();

  if (messageError) return { success: false, error: messageError.message };

  const msg = message as
    | {
        id: string;
        property_id: string;
        sender_id: string;
        recipient_id: string;
        body: string;
        created_at: string;
      }
    | null;

  // Non-participants and missing messages get the same response.
  if (!msg || (msg.sender_id !== reporterId && msg.recipient_id !== reporterId)) {
    return { success: false, error: 'Message not found' };
  }

  // Duplicate open reports are rejected idempotently.
  const { data: existingReport } = await supabase
    .from('abuse_reports')
    .select('id')
    .eq('reporter_id', reporterId)
    .eq('target_type', 'message')
    .eq('target_id', messageId)
    .in('status', ['open', 'under_review'])
    .maybeSingle();

  if (existingReport) {
    return { success: false, error: 'Already reported' };
  }

  // Rolling hourly report cap.
  const since = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const { count: recentCount } = await supabase
    .from('abuse_reports')
    .select('id', { count: 'exact', head: true })
    .eq('reporter_id', reporterId)
    .gte('created_at', since);

  if ((recentCount ?? 0) >= REPORT_HOURLY_LIMIT) {
    return { success: false, error: 'Rate limit exceeded' };
  }

  const cleanDetails = details ? sanitizeResponse(details, 1_000) : null;

  // Create the abuse report row (target_type = 'message').
  const { data: report, error: reportError } = await supabase
    .from('abuse_reports')
    .insert({
      reporter_id: reporterId,
      target_type: 'message',
      target_id: messageId,
      reason,
      detail: cleanDetails,
      status: 'open',
    })
    .select('id')
    .single();

  if (reportError || !report) {
    return { success: false, error: reportError?.message ?? 'Failed to create report' };
  }

  const reportId = (report as { id: string }).id;

  // Snapshot the message into evidence storage, separate from normal access.
  const nowIso = new Date().toISOString();
  const { error: evidenceError } = await supabase.from('message_report_evidence').insert({
    report_id: reportId,
    message_id: msg.id,
    property_id: msg.property_id,
    sender_id: msg.sender_id,
    recipient_id: msg.recipient_id,
    body: msg.body,
    message_created_at: msg.created_at,
    captured_at: nowIso,
  });

  if (evidenceError) {
    console.error('[reportMessage] Failed to store evidence:', evidenceError.message);
  }

  // Audit the report action.
  await recordAuditLog(reporterId, 'message.report.create', 'message', messageId, {
    report_id: reportId,
    reason,
  }).catch((err) => console.error('[reportMessage] Audit log failed:', err));

  // Notify moderators (best-effort; failures must not block the report).
  try {
    const { data: moderators } = await supabase
      .from('users')
      .select('id')
      .in('role', Array.from(REVIEWER_ROLES));

    for (const mod of (moderators ?? []) as { id: string }[]) {
      await createNotification(mod.id, 'report_created', {
        reportId,
        targetType: 'message',
        targetId: messageId,
        reason,
      });
    }
  } catch (err) {
    console.error('[reportMessage] Failed to notify moderators:', err);
  }

  return { success: true, data: { reportId } };
}

/**
 * Retrieve the snapshotted evidence for a reported message. Only authorized
 * reviewers (moderator/admin/support) may access it, and every access is
 * recorded in the audit log. Non-reviewers receive a generic not-found error.
 */
export async function getReportedMessageEvidence(
  reportId: string,
  reviewerId: string,
): Promise<ServiceResponse<MessageReportEvidence>> {
  const { getUserRole } = await import('./userModeration.service.js');
  const role = await getUserRole(reviewerId);
  if (!role || !REVIEWER_ROLES.has(role)) {
    return { success: false, error: 'Report not found' };
  }

  const { data: evidence, error: evidenceError } = await supabase
    .from('message_report_evidence')
    .select('*')
    .eq('report_id', reportId)
    .maybeSingle();

  if (evidenceError) return { success: false, error: evidenceError.message };
  if (!evidence) return { success: false, error: 'Report not found' };

  // Audit every reviewer access to reported evidence.
  await recordAuditLog(
    reviewerId,
    'message.report.evidence.view',
    'message_report',
    reportId,
    { message_id: (evidence as MessageReportEvidence).message_id },
  ).catch((err) => console.error('[getReportedMessageEvidence] Audit log failed:', err));

  return { success: true, data: evidence as MessageReportEvidence };
}
