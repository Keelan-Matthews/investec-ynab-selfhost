import { describe, expect, it } from 'vitest';

import {
  historicalCategoryEvidence,
  historicalCategoryEvidenceFromDelta,
} from './category-learning.js';
import type { YnabTransaction } from '../ports/ynab.js';

const entities = {
  payees: new Map([
    ['merchant', { name: 'Example Bakery', deleted: false }],
    ['transfer', { name: 'Transfer: Savings', deleted: false, transferAccountId: 'savings' }],
    ['deleted-payee', { name: 'Old Merchant', deleted: true }],
    ['adjustment', { name: 'Reconciliation Balance Adjustment', deleted: false }],
  ]),
  categories: new Map([
    ['snacks', { deleted: false, hidden: false }],
    ['hidden', { deleted: false, hidden: true }],
    ['deleted-category', { deleted: true, hidden: false }],
  ]),
};

const transaction = (overrides: Partial<YnabTransaction> = {}): YnabTransaction => ({
  id: 'ynab-transaction',
  accountId: 'ynab-account',
  amount: -40_000n,
  date: '2026-08-10',
  cleared: 'cleared',
  approved: true,
  deleted: false,
  payeeId: 'merchant',
  payeeName: 'Example Bakery',
  categoryId: 'snacks',
  ...overrides,
});

describe('historical YNAB category evidence', () => {
  it('accepts approved ordinary history without requiring an Investec import link', () => {
    expect(historicalCategoryEvidence(transaction({ importId: undefined }), entities)).toEqual({
      evidenceId: 'ynab-transaction',
      accountId: 'ynab-account',
      payeeId: 'merchant',
      categoryId: 'snacks',
      direction: 'DEBIT',
    });
    expect(historicalCategoryEvidence(transaction({ amount: 40_000n }), entities)?.direction).toBe(
      'CREDIT',
    );
  });

  it.each([
    transaction({ deleted: true }),
    transaction({ approved: false }),
    transaction({ amount: 0n }),
    transaction({ transferTransactionId: 'counterpart' }),
    transaction({ payeeId: 'transfer' }),
    transaction({ payeeId: 'deleted-payee' }),
    transaction({ categoryId: 'hidden' }),
    transaction({ categoryId: 'deleted-category' }),
    transaction({ payeeId: 'adjustment', payeeName: 'Reconciliation Balance Adjustment' }),
    transaction({ payeeName: 'Starting Balance' }),
    transaction({ memo: 'Entered automatically by YNAB for reconciliation' }),
    transaction({
      subtransactions: [
        {
          id: 'split-one',
          amount: -40_000n,
          deleted: false,
          payeeId: 'merchant',
          categoryId: 'snacks',
        },
      ],
    }),
  ])('rejects special, invalid, transfer, or split history: %#', (candidate) => {
    expect(historicalCategoryEvidence(candidate, entities)).toBeUndefined();
  });

  it('retains an approved uncategorized ordinary row as conflict evidence', () => {
    expect(historicalCategoryEvidence(transaction({ categoryId: null }), entities)).toEqual({
      evidenceId: 'ynab-transaction',
      accountId: 'ynab-account',
      payeeId: 'merchant',
      direction: 'DEBIT',
    });
  });

  it('seeds only from an explicitly complete snapshot', () => {
    const delta = {
      serverKnowledge: 1,
      accounts: [],
      transactions: [transaction()],
      payees: [...entities.payees].map(([id, payee]) => ({ id, ...payee })),
      categories: [...entities.categories].map(([id, category]) => ({
        id,
        name: id,
        ...category,
      })),
    };
    expect(historicalCategoryEvidenceFromDelta(delta)).toEqual([]);
    expect(historicalCategoryEvidenceFromDelta({ ...delta, isFullSnapshot: true })).toEqual([
      expect.objectContaining({ payeeId: 'merchant', categoryId: 'snacks' }),
    ]);
  });
});
