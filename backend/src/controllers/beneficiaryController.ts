import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { beneficiaryService } from '../services/beneficiaryService.js';
import { AppError } from '../errors/AppError.js';

export const listBeneficiaries = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const includeInactive = req.query.include_inactive === 'true';
  const beneficiaries = await beneficiaryService.list(ownerId, includeInactive);
  res.json({ success: true, data: beneficiaries });
});

export const createBeneficiary = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const { nickname, recipientAddress, accountNumber, routingCode, isHighRisk } = req.body;
  const beneficiary = await beneficiaryService.create({
    ownerId,
    nickname,
    recipientAddress,
    accountNumber,
    routingCode,
    isHighRisk,
  });
  res.status(201).json({ success: true, data: beneficiary });
});

export const getBeneficiary = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.id ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid beneficiary id');
  const beneficiary = await beneficiaryService.get(id, ownerId);
  res.json({ success: true, data: beneficiary });
});

export const updateBeneficiary = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.id ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid beneficiary id');
  const { nickname, recipientAddress, accountNumber, routingCode, isHighRisk, reason } = req.body;
  const beneficiary = await beneficiaryService.update(
    id,
    ownerId,
    { nickname, recipientAddress, accountNumber, routingCode, isHighRisk },
    reason,
  );
  res.json({ success: true, data: beneficiary });
});

export const verifyBeneficiary = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.user?.publicKey;
  if (!actor) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.id ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid beneficiary id');
  const beneficiary = await beneficiaryService.verify(id, actor);
  res.json({ success: true, data: beneficiary });
});

export const deactivateBeneficiary = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.id ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid beneficiary id');
  const { reason } = req.body as { reason?: string };
  const beneficiary = await beneficiaryService.deactivate(id, ownerId, reason);
  res.json({ success: true, data: beneficiary });
});

export const getBeneficiaryHistory = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const id = parseInt(req.params.id ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid beneficiary id');
  const history = await beneficiaryService.getHistory(id, ownerId);
  res.json({ success: true, data: history });
});

export const checkDestinationSnapshot = asyncHandler(async (req: Request, res: Response) => {
  const ownerId = req.user?.publicKey;
  if (!ownerId) throw AppError.unauthorized('Wallet address not found');
  const { remittanceId } = req.params as { remittanceId: string };
  const mismatch = await beneficiaryService.verifyDestinationSnapshot(remittanceId);
  if (mismatch) {
    res.status(409).json({ success: false, mismatch: true, data: mismatch });
  } else {
    res.json({ success: true, mismatch: false });
  }
});
