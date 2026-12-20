/**
 * User moderation state lookups.
 *
 * The durable source for account moderation state is the users row itself
 * (`status` plus the suspended_* audit columns added by migration
 * 00058_add_deleted_user_status.sql). This module exposes read-only helpers so
 * feature services never query the users table directly with ad-hoc column
 * lists that can drift from the moderation schema.
 */

import { supabase } from '../config/supabase.js';

interface ModerationUserRow {
  id: string;
  status: string | null;
  deleted_at: string | null;
}

/** Account lifecycle statuses that block originating new content. */
const BLOCKING_STATUSES = new Set(['suspended', 'deleted']);

/**
 * Resolve a user's moderation row. Returns null when the user cannot be
 * resolved at all (missing or storage error) — callers decide how to fail.
 */
async function fetchModerationRow(userId: string): Promise<ModerationUserRow | null> {
  if (!userId) return null;

  const { data, error } = await supabase
    .from('users')
    .select('id, status, deleted_at')
    .eq('id', userId)
    .maybeSingle();

  if (error || !data) return null;
  return data as ModerationUserRow;
}

/**
 * True when the account is suspended (or deleted, which is strictly stronger).
 * Suspended users keep read access to their existing threads for dispute
 * review, but cannot originate new messages, reports, or notifications.
 */
export async function isUserSuspended(userId: string): Promise<boolean> {
  const row = await fetchModerationRow(userId);
  if (!row) return true; // unresolvable accounts are treated as blocked senders
  if (row.deleted_at) return true;
  const status = (row.status ?? '').toLowerCase();
  return BLOCKING_STATUSES.has(status);
}

/**
 * True when the account exists and is usable as a messaging counterpart
 * (present, not deleted, not suspended). Missing rows fail closed so
 * participant probing cannot distinguish "no such user" from "inactive user".
 */
export async function isEligibleParticipant(userId: string): Promise<boolean> {
  const row = await fetchModerationRow(userId);
  if (!row) return false;
  if (row.deleted_at) return false;
  const status = (row.status ?? '').toLowerCase();
  return !BLOCKING_STATUSES.has(status);
}

/**
 * Role lookup used by moderation evidence access checks. Returns null for
 * missing users or storage errors so callers can fall back to a generic
 * not-found response.
 */
export async function getUserRole(userId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('users')
    .select('id, role')
    .eq('id', userId)
    .maybeSingle();

  if (error || !data) return null;
  return (data as { role?: string | null }).role ?? null;
}
