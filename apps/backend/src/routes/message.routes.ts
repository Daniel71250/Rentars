import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware.js';
import { requireAdminRole, requireScope } from '../middleware/admin.middleware.js';
import { messageRateLimiter } from '../middleware/rateLimiter.js';
import { validateBody } from '../validators/booking.validator.js';
import { sendMessageSchema, reportMessageSchema } from '../validators/message.validator.js';
import {
  sendMessageHandler,
  getConversationHandler,
  markReadHandler,
  reportMessageHandler,
  getMessageEvidenceHandler,
} from '../controllers/message.controller.js';

const router = Router();

// All message routes require an authenticated actor. Participant identity is
// always derived from the authenticated user (req.user) inside the service
// layer after resolving the booking from trusted storage — never from request
// bodies, query parameters, or path parameters supplied by the client.

// POST /api/v1/messages — send a property inquiry message
// Messaging has its own dedicated budget, keyed by authenticated user ID.
// Size limits are enforced server-side by sendMessageSchema.
router.post('/', authenticate, messageRateLimiter, validateBody(sendMessageSchema), sendMessageHandler);

// POST /api/v1/messages/:id/report — report a message for abuse
// Only authenticated participants of the conversation may report a message.
router.post('/:id/report', authenticate, messageRateLimiter, validateBody(reportMessageSchema), reportMessageHandler);

// GET /api/v1/messages/reports/:reportId/evidence — moderator access to reported evidence
// Gated by admin role and the dedicated moderation evidence scope; access is audited.
router.get(
  '/reports/:reportId/evidence',
  authenticate,
  requireAdminRole,
  requireScope('admin:moderation:messages:evidence'),
  getMessageEvidenceHandler,
);

// PATCH /api/v1/messages/:id/read — mark a message read
router.patch('/:id/read', authenticate, markReadHandler);

// GET /api/v1/messages/:otherUserId?propertyId=... — list a conversation
// Keep this last because it is parameterized.
router.get('/:otherUserId', authenticate, getConversationHandler);

export default router;