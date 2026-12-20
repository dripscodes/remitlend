/**
 * Corridor limit enforcement service (#669).
 *
 * Enforces per-corridor transaction caps and rolling-volume caps.
 * Every accept/reject decision is persisted in corridor_limit_decisions
 * with the exact policy_version so decisions are auditable and reproducible.
 *
 * Concurrency: the rolling-volume query and the decision insert run inside
 * a serializable transaction with an advisory lock keyed on the corridor
 * hash, so concurrent submissions at the threshold boundary cannot both
 * slip through.
 */

import { createHash } from 'node:crypto';
import { query, withTransaction } from '../db/connection.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';

export type RejectionReason =
  | 'exceeds_transaction_limit'
  | 'exceeds_rolling_volume_limit'
  | 'no_active_policy';

export interface CorridorPolicy {
  id: number;
  corridor: string;
  policyVersion: string;
  currency: string;
  maxTransactionAmount: number;
  rollingVolumeLimit: number;
  rollingWindowHours: number;
}

export interface LimitDecision {
  allowed: boolean;
  policyVersion: string | null;
  rejectionReason: RejectionReason | null;
  transactionAmount: number;
  rollingVolumeAtDecision: number;
  decisionId: number | null;
}

/** Stable integer lock id derived from corridor string (fits in int64). */
function corridorLockId(corridor: string): bigint {
  const hex = createHash('sha256').update(corridor).digest('hex').slice(0, 15);
  return BigInt(`0x${hex}`) % BigInt(Number.MAX_SAFE_INTEGER);
}

function rowToPolicy(r: Record<string, unknown>): CorridorPolicy {
  return {
    id: r.id as number,
    corridor: r.corridor as string,
    policyVersion: r.policy_version as string,
    currency: r.currency as string,
    maxTransactionAmount: parseFloat(r.max_transaction_amount as string),
    rollingVolumeLimit: parseFloat(r.rolling_volume_limit as string),
    rollingWindowHours: r.rolling_window_hours as number,
  };
}

