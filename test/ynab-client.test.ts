import { afterEach, describe, expect, it, vi } from 'vitest';

import { YnabClient } from '../src/adapters/ynab/ynab-client.js';
import { Temporal } from '../src/domain/date.js';
import type { MutationIntent } from '../src/domain/types.js';

const baseIntent: MutationIntent = {
  kind: 'transaction',
  importId: 'INV1:1234567890123456789012345678901',
  payloadHash: 'hash',
  ynabAccountId: 'account',
  amount: -1_000n,
  date: Temporal.PlainDate.from('2026-07-27'),
};

const transaction = (extra: Record<string, unknown> = {}) => ({
  id: 'transaction',
  account_id: 'account',
  amount: -1000,
  date: '2026-07-27',
  import_id: baseIntent.importId,
  cleared: 'cleared',
  approved: true,
  deleted: false,
  ...extra,
});

const client = () =>
  new YnabClient(
    { baseUrl: 'https://ynab.test', planId: 'plan', token: 'token', currency: 'ZAR' },
    { sleep: async () => undefined },
  );

afterEach(() => vi.unstubAllGlobals());

describe('YNAB idempotent creation', () => {
  it('creates pending transactions explicitly uncleared', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { transaction: transaction({ cleared: 'uncleared' }) },
        }),
        { status: 201 },
      ),
    );
    vi.stubGlobal('fetch', fetchMock);

    await client().create({ ...baseIntent, cleared: 'uncleared' });

    const request = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(request?.body))).toMatchObject({
      transaction: { cleared: 'uncleared', approved: false, memo: null },
    });
  });

  it('explicitly clears the YNAB-generated receiving leg of a settled transfer', async () => {
    const intent: MutationIntent = {
      ...baseIntent,
      kind: 'transfer',
      transferPayeeId: 'destination-transfer-payee',
      cleared: 'cleared',
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                payee_id: intent.transferPayeeId,
                transfer_transaction_id: 'counterpart',
              }),
            },
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                id: 'counterpart',
                account_id: 'destination-account',
                amount: 1000,
                import_id: null,
                transfer_transaction_id: 'transaction',
                cleared: 'uncleared',
              }),
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await client().create(intent);

    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/transactions/counterpart');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      transaction: { cleared: 'cleared' },
    });
  });

  it('classifies a transfer response without a counterpart as a transaction-local conflict', async () => {
    const intent: MutationIntent = {
      ...baseIntent,
      kind: 'transfer',
      transferPayeeId: 'destination-transfer-payee',
      cleared: 'cleared',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                payee_id: intent.transferPayeeId,
                matched_transaction_id: 'manual-row',
                transfer_transaction_id: null,
              }),
            },
          }),
          { status: 201 },
        ),
      ),
    );

    await expect(client().create(intent)).rejects.toMatchObject({
      code: 'CONFLICT',
      retryable: false,
      operation: 'ynab.ensureTransferCounterpart',
    });
  });

  it('categorizes the generated budget counterpart for a tracking-to-budget transfer', async () => {
    const intent: MutationIntent = {
      ...baseIntent,
      kind: 'transfer',
      transferPayeeId: 'budget-transfer-payee',
      counterpartCategoryId: 'emergency-fund-category',
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                payee_id: intent.transferPayeeId,
                transfer_transaction_id: 'counterpart',
              }),
            },
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                id: 'counterpart',
                account_id: 'budget-account',
                amount: 1000,
                import_id: null,
                transfer_transaction_id: 'transaction',
                category_id: null,
              }),
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().create(intent)).resolves.toMatchObject({
      transactionId: 'transaction',
      counterpartId: 'counterpart',
    });
    const createBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as {
      transaction: Record<string, unknown>;
    };
    expect(createBody.transaction).not.toHaveProperty('category_id');
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain('/transactions/counterpart');
    expect(fetchMock.mock.calls[2]?.[1]?.method).toBe('PUT');
    expect(JSON.parse(String(fetchMock.mock.calls[2]?.[1]?.body))).toEqual({
      transaction: { category_id: 'emergency-fund-category' },
    });
  });

  it('replays a destination category idempotently after a lost transfer response', async () => {
    const intent: MutationIntent = {
      ...baseIntent,
      kind: 'transfer',
      transferPayeeId: 'budget-transfer-payee',
      counterpartCategoryId: 'emergency-fund-category',
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { duplicate_import_ids: [intent.importId] } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transactions: [
                transaction({
                  payee_id: intent.transferPayeeId,
                  transfer_transaction_id: 'counterpart',
                }),
              ],
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transaction: transaction({
                id: 'counterpart',
                account_id: 'budget-account',
                amount: 1000,
                import_id: null,
                transfer_transaction_id: 'transaction',
                category_id: intent.counterpartCategoryId,
              }),
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().create(intent)).resolves.toMatchObject({
      transactionId: 'transaction',
      counterpartId: 'counterpart',
      adoptedExisting: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('finds only a unique active import and ignores the superseded tombstone', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const response = (rows: ReturnType<typeof transaction>[]) =>
      new Response(JSON.stringify({ data: { transactions: rows } }));
    fetchMock.mockResolvedValueOnce(
      response([transaction({ deleted: true }), transaction({ id: 'survivor' })]),
    );
    await expect(client().findByImportId('account', baseIntent.importId)).resolves.toMatchObject({
      id: 'survivor',
    });
    fetchMock.mockResolvedValueOnce(response([transaction({ id: 'second' }), transaction()]));
    await expect(client().findByImportId('account', baseIntent.importId)).rejects.toThrow(
      /Multiple active/,
    );
  });

  it('validates ownership again before clearing a replacement and preserves its scheduled date', async () => {
    const input = {
      transactionId: 'transaction',
      expectedPendingDate: '2026-07-27',
      postedDate: '2026-07-28',
      replacementProof: baseIntent,
    };
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
    const get = (overrides: Record<string, unknown>) =>
      new Response(
        JSON.stringify({
          data: { transaction: transaction({ cleared: 'uncleared', ...overrides }) },
        }),
      );
    for (const drift of [
      { amount: -999 },
      { import_id: 'other' },
      { account_id: 'elsewhere' },
      { id: 'wrong' },
      { transfer_transaction_id: 'pair' },
    ]) {
      fetchMock.mockResolvedValueOnce(get(drift));
      await expect(client().settlePending(input)).rejects.toThrow(/no longer matches/);
    }
    fetchMock.mockResolvedValueOnce(get({})).mockResolvedValueOnce(new Response('{}'));
    await expect(client().settlePending(input)).resolves.toBe('updated');
    expect(
      fetchMock.mock.calls
        .filter(([, init]) => init?.method === 'PATCH')
        .map(([, init]) => JSON.parse(String(init?.body)) as unknown),
    ).toEqual([{ transaction: { cleared: 'cleared' } }]);
  });

  it('settles pending and moves only an unchanged pending date', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { transaction: transaction({ date: '2026-07-25', cleared: 'uncleared' }) },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client().settlePending({
        transactionId: 'transaction',
        expectedPendingDate: '2026-07-25',
        postedDate: '2026-07-27',
      }),
    ).resolves.toBe('updated');
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      transaction: { cleared: 'cleared', date: '2026-07-27' },
    });
  });

  it('treats a missing pending row as user-deleted', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(JSON.stringify({ error: { name: 'not_found' } }), { status: 404 }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client().settlePending({
        transactionId: 'missing-transaction',
        expectedPendingDate: '2026-07-25',
        postedDate: '2026-07-27',
      }),
    ).resolves.toBe('deleted');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('preserves reconciled rows and user-edited dates', async () => {
    const reconciledFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ data: { transaction: transaction({ cleared: 'reconciled' }) } }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', reconciledFetch);
    await expect(
      client().settlePending({
        transactionId: 'transaction',
        expectedPendingDate: '2026-07-25',
        postedDate: '2026-07-27',
      }),
    ).resolves.toBe('preserved_reconciled');
    expect(reconciledFetch).toHaveBeenCalledTimes(1);

    const editedFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { transaction: transaction({ date: '2026-07-26', cleared: 'uncleared' }) },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: {} }), { status: 200 }));
    vi.stubGlobal('fetch', editedFetch);
    await client().settlePending({
      transactionId: 'transaction',
      expectedPendingDate: '2026-07-25',
      postedDate: '2026-07-27',
    });
    expect(JSON.parse(String(editedFetch.mock.calls[1]?.[1]?.body))).toEqual({
      transaction: { cleared: 'cleared' },
    });
  });

  it('parses the current plan envelope and retains mirror linkage fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: {
              server_knowledge: 42,
              plan: {
                accounts: [
                  {
                    id: 'account',
                    name: 'Cheque',
                    type: 'checking',
                    transfer_payee_id: 'transfer-payee',
                    closed: false,
                    deleted: false,
                    on_budget: true,
                  },
                ],
                transactions: [
                  transaction({
                    transfer_transaction_id: 'counterpart',
                    matched_transaction_id: 'matched',
                    payee_id: 'payee',
                    payee_name: 'Merchant',
                    category_id: 'category',
                    memo: 'User memo',
                    subtransactions: [
                      {
                        id: 'split',
                        amount: -1000,
                        deleted: false,
                        payee_id: 'payee',
                        category_id: 'category',
                      },
                    ],
                  }),
                ],
                payees: [
                  {
                    id: 'payee',
                    name: 'Merchant',
                    deleted: false,
                    transfer_account_id: null,
                  },
                ],
                categories: [{ id: 'category', name: 'Groceries', deleted: false, hidden: false }],
              },
            },
          }),
          { status: 200 },
        ),
      ),
    );

    await expect(client().fetchDelta()).resolves.toMatchObject({
      serverKnowledge: 42,
      accounts: [
        {
          id: 'account',
          transferPayeeId: 'transfer-payee',
          onBudget: true,
        },
      ],
      transactions: [
        {
          id: 'transaction',
          transferTransactionId: 'counterpart',
          matchedTransactionId: 'matched',
          payeeId: 'payee',
          payeeName: 'Merchant',
          categoryId: 'category',
          memo: 'User memo',
          subtransactions: [
            {
              id: 'split',
              amount: -1000n,
              deleted: false,
              payeeId: 'payee',
              categoryId: 'category',
            },
          ],
        },
      ],
      payees: [{ id: 'payee', name: 'Merchant' }],
      categories: [{ id: 'category', name: 'Groceries' }],
    });
  });

  it('recovers an invalid delta cursor with one non-destructive full snapshot request', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { id: '400', name: 'bad_request' } }), {
          status: 400,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              server_knowledge: 77,
              plan: { accounts: [], transactions: [], payees: [], categories: [] },
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().fetchDelta(12)).resolves.toMatchObject({
      serverKnowledge: 77,
      isFullSnapshot: true,
      recoveredFromInvalidCursor: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('last_knowledge_of_server=12');
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://ynab.test/v1/plans/plan');
  });

  it('does not hide a permanent failure from the cursor recovery full fetch', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 400 }))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().fetchDelta(12)).rejects.toMatchObject({
      code: 'REMOTE_PERMANENT',
      statusCode: 403,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports YNAB manual-import matching as adoption', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: { transaction: transaction({ matched_transaction_id: 'manual-row' }) },
          }),
          { status: 201 },
        ),
      ),
    );
    await expect(client().create(baseIntent)).resolves.toMatchObject({
      transactionId: 'transaction',
      matchedTransactionId: 'manual-row',
      adoptedExisting: true,
    });
  });

  it('adopts a verified ordinary import-id conflict', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 409 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { transactions: [transaction()] } }), {
          status: 200,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    await expect(client().create(baseIntent)).resolves.toMatchObject({
      transactionId: 'transaction',
      adoptedExisting: true,
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://ynab.test/v1/plans/plan/accounts/account/transactions?since_date=2026-07-17',
    );
  });

  it('adopts a verified duplicate_import_id from a successful 201 response', async () => {
    const oldIntent = {
      ...baseIntent,
      date: Temporal.PlainDate.from('2024-07-27'),
    };
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { duplicate_import_ids: [oldIntent.importId] } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: { transactions: [transaction({ date: '2024-07-27' })] },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().create(oldIntent)).resolves.toMatchObject({
      transactionId: 'transaction',
      adoptedExisting: true,
    });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
      'https://ynab.test/v1/plans/plan/accounts/account/transactions?since_date=2024-07-17',
    );
  });

  it('rejects a successful duplicate response whose existing transfer targets another account', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { duplicate_import_ids: [baseIntent.importId] } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transactions: [
                transaction({
                  transfer_transaction_id: 'counterpart',
                  payee_id: 'wrong-transfer-payee',
                }),
              ],
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      client().create({
        ...baseIntent,
        kind: 'transfer',
        transferPayeeId: 'expected-transfer-payee',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
  });

  it('rejects a conflict whose transfer linkage differs from the intent', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response('{}', { status: 409 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ data: { transactions: [transaction()] } }), {
            status: 200,
          }),
        ),
    );
    await expect(
      client().create({ ...baseIntent, kind: 'transfer', transferPayeeId: 'transfer-payee' }),
    ).rejects.toMatchObject({ code: 'CONFLICT', retryable: false });
  });

  it('classifies malformed provider data as permanent schema drift', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ data: { surprise: true } }), { status: 200 }),
        ),
    );
    await expect(client().fetchDelta()).rejects.toMatchObject({
      code: 'SCHEMA_DRIFT',
      retryable: false,
      operation: 'ynab.fetchDelta',
    });
  });
});

