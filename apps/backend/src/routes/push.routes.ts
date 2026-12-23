import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware.js';
import {
  registerPushSubscription,
  unregisterPushSubscription,
  listPushSubscriptions,
  renewPushSubscription,
  detachAllPushSubscriptions,
} from '../controllers/push.controller.js';

const router = Router();

// POST /api/v1/push/subscribe — register a push subscription
router.post('/subscribe', authenticate, registerPushSubscription);

// POST /api/v1/push/unsubscribe — unregister a push subscription
router.post('/unsubscribe', authenticate, unregisterPushSubscription);

// POST /api/v1/push/renew — renew/refresh an existing push subscription
router.post('/renew', authenticate, renewPushSubscription);

// GET /api/v1/push/subscriptions — list the user's subscription count
router.get('/subscriptions', authenticate, listPushSubscriptions);

// POST /api/v1/push/detach — remove all push subscriptions for the current user
router.post('/detach', authenticate, detachAllPushSubscriptions);

export default router;