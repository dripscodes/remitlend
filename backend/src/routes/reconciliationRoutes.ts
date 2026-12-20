import { Router } from 'express';
import { requireJwtAuth, requireScopes } from '../middleware/jwtAuth.js';
import { ingestStatement, getResults } from '../controllers/reconciliationController.js';
const router = Router();
router.post('/statements', requireJwtAuth, requireScopes('write:remittances'), ingestStatement);
router.get('/statements/:statementId/results', requireJwtAuth, requireScopes('read:remittances'), getResults);
export default router;
