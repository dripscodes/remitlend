/**
 * Tests for beneficiaryService (#672).
 *
 * Uses a jest-mocked DB so no live Postgres is needed.
 */

jest.mock('../db/connection.js', () => ({
  query: jest.fn(),
  withTransaction: jest.fn(),
}));
jest.mock('../db/transaction.js', () => ({
  withTransaction: jest.fn(),
}));
jest.mock('../services/auditLogService.js', () => ({
  appendAuditLogWithClient: jest.fn().mockResolvedValue(null),
}));

import { beneficiaryService, COOLDOWN_HOURS } from '../services/beneficiaryService.js';
import * as conn from '../db/connection.js';
import * as txModule from '../db/transaction.js';
import { AppError } from '../errors/AppError.js';

const mockQuery = conn.query as jest.Mock;
const mockWithTransaction = txModule.withTransaction as jest.Mock;

/** Helper: make withTransaction call its callback with a fake client. */
function useTx(queryResults: Array<{ rows: unknown[] }>) {
  let callIndex = 0;
  const fakeClient = {
    query: jest.fn().mockImplementation(() => {
      const result = queryResults[callIndex] ?? { rows: [] };
      callIndex++;
      return Promise.resolve(result);
    }),
  };
  mockWithTransaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(fakeClient));
  return fakeClient;
}

const baseRow = {
  id: 1,
  owner_id: 'GABC123',
  nickname: 'Alice',
  recipient_address: 'G' + 'A'.repeat(55),
  account_number: null,
  routing_code: null,
  is_high_risk: false,
  is_verified: false,
  verified_at: null,
  edit_locked_until: null,
  is_active: true,
  created_at: new Date('2024-01-01T00:00:00Z'),
  updated_at: new Date('2024-01-01T00:00:00Z'),
};

afterEach(() => {
  jest.resetAllMocks();
});

describe('beneficiaryService.create', () => {
  it('inserts a row, writes history, and returns the mapped beneficiary', async () => {
    useTx([
      { rows: [baseRow] }, // INSERT remittance_beneficiaries
      { rows: [] },        // INSERT history
      { rows: [] },        // appendAuditLog (mocked separately, so this may not fire)
    ]);

    const result = await beneficiaryService.create({
      ownerId: 'GABC123',
      nickname: 'Alice',
      recipientAddress: baseRow.recipient_address,
    });

    expect(result.id).toBe(1);
    expect(result.ownerId).toBe('GABC123');
    expect(result.isHighRisk).toBe(false);
  });
});

describe('beneficiaryService.list', () => {
  it('returns active beneficiaries for owner', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [baseRow] });
    const list = await beneficiaryService.list('GABC123');
    expect(list).toHaveLength(1);
    expect(list[0].nickname).toBe('Alice');
  });
});

describe('beneficiaryService.get', () => {
  it('throws notFound when id missing', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(beneficiaryService.get(99, 'GABC123')).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('throws notFound when owner mismatch', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ...baseRow, owner_id: 'OTHER' }] });
    await expect(beneficiaryService.get(1, 'GABC123')).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe('beneficiaryService.update – cooling-off', () => {
  it('blocks high-risk account_number change while locked', async () => {
    const lockedRow = {
      ...baseRow,
      is_high_risk: true,
      edit_locked_until: new Date(Date.now() + 3_600_000), // 1 h in future
    };

    useTx([{ rows: [lockedRow] }]); // SELECT … FOR UPDATE

    await expect(
      beneficiaryService.update(1, 'GABC123', { accountNumber: '9999' }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('allows high-risk account_number change when cooldown has expired', async () => {
    const expiredRow = {
      ...baseRow,
      is_high_risk: true,
      edit_locked_until: new Date(Date.now() - 1000), // past
    };
    const updatedRow = { ...expiredRow, account_number: '9999', is_active: true };

    useTx([
      { rows: [expiredRow] },  // SELECT … FOR UPDATE
      { rows: [updatedRow] },  // UPDATE … RETURNING
      { rows: [] },            // history
      { rows: [] },            // audit log
    ]);

    const result = await beneficiaryService.update(1, 'GABC123', { accountNumber: '9999' });
    expect(result.accountNumber).toBe('9999');
  });
});

describe('beneficiaryService.verify', () => {
  it('marks beneficiary as verified', async () => {
    const verifiedRow = { ...baseRow, is_verified: true, verified_at: new Date() };
    useTx([
      { rows: [baseRow] },     // SELECT … FOR UPDATE
      { rows: [verifiedRow] }, // UPDATE
      { rows: [] },            // history
      { rows: [] },            // audit log
    ]);

    const result = await beneficiaryService.verify(1, 'GADMIN');
    expect(result.isVerified).toBe(true);
  });

  it('is idempotent when already verified', async () => {
    const alreadyVerified = { ...baseRow, is_verified: true, verified_at: new Date() };
    useTx([{ rows: [alreadyVerified] }]);

    const result = await beneficiaryService.verify(1, 'GADMIN');
    expect(result.isVerified).toBe(true);
  });
});

describe('beneficiaryService.verifyDestinationSnapshot', () => {
  it('returns null when addresses match', async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [{
        destination_snapshot: baseRow.recipient_address,
        recipient_address: baseRow.recipient_address,
        beneficiary_id: 1,
      }],
    });
    const result = await beneficiaryService.verifyDestinationSnapshot('rem-1');
    expect(result).toBeNull();
  });

  it('returns mismatch descriptor when addresses differ', async () => {
    const different = 'G' + 'B'.repeat(55);
    mockQuery.mockResolvedValueOnce({
      rows: [{
        destination_snapshot: baseRow.recipient_address,
        recipient_address: different,
        beneficiary_id: 1,
      }],
    });
    const result = await beneficiaryService.verifyDestinationSnapshot('rem-1');
    expect(result).toMatchObject({ mismatch: true, currentAddress: different });
  });

  it('returns null when no beneficiary is linked', async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const result = await beneficiaryService.verifyDestinationSnapshot('rem-1');
    expect(result).toBeNull();
  });
});
