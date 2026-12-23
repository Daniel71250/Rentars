import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware.js';
import { requireAdminRole, requireScope } from '../middleware/admin.middleware.js';
import { messageRateLimiter } from '../middleware/rateLimiter.js';
import { validateBody } from '../validators/booking.validator.js';
import {
  sendMessageSchema,
  reportMessageSchema,
  attachThreadFileSchema,
} from '../validators/message.validator.js';
import {
  sendMessageHandler,
  getConversationHandler,
  getThreadHandler,
  markReadHandler,
  markThreadReadHandler,
  uploadAttachmentHandler,
  getAttachmentHandler,
  reportMessageHandler,
  getMessageEvidenceHandler,
} from '../controllers/message.controller.js';

const router = Router();

// All message routes require an authenticated actor. Participant identity is
// always derived from the authenticated user (req.userId) inside the service
// layer after the thread is resolved from trusted storage — never from request
// bodies, query parameters, or path parameters supplied by the client. A
// thread ID on its own is never authorization.

// NOTE ON ROUTE ORDER: every path below is matched by segment count, so the
// parameterised single-segment routes (`/:otherUserId`, `/:id/read`) can never
// shadow the multi-segment `/threads/...` and `/attachments/...` routes.

// POST /api/v1/messages — send a property inquiry message
// Messaging has its own dedicated budget, keyed by authenticated user ID.
// Size limits are enforced server-side by sendMessageSchema.
router.post('/', authenticate, messageRateLimiter, validateBody(sendMessageSchema), sendMessageHandler);

// POST /api/v1/messages/:id/report — report a message for abuse
// Only authenticated participants of the conversation may report a message.
router.post('/:id/report', authenticate, messageRateLimiter, validateBody(reportMessageSchema), reportMessageHandler);

// GET /api/v1/messages/reports/:reportId/evidence — moderator access to reported evidence
// Gated by admin role and the dedicated moderation evidence scope; access is audited.
// Moderation review is the only path where a non-participant may read message
// content, and it is role- and scope-gated rather than participant-gated.
router.get(
  '/reports/:reportId/evidence',
  authenticate,
  requireAdminRole,
  requireScope('admin:moderation:messages:evidence'),
  getMessageEvidenceHandler,
);

// GET /api/v1/messages/:otherUserId?propertyId=... — list a conversation
// The authenticated user is always one side of the conversation; the
// participant check is enforced against the thread's current participants.
router.get('/:otherUserId', authenticate, getConversationHandler);

// GET /api/v1/messages/threads/:threadId — list messages in a booking thread
// A thread ID alone is not authorization: the thread is resolved from trusted
// storage and the authenticated user must be a current participant.
router.get('/threads/:threadId', authenticate, getThreadHandler);

// PATCH /api/v1/messages/:id/read — mark a message read
router.patch('/:id/read', authenticate, markReadHandler);

// PATCH /api/v1/messages/threads/:threadId/read — mark a thread read
// Read markers are per-user and idempotent; the actor is taken from req.userId.
router.patch('/threads/:threadId/read', authenticate, markThreadReadHandler);

// POST /api/v1/messages/threads/:threadId/attachments — attach a file
// The participant check runs before any metadata is accepted, so an attachment
// can never be bound to a thread the caller cannot read.
router.post(
  '/threads/:threadId/attachments',
  authenticate,
  messageRateLimiter,
  validateBody(attachThreadFileSchema),
  uploadAttachmentHandler,
);

// GET /api/v1/messages/attachments/:attachmentId — download an attachment
// Access is checked against the thread's current participants; unauthorized
// responses do not disclose whether the attachment or thread exists.
router.get('/attachments/:attachmentId', authenticate, getAttachmentHandler);

export default router;
