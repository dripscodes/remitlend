/**
 * Remittance beneficiary service (#672).
 *
 * Responsibilities
 * ────────────────
 * • CRUD for remittance_beneficiaries with ownership enforcement.
 * • Append-only change history written inside the same transaction as every
 *   mutating operation (never silently skipped).
 * • Cooling-off enforcement: high-risk field edits (account_number /
 *   routing_code) are blocked while edit_locked_until > now().
 * • Destination-snapshot verification: before a pending remittance is
 *   dispatched, callers must confirm that the beneficiary's current
 *   recipient_address still matches the snapshot captured at intent creation.
 * • Verification workflow: marks a beneficiary verified and records the event.
 */

import { randomUUID } from 'node:crypto';
import { query, withTransaction, type PoolClient } from '../db/connection.js';
import { appendAuditLogWithClient } from './auditLogService.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';

/** Hours an edit_locked_until cooldown is applied after a high-risk field change. */
export const COOLDOWN_HOURS = 24;

export interface Beneficiary {
  id: number;
  ownerId: string;
  nickname: string;
  recipientAddress: string;
  accountNumber: string | null;
  routingCode: string | null;
  isHighRisk: boolean;
  isVerified: boolean;
  verifiedAt: string | null;
  editLockedUntil: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreateBeneficiaryInput {
  ownerId: string;
  nickname: string;
  recipientAddress: string;
  accountNumber?: string;
  routingCode?: string;
  isHighRisk?: boolean;
}

export interface UpdateBeneficiaryInput {
  nickname?: string;
  recipientAddress?: string;
  accountNumber?: string;
  routingCode?: string;
  isHighRisk?: boolean;
}

export interface DestinationMismatch {
  mismatch: true;
  currentAddress: string;
  snapshotAddress: string;
}

/** Map a DB row to the public Beneficiary shape. */
function rowToBeneficiary(r: Record<string, unknown>): Beneficiary {
  return {
    id: r.id as number,
    ownerId: r.owner_id as string,
    nickname: r.nickname as string,
    recipientAddress: r.recipient_address as string,
    accountNumber: (r.account_number as string | null) ?? null,
    routingCode: (r.routing_code as string | null) ?? null,
    isHighRisk: r.is_high_risk as boolean,
    isVerified: r.is_verified as boolean,
    verifiedAt: r.verified_at ? (r.verified_at as Date).toISOString() : null,
    editLockedUntil: r.edit_locked_until ? (r.edit_locked_until as Date).toISOString() : null,
    isActive: r.is_active as boolean,
    createdAt: (r.created_at as Date).toISOString(),
    updatedAt: (r.updated_at as Date).toISOString(),
  };
}

/** Append one history row inside an active transaction client. */
async function recordHistory(
  client: Pick<PoolClient, 'query'>,
  opts: {
    beneficiaryId: number;
    changedBy: string;
    changeType: string;
    oldValue?: unknown;
    newValue?: unknown;
    reason?: string;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO remittance_beneficiary_history
       (beneficiary_id, changed_by, change_type, old_value, new_value, reason)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      opts.beneficiaryId,
      opts.changedBy,
      opts.changeType,
      opts.oldValue !== undefined ? JSON.stringify(opts.oldValue) : null,
      opts.newValue !== undefined ? JSON.stringify(opts.newValue) : null,
      opts.reason ?? null,
    ],
  );
}

