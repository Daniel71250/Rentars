import type { Response } from 'express';
import type { AuthRequest } from '../middleware/auth.middleware.js';
import {
  sendMessage,
  getConversation,
  getThread,
  markMessageRead,
  markThreadRead,
  attachThreadFile,
  getAttachment,
  reportMessage,
  getReportedMessageEvidence,
} from '../services/message.service.js';
import { MESSAGE_REPORT_REASONS } from '../validators/message.validator.js';

const NOT_FOUND_ERROR = 'Conversation not found';

/**
 * Authorization failures all collapse to one non-enumerating 404 body. The
 * caller cannot distinguish "thread does not exist", "you are not a
 * participant", and "the account was deleted", so a thread, message, or
 * attachment id can never be probed for existence.
 */
function isNotFoundError(error: string | undefined): boolean {
  return (
    error === 'Conversation not found' ||
    error === 'Property not found' ||
    error === 'Message not found' ||
    error === 'Not authorized'
  );
}

/**
 * Fail a read request without echoing internals. Read paths return the same
 * uniform body for an authorization failure and for an infrastructure failure
 * so error responses never disclose whether a thread exists.
 */
function failRead(res: Response, error: string | undefined): void {
  if (isNotFoundError(error)) {
    res.status(404).json({ error: NOT_FOUND_ERROR });
    return;
  }
  res.status(500).json({ error: 'Failed to load conversation' });
}

export async function sendMessageHandler(req: AuthRequest, res: Response): Promise<void> {
  const senderId = req.userId;
  if (!senderId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { propertyId, body, recipientId } = req.body;
  // The authenticated actor is always the sender; any senderId in the body is ignored.
  const result = await sendMessage(senderId, propertyId, body, recipientId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function getConversationHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { otherUserId } = req.params;
  const propertyId = req.query.propertyId as string | undefined;
  if (!propertyId) {
    res.status(400).json({ error: 'propertyId query parameter is required' });
    return;
  }

  const result = await getConversation(userId, otherUserId, propertyId);

  if (!result.success) {
    failRead(res, result.error);
    return;
  }

  res.json(result.data);
}

/**
 * GET /api/v1/messages/threads/:threadId
 *
 * A thread id alone is not authorization: the service resolves the thread from
 * trusted storage and requires the authenticated user to already participate in
 * it. Non-participants receive the same 404 as a caller probing a thread that
 * does not exist.
 */
export async function getThreadHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { threadId } = req.params;
  if (!threadId || typeof threadId !== 'string') {
    res.status(400).json({ error: 'threadId is required' });
    return;
  }

  const result = await getThread(userId, threadId);

  if (!result.success) {
    failRead(res, result.error);
    return;
  }

  res.json(result.data);
}

export async function markReadHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const result = await markMessageRead(req.params.id, userId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * PATCH /api/v1/messages/threads/:threadId/read
 *
 * Marks every currently-unread message addressed to the caller in one thread.
 * The actor is taken from the authenticated session — the request carries no
 * identity — and the write is scoped to rows the caller is the recipient of,
 * so it can never mark another user's messages read.
 */
export async function markThreadReadHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { threadId } = req.params;
  if (!threadId || typeof threadId !== 'string') {
    res.status(400).json({ error: 'threadId is required' });
    return;
  }

  const result = await markThreadRead(userId, threadId);

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.json(result.data);
}

/**
 * POST /api/v1/messages/threads/:threadId/attachments
 *
 * Body is validated by `attachThreadFileSchema` before this runs. The
 * participant check happens inside the service against the resolved thread, so
 * an attachment can never be bound to a thread the caller cannot read, and a
 * caller-supplied `messageId` is verified to belong to that same thread.
 */
export async function uploadAttachmentHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { threadId } = req.params;
  if (!threadId || typeof threadId !== 'string') {
    res.status(400).json({ error: 'threadId is required' });
    return;
  }

  const { messageId, fileName, contentType, sizeBytes, storagePath } = req.body ?? {};

  const result = await attachThreadFile(userId, threadId, {
    messageId,
    fileName,
    contentType,
    sizeBytes,
    storagePath,
  });

  if (!result.success) {
    if (isNotFoundError(result.error)) {
      res.status(404).json({ error: NOT_FOUND_ERROR });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

/**
 * GET /api/v1/messages/attachments/:attachmentId
 *
 * Returns durable metadata plus a short-lived signed URL. Access is decided by
 * thread participation, and a refusal is indistinguishable from a missing
 * attachment so ids cannot be enumerated.
 */
export async function getAttachmentHandler(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.userId;
  if (!userId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const { attachmentId } = req.params;
  if (!attachmentId || typeof attachmentId !== 'string') {
    res.status(400).json({ error: 'attachmentId is required' });
    return;
  }

  const result = await getAttachment(userId, attachmentId);

  if (!result.success) {
    failRead(res, result.error);
    return;
  }

  res.json(result.data);
}

/**
 * Report reasons accepted by the controller. Shared with the request validator
 * so the app layer and the `abuse_reports.reason` CHECK constraint can never
 * drift apart — a reason that passes validation is always storable.
 */
const ALLOWED_REPORT_REASONS = new Set<string>(MESSAGE_REPORT_REASONS);

const MAX_REPORT_DETAILS_LENGTH = 1000;

export async function reportMessageHandler(req: AuthRequest, res: Response): Promise<void> {
  const reporterId = req.userId;
  if (!reporterId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const messageId = req.params.id;
  if (!messageId || typeof messageId !== 'string') {
    res.status(400).json({ error: 'messageId is required' });
    return;
  }

  const { reason, details } = req.body ?? {};

  if (typeof reason !== 'string' || !ALLOWED_REPORT_REASONS.has(reason)) {
    res.status(400).json({ error: 'A valid report reason is required' });
    return;
  }

  if (details !== undefined && details !== null) {
    if (typeof details !== 'string') {
      res.status(400).json({ error: 'Report details must be a string' });
      return;
    }
    if (details.length > MAX_REPORT_DETAILS_LENGTH) {
      res.status(400).json({ error: 'Report details are too long' });
      return;
    }
  }

  const result = await reportMessage(reporterId, messageId, reason, details ?? undefined);

  if (!result.success) {
    // Do not leak whether the message exists to non-participants.
    if (result.error === 'Message not found' || result.error === 'Not a participant') {
      res.status(404).json({ error: 'Message not found' });
      return;
    }
    if (result.error === 'Already reported') {
      res.status(409).json({ error: 'Message has already been reported' });
      return;
    }
    if (result.error === 'Rate limit exceeded') {
      res.status(429).json({ error: 'Too many reports, please try again later' });
      return;
    }
    res.status(400).json({ error: result.error });
    return;
  }

  res.status(201).json(result.data);
}

export async function getMessageEvidenceHandler(req: AuthRequest, res: Response): Promise<void> {
  const reviewerId = req.userId;
  if (!reviewerId) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  const reportId = req.params.reportId;
  if (!reportId || typeof reportId !== 'string') {
    res.status(400).json({ error: 'reportId is required' });
    return;
  }

  // Signature is (reportId, reviewerId) — the report must be resolved first so
  // the reviewer's role can be checked against it.
  const result = await getReportedMessageEvidence(reportId, reviewerId);

  if (!result.success) {
    // Map authorization failures to 403/404 without leaking message existence.
    if (result.error === 'Forbidden') {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    if (result.error === 'Report not found' || result.error === 'Message not found') {
      res.status(404).json({ error: 'Report not found' });
      return;
    }
    res.status(500).json({ error: result.error });
    return;
  }

  res.json(result.data);
}
