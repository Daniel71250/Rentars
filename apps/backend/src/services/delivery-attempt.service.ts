import { supabase } from '../config/supabase.js';
import type { ServiceResponse } from './index.js';

export type DeliveryChannel = 'email' | 'push' | 'in_app';
export type DeliveryClassification = 'success' | 'transient' | 'permanent';

export interface DeliveryAttemptInput {
  channel: DeliveryChannel;
  userId: string;
  recipient?: string;
  dedupeKey?: string;
  payload?: Record<string, unknown>;
  notificationId?: string;
}

export interface DeliveryAttemptResult {
  id: string;
  skipped: boolean;
}

export function classifyProviderError(error: unknown): DeliveryClassification {
  if (typeof error === 'number') {
    if (error === 429 || error >= 500) return 'transient';
    if (error >= 400) return 'permanent';
    return 'success';
  }

  const value = error as { status?: number; statusCode?: number; code?: string; message?: string } | null;
  const status = value?.status ?? value?.statusCode;
  if (typeof status === 'number') {
    if (status === 429 || status >= 500) return 'transient';
    if (status >= 400) return 'permanent';
  }
  const code = String(value?.code ?? '').toUpperCase();
  const message = String(value?.message ?? '').toLowerCase();
  if (
    ['ETIMEDOUT', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ESOCKET'].includes(code) ||
    /timeout|temporarily|try again|rate limit|too many requests/.test(message)
  ) {
    return 'transient';
  }
  if (
    ['EAUTH', 'EENVELOPE', 'EMESSAGE', 'EINVALIDRECIPIENT'].includes(code) ||
    /invalid recipient|authentication failed|unauthorized|forbidden/.test(message)
  ) {
    return 'permanent';
  }
  return 'transient';
}

export async function createDeliveryAttempt(
  input: DeliveryAttemptInput,
): Promise<ServiceResponse<DeliveryAttemptResult>> {
  const dedupeKey =
    input.dedupeKey ??
    `${input.channel}:${input.notificationId ?? input.userId}:${input.recipient ?? 'default'}`;

  const { data: existing } = await supabase
    .from('notification_delivery_attempts')
    .select('id,status')
    .eq('deduplication_key', dedupeKey)
    .in('status', ['queued', 'processing', 'sending', 'sent', 'failed'])
    .maybeSingle();

  if (existing) {
    return {
      success: true,
      data: { id: String(existing.id), skipped: true },
    };
  }

  const { data, error } = await supabase
    .from('notification_delivery_attempts')
    .insert({
      notification_id: input.notificationId ?? null,
      user_id: input.userId,
      channel: input.channel,
      deduplication_key: dedupeKey,
      dedupe_key: dedupeKey,
      status: 'queued',
      attempt_count: 0,
      next_retry_at: new Date().toISOString(),
    })
    .select('id')
    .single();

  if (error) return { success: false, error: error.message };
  return { success: true, data: { id: String(data.id), skipped: false } };
}

export async function markDeliveryAttemptSucceeded(id: string): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('notification_delivery_attempts')
    .update({ status: 'sent', next_retry_at: null })
    .eq('id', id);
  return error ? { success: false, error: error.message } : { success: true, data: undefined };
}

export async function markDeliveryAttemptFailed(
  id: string,
  errorCode: string,
  classification: DeliveryClassification,
): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('notification_delivery_attempts')
    .update({
      status: classification === 'permanent' ? 'dead_letter' : 'failed',
      error_class: classification === 'permanent' ? 'permanent' : 'transient',
      error_code: errorCode,
    })
    .eq('id', id);
  return error ? { success: false, error: error.message } : { success: true, data: undefined };
}

export async function scheduleDeliveryRetry(
  id: string,
  nextRetryAt: Date,
  errorCode: string,
): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('notification_delivery_attempts')
    .update({
      status: 'failed',
      next_retry_at: nextRetryAt.toISOString(),
      error_class: 'transient',
      error_code: errorCode,
    })
    .eq('id', id);
  return error ? { success: false, error: error.message } : { success: true, data: undefined };
}

export async function deadLetterDeliveryAttempt(
  id: string,
  errorCode: string,
): Promise<ServiceResponse<void>> {
  const { error } = await supabase
    .from('notification_delivery_attempts')
    .update({
      status: 'dead_letter',
      next_retry_at: null,
      error_class: 'permanent',
      error_code: errorCode,
    })
    .eq('id', id);
  return error ? { success: false, error: error.message } : { success: true, data: undefined };
}