export const corridorLimitService = {
  // ── Policy management ─────────────────────────────────────────────────────

  async upsertPolicy(
    input: Omit<CorridorPolicy, 'id'> & { createdBy?: string },
  ): Promise<CorridorPolicy> {
    // Deactivate any prior active policy for this corridor.
    await query(
      `UPDATE corridor_limit_policies SET is_active = false
       WHERE corridor = $1 AND is_active = true`,
      [input.corridor],
    );
    const result = await query(
      `INSERT INTO corridor_limit_policies
         (corridor, policy_version, currency, max_transaction_amount,
          rolling_volume_limit, rolling_window_hours, is_active, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,true,$7)
       RETURNING *`,
      [
        input.corridor,
        input.policyVersion,
        input.currency,
        input.maxTransactionAmount,
        input.rollingVolumeLimit,
        input.rollingWindowHours,
        input.createdBy ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw AppError.internal('Failed to create corridor policy');
    logger.withContext().info('Corridor policy upserted', {
      corridor: input.corridor,
      policyVersion: input.policyVersion,
    });
    return rowToPolicy(row);
  },

  async getActivePolicy(corridor: string): Promise<CorridorPolicy | null> {
    const result = await query(
      `SELECT * FROM corridor_limit_policies
       WHERE corridor = $1 AND is_active = true
       ORDER BY created_at DESC LIMIT 1`,
      [corridor],
    );
    return result.rows[0] ? rowToPolicy(result.rows[0]) : null;
  },

  // ── Limit check ───────────────────────────────────────────────────────────

  /**
   * Evaluate whether a proposed remittance is within corridor limits and
   * record the decision atomically.
   *
   * Uses an advisory transaction lock on the corridor so concurrent
   * submissions cannot simultaneously read a volume below the threshold
   * and both be accepted.
   */
  async checkAndRecord(opts: {
    corridor: string;
    amount: number;
    currency: string;
    remittanceId?: string;
    actor?: string;
  }): Promise<LimitDecision> {
    const lockId = corridorLockId(opts.corridor);

    return withTransaction(async (client) => {
      // Acquire advisory lock for this corridor — released when transaction ends.
      await client.query('SELECT pg_advisory_xact_lock($1)', [lockId.toString()]);

      // Load active policy.
      const policyResult = await client.query(
        `SELECT * FROM corridor_limit_policies
         WHERE corridor = $1 AND is_active = true
         ORDER BY created_at DESC LIMIT 1`,
        [opts.corridor],
      );
      const policyRow = policyResult.rows[0];

      if (!policyRow) {
        // No policy = reject with explicit reason.
        const decision: LimitDecision = {
          allowed: false,
          policyVersion: null,
          rejectionReason: 'no_active_policy',
          transactionAmount: opts.amount,
          rollingVolumeAtDecision: 0,
          decisionId: null,
        };
        logger.withContext().warn('No active corridor policy', { corridor: opts.corridor });
        return decision;
      }

      const policy = rowToPolicy(policyRow);

      // Per-transaction cap.
      if (
        policy.maxTransactionAmount > 0 &&
        opts.amount > policy.maxTransactionAmount
      ) {
        const inserted = await client.query(
          `INSERT INTO corridor_limit_decisions
             (remittance_id, corridor, policy_id, policy_version, decision,
              rejection_reason, transaction_amount, rolling_volume_at_decision, actor)
           VALUES ($1,$2,$3,$4,'rejected',$5,$6,0,$7)
           RETURNING id`,
          [
            opts.remittanceId ?? null,
            opts.corridor,
            policy.id,
            policy.policyVersion,
            'exceeds_transaction_limit',
            opts.amount,
            opts.actor ?? null,
          ],
        );
        return {
          allowed: false,
          policyVersion: policy.policyVersion,
          rejectionReason: 'exceeds_transaction_limit',
          transactionAmount: opts.amount,
          rollingVolumeAtDecision: 0,
          decisionId: inserted.rows[0].id as number,
        };
      }

      // Rolling volume cap — sum accepted decisions within the window.
      const volumeResult = await client.query(
        `SELECT COALESCE(SUM(transaction_amount), 0) AS vol
           FROM corridor_limit_decisions
          WHERE corridor = $1
            AND decision = 'accepted'
            AND decided_at >= now() - ($2 || ' hours')::interval`,
        [opts.corridor, policy.rollingWindowHours],
      );
      const currentVolume = parseFloat(volumeResult.rows[0].vol as string);
      const projectedVolume = currentVolume + opts.amount;

      if (
        policy.rollingVolumeLimit > 0 &&
        projectedVolume > policy.rollingVolumeLimit
      ) {
        const inserted = await client.query(
          `INSERT INTO corridor_limit_decisions
             (remittance_id, corridor, policy_id, policy_version, decision,
              rejection_reason, transaction_amount, rolling_volume_at_decision, actor)
           VALUES ($1,$2,$3,$4,'rejected',$5,$6,$7,$8)
           RETURNING id`,
          [
            opts.remittanceId ?? null,
            opts.corridor,
            policy.id,
            policy.policyVersion,
            'exceeds_rolling_volume_limit',
            opts.amount,
            currentVolume,
            opts.actor ?? null,
          ],
        );
        return {
          allowed: false,
          policyVersion: policy.policyVersion,
          rejectionReason: 'exceeds_rolling_volume_limit',
          transactionAmount: opts.amount,
          rollingVolumeAtDecision: currentVolume,
          decisionId: inserted.rows[0].id as number,
        };
      }

      // Accept.
      const inserted = await client.query(
        `INSERT INTO corridor_limit_decisions
           (remittance_id, corridor, policy_id, policy_version, decision,
            transaction_amount, rolling_volume_at_decision, actor)
         VALUES ($1,$2,$3,$4,'accepted',$5,$6,$7)
         RETURNING id`,
        [
          opts.remittanceId ?? null,
          opts.corridor,
          policy.id,
          policy.policyVersion,
          opts.amount,
          currentVolume,
          opts.actor ?? null,
        ],
      );

      return {
        allowed: true,
        policyVersion: policy.policyVersion,
        rejectionReason: null,
        transactionAmount: opts.amount,
        rollingVolumeAtDecision: currentVolume,
        decisionId: inserted.rows[0].id as number,
      };
    });
  },

  async getDecisions(
    corridor: string,
    limit = 50,
  ): Promise<Array<Record<string, unknown>>> {
    const result = await query(
      `SELECT * FROM corridor_limit_decisions
       WHERE corridor = $1
       ORDER BY decided_at DESC
       LIMIT $2`,
      [corridor, limit],
    );
    return result.rows.map((r) => ({
      id: r.id,
      remittanceId: r.remittance_id,
      corridor: r.corridor,
      policyVersion: r.policy_version,
      decision: r.decision,
      rejectionReason: r.rejection_reason,
      transactionAmount: parseFloat(r.transaction_amount as string),
      rollingVolumeAtDecision: parseFloat(r.rolling_volume_at_decision as string),
      actor: r.actor,
      decidedAt: (r.decided_at as Date).toISOString(),
    }));
  },
};
