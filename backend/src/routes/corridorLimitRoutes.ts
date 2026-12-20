import { Router } from 'express';
import { requireJwtAuth, requireScopes } from '../middleware/jwtAuth.js';
import { upsertPolicy, getPolicy, checkLimit, getDecisions } from '../controllers/corridorLimitController.js';
const router = Router();
router.post('/policies', requireJwtAuth, requireScopes('write:remittances'), upsertPolicy);
router.get('/policies/:corridor', requireJwtAuth, requireScopes('read:remittances'), getPolicy);
router.post('/check', requireJwtAuth, requireScopes('write:remittances'), checkLimit);
router.get('/decisions/:corridor', requireJwtAuth, requireScopes('read:remittances'), getDecisions);
export default router;
