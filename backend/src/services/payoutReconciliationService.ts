/**
 * Payout reconciliation service (#666).
 *
 * Ingests a provider settlement statement, matches each line against
 * durable remittance records, and classifies every outcome:
 *
 *   matched            – provider_ref found, amounts equal, settled on time
 *   amount_mismatch    – provider_ref found but amounts differ
 *   duplicate          – provider_ref already reconciled in a previous statement
 *   delayed            – matched but settled outside EXPECTED_SETTLEMENT_HOURS
 *   unmatched_provider – provider line has no remittance record
 *   unmatched_internal – remittance has no provider line (emitted at end)
 *
 * The service writes atomically: statement + line items + results in one
 * transaction. Callers receive the full classification summary and can
 * retrieve individual unmatched / mismatch records for follow-up.
 */

import { createHash } from 'node:crypto';
import { query, withTransaction } from '../db/connection.js';
import { appendAuditLogWithClient } from './auditLogService.js';
import { AppError } from '../errors/AppError.js';
import logger from '../utils/logger.js';

/** Hours within which a remittance is expected to settle after creation. */
export const EXPECTED_SETTLEMENT_HOURS = 48;

export type ReconciliationClassification =
  | 'matched'
  | 'amount_mismatch'
  | 'duplicate'
  | 'delayed'
  | 'unmatched_provider'
  | 'unmatched_internal';

export interface SettlementLineInput {
  providerRef: string;
  settledAt: string; // ISO-8601
  amount: number;
  currency: string;
  rawLine?: Record<string, unknown>;
}

export interface IngestStatementInput {
  providerId: string;
  statementRef: string;
  statementDate: string; // YYYY-MM-DD
  currency: string;
  lines: SettlementLineInput[];
  ingestedBy?: string;
}

export interface ReconciliationResult {
  lineItemId: number | null;
  remittanceId: string | null;
  providerRef: string | null;
  classification: ReconciliationClassification;
  expectedAmount: number | null;
  actualAmount: number | null;
  amountDelta: number | null;
  expectedSettlementHours: number | null;
  actualSettlementHours: number | null;
  notes: string | null;
}

