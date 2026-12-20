/**
 * Payout reconciliation against provider settlement statements (#666).
 *
 * provider_settlement_statements – one row per ingested statement file.
 * provider_settlement_line_items – individual entries from the statement file.
 * payout_reconciliation_results  – per-line match outcome against remittances.
 *
 * Match classifications:
 *   matched            – line matched a remittance with no discrepancy
 *   amount_mismatch    – matched by reference but amounts differ
 *   duplicate          – same provider reference already reconciled
 *   delayed            – matched but settled outside expected settlement window
 *   unmatched_provider – line has no corresponding remittance
 *   unmatched_internal – remittance has no corresponding provider line
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createTable('provider_settlement_statements', {
    id: 'id',
    provider_id: { type: 'varchar(64)', notNull: true },
    statement_ref: { type: 'varchar(128)', notNull: true },
    statement_date: { type: 'date', notNull: true },
    currency: { type: 'varchar(16)', notNull: true },
    total_lines: { type: 'integer', notNull: true },
    raw_content_hash: { type: 'char(64)', notNull: true },
    ingested_by: { type: 'varchar(64)', notNull: false },
    ingested_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'provider_settlement_statements',
    'provider_settlement_statements_ref_unique',
    { unique: ['provider_id', 'statement_ref'] },
  );
  pgm.createIndex('provider_settlement_statements', ['provider_id', 'statement_date'], {
    name: 'idx_pss_provider_date',
  });

  pgm.createTable('provider_settlement_line_items', {
    id: 'id',
    statement_id: {
      type: 'integer',
      notNull: true,
      references: '"provider_settlement_statements"',
      onDelete: 'CASCADE',
    },
    provider_ref: { type: 'varchar(128)', notNull: true },
    settled_at: { type: 'timestamptz', notNull: true },
    amount: { type: 'numeric(20,7)', notNull: true },
    currency: { type: 'varchar(16)', notNull: true },
    raw_line: { type: 'jsonb', notNull: true },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'provider_settlement_line_items',
    'provider_settlement_line_items_stmt_ref_unique',
    { unique: ['statement_id', 'provider_ref'] },
  );
  pgm.createIndex('provider_settlement_line_items', 'provider_ref', {
    name: 'idx_psli_provider_ref',
  });

  pgm.createTable('payout_reconciliation_results', {
    id: 'id',
    statement_id: {
      type: 'integer',
      notNull: true,
      references: '"provider_settlement_statements"',
      onDelete: 'CASCADE',
    },
    line_item_id: {
      type: 'integer',
      notNull: false,
      references: '"provider_settlement_line_items"',
      onDelete: 'SET NULL',
    },
    remittance_id: { type: 'uuid', notNull: false },
    classification: { type: 'varchar(32)', notNull: true },
    expected_amount: { type: 'numeric(20,7)', notNull: false },
    actual_amount: { type: 'numeric(20,7)', notNull: false },
    amount_delta: { type: 'numeric(20,7)', notNull: false },
    // Expected settlement window in hours for delay detection.
    expected_settlement_hours: { type: 'integer', notNull: false },
    actual_settlement_hours: { type: 'numeric(10,2)', notNull: false },
    notes: { type: 'text', notNull: false },
    resolved_at: { type: 'timestamptz', notNull: false },
    resolved_by: { type: 'varchar(64)', notNull: false },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'payout_reconciliation_results',
    'payout_reconciliation_results_classification_check',
    {
      check: "classification IN ('matched','amount_mismatch','duplicate','delayed','unmatched_provider','unmatched_internal')",
    },
  );

  pgm.createIndex('payout_reconciliation_results', ['statement_id', 'classification'], {
    name: 'idx_prr_statement_classification',
  });
  pgm.createIndex('payout_reconciliation_results', 'remittance_id', {
    name: 'idx_prr_remittance_id',
    where: 'remittance_id IS NOT NULL',
  });
};

export const down = (pgm) => {
  pgm.dropTable('payout_reconciliation_results');
  pgm.dropTable('provider_settlement_line_items');
  pgm.dropTable('provider_settlement_statements');
};
