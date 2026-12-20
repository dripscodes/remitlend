import type { Request, Response } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { payoutReconciliationService } from '../services/payoutReconciliationService.js';
import { AppError } from '../errors/AppError.js';

export const ingestStatement = asyncHandler(async (req: Request, res: Response) => {
  const actor = req.user?.publicKey;
  if (!actor) throw AppError.unauthorized('Wallet address not found');
  const summary = await payoutReconciliationService.ingestStatement({ ...req.body, ingestedBy: actor });
  res.status(201).json({ success: true, data: summary });
});

export const getResults = asyncHandler(async (req: Request, res: Response) => {
  const id = parseInt(req.params.statementId ?? '', 10);
  if (Number.isNaN(id)) throw AppError.badRequest('Invalid statementId');
  const { classification } = req.query as { classification?: string };
  const results = await payoutReconciliationService.getStatementResults(id, classification as any);
  res.json({ success: true, data: results });
});
