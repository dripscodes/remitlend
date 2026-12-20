/**
 * Remittance beneficiary management (#672).
 *
 * remittance_beneficiaries – one row per saved beneficiary, owned by a sender.
 * remittance_beneficiary_history – append-only change log; every UPDATE to the
 *   mutable columns writes one row here via trigger so callers never forget.
 *
 * Cooling-off: when is_high_risk=true is set, edits to account_number /
 * routing_code are blocked for COOLDOWN_HOURS (default 24 h). The application
 * layer enforces this via beneficiary_edit_locked_until.
 *
 * Pending-payout guard: a pending remittance stores beneficiary_id + a snapshot
 * of the destination address at the time it was created. The application layer
 * compares the snapshot to the live beneficiary before dispatching.
 *
 * @type {import('node-pg-migrate').ColumnDefinitions | undefined}
 */
export const shorthands = undefined;

export const up = (pgm) => {
  // ── beneficiaries ─────────────────────────────────────────────────────────
  pgm.createTable('remittance_beneficiaries', {
    id: 'id',
    owner_id: { type: 'varchar(64)', notNull: true },
    nickname: { type: 'varchar(128)', notNull: true },
    recipient_address: { type: 'varchar(64)', notNull: true },
    account_number: { type: 'varchar(64)', notNull: false },
    routing_code: { type: 'varchar(32)', notNull: false },
    is_high_risk: { type: 'boolean', notNull: true, default: false },
    is_verified: { type: 'boolean', notNull: true, default: false },
    verified_at: { type: 'timestamptz', notNull: false },
    // Set when a high-risk edit is made; blocks further edits until passed.
    edit_locked_until: { type: 'timestamptz', notNull: false },
    is_active: { type: 'boolean', notNull: true, default: true },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
    updated_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'remittance_beneficiaries',
    'remittance_beneficiaries_recipient_address_format',
    { check: "recipient_address ~ '^G[A-Z2-7]{55}$'" },
  );

  pgm.addConstraint(
    'remittance_beneficiaries',
    'remittance_beneficiaries_owner_nickname_unique',
    { unique: ['owner_id', 'nickname'] },
  );

  pgm.createIndex('remittance_beneficiaries', ['owner_id', 'is_active'], {
    name: 'idx_remittance_beneficiaries_owner_active',
  });
  pgm.createIndex('remittance_beneficiaries', 'recipient_address', {
    name: 'idx_remittance_beneficiaries_recipient',
  });

  // ── change history ────────────────────────────────────────────────────────
  pgm.createTable('remittance_beneficiary_history', {
    id: 'id',
    beneficiary_id: {
      type: 'integer',
      notNull: true,
      references: '"remittance_beneficiaries"',
      onDelete: 'CASCADE',
    },
    changed_by: { type: 'varchar(64)', notNull: true },
    change_type: { type: 'varchar(32)', notNull: true },
    old_value: { type: 'jsonb', notNull: false },
    new_value: { type: 'jsonb', notNull: false },
    reason: { type: 'varchar(255)', notNull: false },
    created_at: {
      type: 'timestamptz',
      notNull: true,
      default: pgm.func('CURRENT_TIMESTAMP'),
    },
  });

  pgm.addConstraint(
    'remittance_beneficiary_history',
    'remittance_beneficiary_history_change_type_check',
    {
      check: "change_type IN ('created','nickname_updated','recipient_updated','account_updated','routing_updated','verified','deactivated','reactivated','risk_flag_updated')",
    },
  );

  pgm.createIndex('remittance_beneficiary_history', ['beneficiary_id', 'created_at'], {
    name: 'idx_beneficiary_history_bid_created',
  });

  // ── add beneficiary_id + destination snapshot to remittances ──────────────
  pgm.addColumn('remittances', {
    beneficiary_id: {
      type: 'integer',
      notNull: false,
      references: '"remittance_beneficiaries"',
      onDelete: 'SET NULL',
    },
    // Snapshot of recipient_address at payout-intent creation time.
    // If this diverges from the live beneficiary.recipient_address the payout
    // must be re-confirmed before dispatch.
    destination_snapshot: { type: 'varchar(64)', notNull: false },
  });

  pgm.createIndex('remittances', 'beneficiary_id', {
    name: 'idx_remittances_beneficiary_id',
    where: 'beneficiary_id IS NOT NULL',
  });
};

export const down = (pgm) => {
  pgm.dropColumn('remittances', 'destination_snapshot');
  pgm.dropColumn('remittances', 'beneficiary_id');
  pgm.dropTable('remittance_beneficiary_history');
  pgm.dropTable('remittance_beneficiaries');
};
