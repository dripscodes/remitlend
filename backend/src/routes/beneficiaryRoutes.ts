import { Router } from 'express';
import { requireJwtAuth, requireScopes } from '../middleware/jwtAuth.js';
import {
  listBeneficiaries,
  createBeneficiary,
  getBeneficiary,
  updateBeneficiary,
  verifyBeneficiary,
  deactivateBeneficiary,
  getBeneficiaryHistory,
  checkDestinationSnapshot,
} from '../controllers/beneficiaryController.js';

const router = Router();

router.get('/', requireJwtAuth, requireScopes('read:remittances'), listBeneficiaries);
router.post('/', requireJwtAuth, requireScopes('write:remittances'), createBeneficiary);
router.get('/:id', requireJwtAuth, requireScopes('read:remittances'), getBeneficiary);
router.patch('/:id', requireJwtAuth, requireScopes('write:remittances'), updateBeneficiary);
router.post('/:id/verify', requireJwtAuth, requireScopes('write:remittances'), verifyBeneficiary);
router.delete('/:id', requireJwtAuth, requireScopes('write:remittances'), deactivateBeneficiary);
router.get('/:id/history', requireJwtAuth, requireScopes('read:remittances'), getBeneficiaryHistory);
router.get(
  '/snapshot-check/:remittanceId',
  requireJwtAuth,
  requireScopes('read:remittances'),
  checkDestinationSnapshot,
);

export default router;