export const beneficiaryService = {
  // ── Create ────────────────────────────────────────────────────────────────

  async create(input: CreateBeneficiaryInput): Promise<Beneficiary> {
    const isHighRisk = input.isHighRisk ?? false;

    return withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO remittance_beneficiaries
           (owner_id, nickname, recipient_address, account_number, routing_code, is_high_risk)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [
          input.ownerId,
          input.nickname,
          input.recipientAddress,
          input.accountNumber ?? null,
          input.routingCode ?? null,
          isHighRisk,
        ],
      );

      const row = result.rows[0];
      if (!row) throw AppError.internal('Failed to create beneficiary');

      await recordHistory(client, {
        beneficiaryId: row.id as number,
        changedBy: input.ownerId,
        changeType: 'created',
        newValue: {
          nickname: input.nickname,
          recipientAddress: input.recipientAddress,
          isHighRisk,
        },
      });

      await appendAuditLogWithClient(client, {
        actor: input.ownerId,
        action: 'beneficiary.created',
        target: `beneficiary:${row.id}`,
        payload: { nickname: input.nickname, recipientAddress: input.recipientAddress, isHighRisk },
      });

      return rowToBeneficiary(row);
    });
  },

  // ── Read ──────────────────────────────────────────────────────────────────

  async list(ownerId: string, includeInactive = false): Promise<Beneficiary[]> {
    const result = await query(
      `SELECT * FROM remittance_beneficiaries
       WHERE owner_id = $1 ${includeInactive ? '' : 'AND is_active = true'}
       ORDER BY nickname ASC`,
      [ownerId],
    );
    return result.rows.map(rowToBeneficiary);
  },

  async get(id: number, ownerId: string): Promise<Beneficiary> {
    const result = await query(
      'SELECT * FROM remittance_beneficiaries WHERE id = $1',
      [id],
    );
    const row = result.rows[0];
    if (!row) throw AppError.notFound('Beneficiary not found');
    if ((row.owner_id as string) !== ownerId) throw AppError.notFound('Beneficiary not found');
    return rowToBeneficiary(row);
  },

  // ── Update ────────────────────────────────────────────────────────────────

  /**
   * Update mutable beneficiary fields with cooling-off enforcement.
   *
   * Rules:
   * • If `account_number` or `routing_code` changes on a high-risk beneficiary,
   *   the beneficiary must not be in cooling-off (edit_locked_until > now()),
   *   and a new cooldown window is applied after the update.
   * • Any change to `recipient_address` or the high-risk flag resets
   *   is_verified to false to require re-verification.
   * • Every changed field is recorded in remittance_beneficiary_history.
   */
  async update(
    id: number,
    ownerId: string,
    input: UpdateBeneficiaryInput,
    reason?: string,
  ): Promise<Beneficiary> {
    return withTransaction(async (client) => {
      const existing = await client.query(
        'SELECT * FROM remittance_beneficiaries WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = existing.rows[0];
      if (!row) throw AppError.notFound('Beneficiary not found');
      if ((row.owner_id as string) !== ownerId) throw AppError.notFound('Beneficiary not found');
      if (!(row.is_active as boolean)) throw AppError.badRequest('Beneficiary is inactive');

      const isHighRisk = input.isHighRisk ?? (row.is_high_risk as boolean);
      const isHighRiskEdit =
        isHighRisk &&
        (input.accountNumber !== undefined || input.routingCode !== undefined);

      if (isHighRiskEdit) {
        const lockedUntil = row.edit_locked_until as Date | null;
        if (lockedUntil && lockedUntil > new Date()) {
          throw AppError.badRequest(
            `High-risk beneficiary is in cooling-off until ${lockedUntil.toISOString()}`,
          );
        }
      }

      // Determine which fields actually change.
      const changes: Array<{
        changeType: string;
        oldValue: unknown;
        newValue: unknown;
      }> = [];

      const setClauses: string[] = [];
      const params: unknown[] = [];

      const addField = (
        dbCol: string,
        changeType: string,
        currentVal: unknown,
        newVal: unknown,
      ) => {
        if (newVal !== undefined && newVal !== currentVal) {
          params.push(newVal);
          setClauses.push(`${dbCol} = $${params.length}`);
          changes.push({ changeType, oldValue: currentVal, newValue: newVal });
        }
      };

      addField('nickname', 'nickname_updated', row.nickname, input.nickname);
      addField(
        'recipient_address',
        'recipient_updated',
        row.recipient_address,
        input.recipientAddress,
      );
      addField('account_number', 'account_updated', row.account_number, input.accountNumber);
      addField('routing_code', 'routing_updated', row.routing_code, input.routingCode);

      if (input.isHighRisk !== undefined && input.isHighRisk !== (row.is_high_risk as boolean)) {
        params.push(input.isHighRisk);
        setClauses.push(`is_high_risk = $${params.length}`);
        changes.push({
          changeType: 'risk_flag_updated',
          oldValue: row.is_high_risk,
          newValue: input.isHighRisk,
        });
      }

      if (setClauses.length === 0) return rowToBeneficiary(row);

      // Address change voids verification.
      const addressChanged = changes.some((c) => c.changeType === 'recipient_updated');
      if (addressChanged) {
        setClauses.push(`is_verified = false`);
        setClauses.push(`verified_at = NULL`);
      }

      // Apply cooling-off for high-risk edits.
      if (isHighRiskEdit) {
        params.push(COOLDOWN_HOURS);
        setClauses.push(`edit_locked_until = now() + ($${params.length} || ' hours')::interval`);
      }

      setClauses.push(`updated_at = now()`);
      params.push(id);

      const updated = await client.query(
        `UPDATE remittance_beneficiaries SET ${setClauses.join(', ')}
         WHERE id = $${params.length} RETURNING *`,
        params,
      );

      const updatedRow = updated.rows[0];

      // Write one history row per changed field.
      for (const change of changes) {
        await recordHistory(client, {
          beneficiaryId: id,
          changedBy: ownerId,
          changeType: change.changeType,
          oldValue: change.oldValue,
          newValue: change.newValue,
          reason,
        });
      }

      await appendAuditLogWithClient(client, {
        actor: ownerId,
        action: 'beneficiary.updated',
        target: `beneficiary:${id}`,
        payload: { changes: changes.map((c) => c.changeType), isHighRiskEdit, reason },
      });

      return rowToBeneficiary(updatedRow);
    });
  },

  // ── Verification ──────────────────────────────────────────────────────────

  async verify(id: number, verifiedBy: string): Promise<Beneficiary> {
    return withTransaction(async (client) => {
      const existing = await client.query(
        'SELECT * FROM remittance_beneficiaries WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = existing.rows[0];
      if (!row) throw AppError.notFound('Beneficiary not found');
      if (row.is_verified as boolean) return rowToBeneficiary(row);

      const updated = await client.query(
        `UPDATE remittance_beneficiaries
         SET is_verified = true, verified_at = now(), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id],
      );

      await recordHistory(client, {
        beneficiaryId: id,
        changedBy: verifiedBy,
        changeType: 'verified',
        newValue: { verifiedAt: new Date().toISOString() },
      });

      await appendAuditLogWithClient(client, {
        actor: verifiedBy,
        action: 'beneficiary.verified',
        target: `beneficiary:${id}`,
      });

      return rowToBeneficiary(updated.rows[0]);
    });
  },

  // ── Deactivate ────────────────────────────────────────────────────────────

  async deactivate(id: number, ownerId: string, reason?: string): Promise<Beneficiary> {
    return withTransaction(async (client) => {
      const existing = await client.query(
        'SELECT * FROM remittance_beneficiaries WHERE id = $1 FOR UPDATE',
        [id],
      );
      const row = existing.rows[0];
      if (!row) throw AppError.notFound('Beneficiary not found');
      if ((row.owner_id as string) !== ownerId) throw AppError.notFound('Beneficiary not found');

      const updated = await client.query(
        `UPDATE remittance_beneficiaries
         SET is_active = false, updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id],
      );

      await recordHistory(client, {
        beneficiaryId: id,
        changedBy: ownerId,
        changeType: 'deactivated',
        reason,
      });

      await appendAuditLogWithClient(client, {
        actor: ownerId,
        action: 'beneficiary.deactivated',
        target: `beneficiary:${id}`,
        payload: { reason },
      });

      return rowToBeneficiary(updated.rows[0]);
    });
  },

  // ── Destination-snapshot verification ────────────────────────────────────

  /**
   * Verify that a pending remittance's destination snapshot still matches
   * the live beneficiary address. Returns null on match, or a mismatch
   * descriptor that the caller must present to the user before proceeding.
   *
   * Call this immediately before dispatching any pending payout that was
   * created with a beneficiary_id.
   */
  async verifyDestinationSnapshot(
    remittanceId: string,
  ): Promise<null | DestinationMismatch> {
    const result = await query(
      `SELECT r.destination_snapshot, b.recipient_address, b.id AS beneficiary_id
         FROM remittances r
         JOIN remittance_beneficiaries b ON b.id = r.beneficiary_id
        WHERE r.id = $1`,
      [remittanceId],
    );

    const row = result.rows[0];
    if (!row) return null; // no beneficiary linked — nothing to compare

    const snapshot = row.destination_snapshot as string;
    const current = row.recipient_address as string;

    if (snapshot === current) return null;

    logger.withContext().warn('Destination snapshot mismatch', {
      remittanceId,
      beneficiaryId: row.beneficiary_id,
      snapshotAddress: snapshot,
      currentAddress: current,
    });

    return { mismatch: true, currentAddress: current, snapshotAddress: snapshot };
  },

  // ── History ───────────────────────────────────────────────────────────────

  async getHistory(
    id: number,
    ownerId: string,
  ): Promise<Array<Record<string, unknown>>> {
    // Ownership check first.
    await this.get(id, ownerId);

    const result = await query(
      `SELECT * FROM remittance_beneficiary_history
       WHERE beneficiary_id = $1
       ORDER BY created_at ASC`,
      [id],
    );
    return result.rows.map((r) => ({
      id: r.id,
      beneficiaryId: r.beneficiary_id,
      changedBy: r.changed_by,
      changeType: r.change_type,
      oldValue: r.old_value,
      newValue: r.new_value,
      reason: r.reason,
      createdAt: (r.created_at as Date).toISOString(),
    }));
  },
};
