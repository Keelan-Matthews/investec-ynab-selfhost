import { describe, expect, it, vi } from 'vitest';

import { Temporal } from '../../domain/date.js';
import type { MutationIntent } from '../../domain/types.js';
import type { YnabPort } from '../../ports/ynab.js';
import { writeGuardedReconciliation, writeGuardedYnab } from './write-guard.js';

const intent: MutationIntent = {
  kind: 'transaction',
  importId: 'INV1:1234567890123456789012345678901',
  payloadHash: 'hash',
  ynabAccountId: 'account',
  amount: -1_000n,
  date: Temporal.PlainDate.from('2026-07-27'),
};

const delegate = (): YnabPort => ({
  fetchDelta: vi.fn(async () => ({
    serverKnowledge: 1,
    accounts: [],
    transactions: [],
    payees: [],
    categories: [],
  })),
  findByImportId: vi.fn(async () => undefined),
  create: vi.fn(async () => ({ transactionId: 'created', adoptedExisting: false })),
  settlePending: vi.fn(async () => 'updated' as const),
});

describe('YNAB write guard', () => {
  it.each(['paused', 'shadow'] as const)('makes %s mutation impossible', async (mode) => {
    const inner = delegate();
    await expect(writeGuardedYnab(inner, mode).create(intent)).rejects.toMatchObject({
      code: 'DISABLED',
      retryable: false,
    });
    await expect(
      writeGuardedYnab(inner, mode).settlePending({
        transactionId: 'transaction',
        expectedPendingDate: '2026-07-27',
        postedDate: '2026-07-28',
      }),
    ).rejects.toMatchObject({ code: 'DISABLED', retryable: false });
  });

  it('delegates reads in all modes and writes only in live mode', async () => {
    const findByImportId = vi.fn(async () => undefined);
    const inner = { ...delegate(), findByImportId };
    const guarded = writeGuardedYnab(inner, 'live');
    await expect(guarded.fetchDelta()).resolves.toMatchObject({ serverKnowledge: 1 });
    await expect(
      guarded.findByImportId('account', intent.importId, '2026-07-17'),
    ).resolves.toBeUndefined();
    expect(findByImportId).toHaveBeenCalledWith('account', intent.importId, '2026-07-17');
    await expect(guarded.create(intent)).resolves.toMatchObject({ transactionId: 'created' });
    await expect(
      guarded.settlePending({
        transactionId: 'transaction',
        expectedPendingDate: '2026-07-27',
        postedDate: '2026-07-28',
      }),
    ).resolves.toBe('updated');
  });

  it.each(['paused', 'shadow'] as const)('blocks %s reconciliation writes', async (mode) => {
    const guarded = writeGuardedReconciliation(
      {
        getAccountBalance: vi.fn(),
        listAccountTransactions: vi.fn(),
        reconcileTransactions: vi.fn(async () => 1),
      },
      mode,
    );
    await expect(guarded.reconcileTransactions(['transaction'])).rejects.toMatchObject({
      code: 'DISABLED',
      retryable: false,
    });
  });

  it('preserves the reconciliation history boundary on read calls', async () => {
    const listAccountTransactions = vi.fn(async () => []);
    const guarded = writeGuardedReconciliation(
      {
        getAccountBalance: vi.fn(),
        listAccountTransactions,
        reconcileTransactions: vi.fn(async () => 0),
      },
      'live',
    );

    await guarded.listAccountTransactions('account', '2026-08-01');

    expect(listAccountTransactions).toHaveBeenCalledWith('account', '2026-08-01');
  });
});
