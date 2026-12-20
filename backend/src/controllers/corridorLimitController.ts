import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { corridorLimitService } from '../services/corridorLimitService.js';
import { AppError } from '../errors/AppError.js';

export const upsertPolicy = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.user?.publicKey;
  if (!actor) throw AppError.unauthorized('Wallet address not found');
  const policy = await corridorLimitService.upsertPolicy({ ...req.body, createdBy: actor });
  res.status(201).json({ success: true, data: policy });
});

export const getPolicy = asyncHandler(async (req: Request, res: Response) => {
  const { corridor } = req.params as { corridor: string };
  const policy = await corridorLimitService.getActivePolicy(corridor);
  if (!policy) throw AppError.notFound(`No active policy for corridor ${corridor}`);
  res.json({ success: true, data: policy });
});

export const checkLimit = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.user?.publicKey;
  if (!actor) throw AppError.unauthorized('Wallet address not found');
  const { corridor, amount, currency, remittanceId } = req.body as {
    corridor: string; amount: number; currency: string; remittanceId?: string;
  };
  const decision = await corridorLimitService.checkAndRecord({ corridor, amount, currency, remittanceId, actor });
  res.status(decision.allowed ? 200 : 422).json({ success: decision.allowed, data: decision });
});

export const getDecisions = asyncHandler(async (req: Request, res: Response) => {
  const { corridor } = req.params as { corridor: string };
  const limit = parseInt((req.query.limit as string) ?? '50', 10);
  const decisions = await corridorLimitService.getDecisions(corridor, limit);
  res.json({ success: true, data: decisions });
});
