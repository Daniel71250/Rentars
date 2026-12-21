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

export const reportMessageSchema = z.object({
  reason: z.enum([
    'spam',
    'harassment',
    'unsafe_payment_solicitation',
    'fraud',
    'other',
  ]),
  details: z.string().max(1000).optional(),
});