describe('YNAB reconciliation', () => {
  it('reads authoritative account balances and marks only explicit IDs reconciled', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              account: {
                id: 'account',
                name: 'Private Bank',
                type: 'checking',
                on_budget: true,
                closed: false,
                deleted: false,
                balance: 12_340,
                cleared_balance: 10_000,
                uncleared_balance: 2_340,
                transfer_payee_id: null,
                last_reconciled_at: '2026-07-27T10:00:00Z',
              },
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { transaction_ids: ['one', 'two'] } }), {
          status: 209,
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(client().getAccountBalance('account')).resolves.toMatchObject({
      accountId: 'account',
      balance: 12_340n,
      clearedBalance: 10_000n,
      unclearedBalance: 2_340n,
      currency: 'ZAR',
    });
    await expect(client().reconcileTransactions(['one', 'two'])).resolves.toBe(2);
    expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
      transactions: [
        { id: 'one', cleared: 'reconciled' },
        { id: 'two', cleared: 'reconciled' },
      ],
    });
  });

  it('accepts YNAB-confirmed transfer counterpart IDs without inflating the requested count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            data: { transaction_ids: ['source', 'ynab-generated-transfer-counterpart'] },
          }),
          { status: 209 },
        ),
      ),
    );

    await expect(client().reconcileTransactions(['source'])).resolves.toBe(1);
  });

  it('rejects a reconciliation response that omits a requested transaction', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(JSON.stringify({ data: { transaction_ids: ['one'] } }), { status: 209 }),
        ),
    );

    await expect(client().reconcileTransactions(['one', 'two'])).rejects.toMatchObject({
      code: 'CONFLICT',
      retryable: false,
      operation: 'ynab.reconcileTransactions',
    });
  });
});
