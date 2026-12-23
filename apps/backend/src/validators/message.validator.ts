import { z } from 'zod';

export const sendMessageSchema = z.object({
  propertyId: z
    .string({ required_error: 'propertyId is required' })
    .uuid('propertyId must be a valid UUID'),
  body: z
    .string({ required_error: 'body is required' })
    .min(1, 'body must not be empty')
    .max(2000, 'body must be at most 2000 characters'),
  recipientId: z.string().uuid('recipientId must be a valid UUID').optional(),
});

/**
 * Report reasons accepted for message abuse reports. This list mirrors the
 * CHECK constraint on `abuse_reports.reason` exactly — a reason that passes
 * validation here must never be rejected by the database.
 */
export const MESSAGE_REPORT_REASONS = [
  'spam',
  'harassment',
  'hate_speech',
  'phishing',
  'unsafe_link',
  'impersonation',
  'inappropriate_content',
  'other',
] as const;

export const reportMessageSchema = z.object({
  reason: z.enum(MESSAGE_REPORT_REASONS, {
    errorMap: () => ({ message: 'A valid report reason is required' }),
  }),
  details: z
    .string()
    .max(1000, 'report details must be at most 1000 characters')
    .optional(),
});

/** Maximum accepted message attachment size in bytes (25 MB). */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Attachment content types accepted for message threads. */
export const ATTACHMENT_CONTENT_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const;

/**
 * Metadata for an attachment bound to a message thread. The bytes themselves
 * are uploaded out-of-band to object storage; only durable metadata is posted
 * here, and the participant check runs server-side before it is accepted.
 */
export const attachThreadFileSchema = z.object({
  messageId: z.string().uuid('messageId must be a valid UUID').optional(),
  fileName: z
    .string({ required_error: 'fileName is required' })
    .min(1, 'fileName must not be empty')
    .max(255, 'fileName must be at most 255 characters'),
  contentType: z.enum(ATTACHMENT_CONTENT_TYPES, {
    errorMap: () => ({ message: 'contentType must be a supported attachment type' }),
  }),
  sizeBytes: z
    .number({ required_error: 'sizeBytes is required' })
    .int('sizeBytes must be an integer')
    .positive('sizeBytes must be greater than zero')
    .max(ATTACHMENT_MAX_BYTES, 'attachment exceeds the 25 MB limit'),
  storagePath: z
    .string({ required_error: 'storagePath is required' })
    .min(1, 'storagePath must not be empty')
    .max(1024, 'storagePath must be at most 1024 characters'),
});