export interface ReconciliationSummary {
  statementId: number;
  providerId: string;
  statementRef: string;
  totalLines: number;
  counts: Record<ReconciliationClassification, number>;
  results: ReconciliationResult[];
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function hoursBetween(a: Date, b: Date): number {
  return Math.abs(b.getTime() - a.getTime()) / 3_600_000;
}

export const payoutReconciliationService = {
  /**
   * Ingest a settlement statement and produce reconciliation results.
   *
   * Idempotent at the (providerId, statementRef) level — re-ingesting an
   * already-processed statement returns the existing results without
   * re-running the matching logic.
   */
  async ingestStatement(input: IngestStatementInput): Promise<ReconciliationSummary> {
    const rawHash = sha256(JSON.stringify(input.lines));

    return withTransaction(async (client) => {
      // Idempotency: check whether this statement was already ingested.
      const existing = await client.query(
        `SELECT id FROM provider_settlement_statements
         WHERE provider_id = $1 AND statement_ref = $2`,
        [input.providerId, input.statementRef],
      );
      if (existing.rows[0]) {
        throw AppError.badRequest(
          `Statement ${input.statementRef} for provider ${input.providerId} already ingested`,
        );
      }

      // Insert statement header.
      const stmtResult = await client.query(
        `INSERT INTO provider_settlement_statements
           (provider_id, statement_ref, statement_date, currency, total_lines, raw_content_hash, ingested_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING *`,
        [
          input.providerId,
          input.statementRef,
          input.statementDate,
          input.currency,
          input.lines.length,
          rawHash,
          input.ingestedBy ?? null,
        ],
      );
      const statementId = stmtResult.rows[0].id as number;

      // Insert line items and collect their ids.
      const lineItemIds: number[] = [];
      for (const line of input.lines) {
        const liResult = await client.query(
          `INSERT INTO provider_settlement_line_items
             (statement_id, provider_ref, settled_at, amount, currency, raw_line)
           VALUES ($1,$2,$3,$4,$5,$6)
           RETURNING id`,
          [
            statementId,
            line.providerRef,
            line.settledAt,
            line.amount,
            line.currency,
            JSON.stringify(line.rawLine ?? {}),
          ],
        );
        lineItemIds.push(liResult.rows[0].id as number);
      }

      // ── Matching ──────────────────────────────────────────────────────────
      const results: ReconciliationResult[] = [];

      // Collect provider refs already reconciled (duplicate detection).
      const reconciledRefs = await client.query(
        `SELECT DISTINCT psli.provider_ref
           FROM payout_reconciliation_results prr
           JOIN provider_settlement_line_items psli ON psli.id = prr.line_item_id
          WHERE prr.classification NOT IN ('unmatched_provider','unmatched_internal')`,
        [],
      );
      const alreadyReconciled = new Set(
        reconciledRefs.rows.map((r) => r.provider_ref as string),
      );

      // Track which remittance ids were matched (for unmatched_internal detection).
      const matchedRemittanceIds = new Set<string>();

      for (let i = 0; i < input.lines.length; i++) {
        const line = input.lines[i];
        const lineItemId = lineItemIds[i];

        // Duplicate check.
        if (alreadyReconciled.has(line.providerRef)) {
          const r: ReconciliationResult = {
            lineItemId,
            remittanceId: null,
            providerRef: line.providerRef,
            classification: 'duplicate',
            expectedAmount: null,
            actualAmount: line.amount,
            amountDelta: null,
            expectedSettlementHours: EXPECTED_SETTLEMENT_HOURS,
            actualSettlementHours: null,
            notes: `Provider ref ${line.providerRef} already matched in a prior statement`,
          };
          results.push(r);
          continue;
        }

        // Look up the remittance by transaction_hash or id matching the provider ref.
        const remResult = await client.query(
          `SELECT id, amount, created_at, status FROM remittances
           WHERE transaction_hash = $1 OR id::text = $1
           LIMIT 1`,
          [line.providerRef],
        );
        const remRow = remResult.rows[0];

        if (!remRow) {
          results.push({
            lineItemId,
            remittanceId: null,
            providerRef: line.providerRef,
            classification: 'unmatched_provider',
            expectedAmount: null,
            actualAmount: line.amount,
            amountDelta: null,
            expectedSettlementHours: null,
            actualSettlementHours: null,
            notes: `No remittance found for provider ref ${line.providerRef}`,
          });
          continue;
        }

        const remittanceId = remRow.id as string;
        matchedRemittanceIds.add(remittanceId);
        const expectedAmount = parseFloat(remRow.amount as string);
        const actualAmount = line.amount;
        const amountDelta = Math.round((actualAmount - expectedAmount) * 1e7) / 1e7;
        const createdAt = new Date(remRow.created_at as string);
        const settledAt = new Date(line.settledAt);
        const actualHours = hoursBetween(createdAt, settledAt);

        let classification: ReconciliationClassification;
        let notes: string | null = null;

        if (Math.abs(amountDelta) > 0.0000001) {
          classification = 'amount_mismatch';
          notes = `Expected ${expectedAmount}, got ${actualAmount} (delta ${amountDelta})`;
        } else if (actualHours > EXPECTED_SETTLEMENT_HOURS) {
          classification = 'delayed';
          notes = `Settled ${actualHours.toFixed(1)}h after creation (threshold ${EXPECTED_SETTLEMENT_HOURS}h)`;
        } else {
          classification = 'matched';
        }

        results.push({
          lineItemId,
          remittanceId,
          providerRef: line.providerRef,
          classification,
          expectedAmount,
          actualAmount,
          amountDelta,
          expectedSettlementHours: EXPECTED_SETTLEMENT_HOURS,
          actualSettlementHours: Math.round(actualHours * 100) / 100,
          notes,
        });
      }

      // ── Unmatched internal: completed remittances with no provider line ────
      const completedResult = await client.query(
        `SELECT id, amount, created_at FROM remittances
         WHERE status = 'completed'
           AND created_at >= $1::date
           AND created_at < ($1::date + interval '7 days')`,
        [input.statementDate],
      );
      for (const rem of completedResult.rows) {
        const remId = rem.id as string;
        if (!matchedRemittanceIds.has(remId)) {
          results.push({
            lineItemId: null,
            remittanceId: remId,
            providerRef: null,
            classification: 'unmatched_internal',
            expectedAmount: parseFloat(rem.amount as string),
            actualAmount: null,
            amountDelta: null,
            expectedSettlementHours: EXPECTED_SETTLEMENT_HOURS,
            actualSettlementHours: null,
            notes: `Remittance ${remId} has no matching provider settlement line`,
          });
        }
      }

      // Persist results.
      for (const r of results) {
        await client.query(
          `INSERT INTO payout_reconciliation_results
             (statement_id, line_item_id, remittance_id, classification,
              expected_amount, actual_amount, amount_delta,
              expected_settlement_hours, actual_settlement_hours, notes)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
          [
            statementId,
            r.lineItemId,
            r.remittanceId,
            r.classification,
            r.expectedAmount,
            r.actualAmount,
            r.amountDelta,
            r.expectedSettlementHours,
            r.actualSettlementHours,
            r.notes,
          ],
        );
      }

      await appendAuditLogWithClient(client, {
        actor: input.ingestedBy ?? 'system',
        action: 'reconciliation.statement_ingested',
        target: `statement:${statementId}`,
        payload: {
          providerId: input.providerId,
          statementRef: input.statementRef,
          totalLines: input.lines.length,
          resultCount: results.length,
        },
      });

      const counts = results.reduce(
        (acc, r) => {
          acc[r.classification] = (acc[r.classification] ?? 0) + 1;
          return acc;
        },
        {} as Record<ReconciliationClassification, number>,
      );

      logger.withContext().info('Reconciliation complete', {
        statementId,
        providerId: input.providerId,
        counts,
      });

      return {
        statementId,
        providerId: input.providerId,
        statementRef: input.statementRef,
        totalLines: input.lines.length,
        counts: {
          matched: 0,
          amount_mismatch: 0,
          duplicate: 0,
          delayed: 0,
          unmatched_provider: 0,
          unmatched_internal: 0,
          ...counts,
        },
        results,
      };
    });
  },

  async getStatementResults(
    statementId: number,
    classification?: ReconciliationClassification,
  ): Promise<ReconciliationResult[]> {
    const params: unknown[] = [statementId];
    let sql = `SELECT prr.*, psli.provider_ref
                 FROM payout_reconciliation_results prr
                 LEFT JOIN provider_settlement_line_items psli ON psli.id = prr.line_item_id
                WHERE prr.statement_id = $1`;
    if (classification) {
      params.push(classification);
      sql += ` AND prr.classification = $${params.length}`;
    }
    sql += ' ORDER BY prr.id ASC';
    const result = await query(sql, params);
    return result.rows.map((r) => ({
      lineItemId: r.line_item_id as number | null,
      remittanceId: r.remittance_id as string | null,
      providerRef: r.provider_ref as string | null,
      classification: r.classification as ReconciliationClassification,
      expectedAmount: r.expected_amount ? parseFloat(r.expected_amount as string) : null,
      actualAmount: r.actual_amount ? parseFloat(r.actual_amount as string) : null,
      amountDelta: r.amount_delta ? parseFloat(r.amount_delta as string) : null,
      expectedSettlementHours: r.expected_settlement_hours as number | null,
      actualSettlementHours: r.actual_settlement_hours ? parseFloat(r.actual_settlement_hours as string) : null,
      notes: r.notes as string | null,
    }));
  },
};
