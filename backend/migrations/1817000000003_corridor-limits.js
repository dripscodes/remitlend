/**
 * Configurable corridor limits with auditable decisions (#669).
 *
 * corridor_limit_policies – versioned per-corridor policy rows.
 *   Each corridor (e.g. "PH-US") carries a per-transaction cap and a
 *   rolling-volume cap over a configurable window. Policy rows are
 *   immutable after creation; a new policy_version supersedes the old one.
 *
 * corridor_limit_decisions – append-only record of every accept/reject
 *   decision made against a policy, with the exact policy_version and
 *   rejection reason captured so decisions are reproducible.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

export const up = (pgm) => {
  pgm.createTable('corridor_limit_policies', {
    id: 'id',
    corridor: { type: 'varchar(16)', notNull: true },
    policy_version: { type: 'varchar(32)', notNull: true },
    currency: { type: 'varchar(16)', notNull: true },
    // 0 = no cap
    max_transaction_amount: { type: 'numeric(20,7)', notNull: true, default: 0 },
    // Rolling volume cap
    rolling_volume_limit: { type: 'numeric(20,7)', notNull: true, default: 0 },
    rolling_window_hours: { type: 'integer', notNull: true, default: 24 },
    is_active: { type: 'boolean', notNull: true, default: true },
    created_by: { type: 'varchar(64)', notNull: false },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint('corridor_limit_policies', 'corridor_limit_policies_corridor_version_unique', {
    unique: ['corridor', 'policy_version'],
  });
  pgm.addConstraint('corridor_limit_policies', 'corridor_limit_policies_amounts_check', {
    check: 'max_transaction_amount >= 0 AND rolling_volume_limit >= 0 AND rolling_window_hours > 0',
  });

  pgm.createIndex('corridor_limit_policies', ['corridor', 'is_active'], {
    name: 'idx_clp_corridor_active',
  });

  pgm.createTable('corridor_limit_decisions', {
    id: 'id',
    remittance_id: { type: 'uuid', notNull: false },
    corridor: { type: 'varchar(16)', notNull: true },
    policy_id: {
      type: 'integer',
      notNull: true,
      references: '"corridor_limit_policies"',
      onDelete: 'RESTRICT',
    },
    policy_version: { type: 'varchar(32)', notNull: true },
    decision: { type: 'varchar(8)', notNull: true },
    rejection_reason: { type: 'varchar(64)', notNull: false },
    transaction_amount: { type: 'numeric(20,7)', notNull: true },
    rolling_volume_at_decision: { type: 'numeric(20,7)', notNull: true },
    actor: { type: 'varchar(64)', notNull: false },
    decided_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint('corridor_limit_decisions', 'corridor_limit_decisions_decision_check', {
    check: "decision IN ('accepted','rejected')",
  });
  pgm.addConstraint('corridor_limit_decisions', 'corridor_limit_decisions_reason_check', {
    check: "decision = 'accepted' OR rejection_reason IS NOT NULL",
  });

  pgm.createIndex('corridor_limit_decisions', ['corridor', 'decided_at'], {
    name: 'idx_cld_corridor_decided',
  });
  pgm.createIndex('corridor_limit_decisions', 'remittance_id', {
    name: 'idx_cld_remittance_id',
    where: 'remittance_id IS NOT NULL',
  });
};

export const down = (pgm) => {
  pgm.dropTable('corridor_limit_decisions');
  pgm.dropTable('corridor_limit_policies');
};
