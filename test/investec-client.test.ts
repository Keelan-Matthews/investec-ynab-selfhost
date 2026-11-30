import { afterEach, describe, expect, it, vi } from 'vitest';

import { InvestecClient } from '../src/adapters/investec/investec-client.js';
import { parsePlainDate } from '../src/domain/date.js';

afterEach(() => vi.unstubAllGlobals());

describe('Investec balances', () => {
  it('converts current and available balances without floating-point money', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'token', expires_in: 1800 }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              accountId: 'bank',
              currentBalance: '-6246.98',
              availableBalance: '3763.02',
              currency: 'ZAR',
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'balance-test-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );
    await expect(client.getBalance('bank')).resolves.toEqual({
      accountId: 'bank',
      currentBalance: -6_246_980n,
      availableBalance: 3_763_020n,
      currency: 'ZAR',
    });
  });

  it('rejects a balance returned for another requested account', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'balance-mismatch', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              accountId: 'other-bank-account',
              currentBalance: '1.00',
              availableBalance: '1.00',
              currency: 'ZAR',
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'balance-mismatch-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    await expect(client.getBalance('bank')).rejects.toMatchObject({ code: 'SCHEMA_DRIFT' });
  });
});

describe('Investec authentication recovery', () => {
  it('refreshes exactly once when the provider returns an AUTHENTICATION SyncError', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'first-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'refreshed-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              accountId: 'bank',
              currentBalance: '1.00',
              availableBalance: '1.00',
              currency: 'ZAR',
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'authentication-refresh-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    await expect(client.getBalance('bank')).resolves.toMatchObject({ accountId: 'bank' });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(new Headers(fetchMock.mock.calls[1]?.[1]?.headers).get('authorization')).toBe(
      'Bearer first-token',
    );
    expect(new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get('authorization')).toBe(
      'Bearer refreshed-token',
    );
  });
});

describe('Investec provider outage recovery', () => {
  it('treats a 404 from the valid account inventory endpoint as transient', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'inventory-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'inventory-404-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    await expect(client.listAccounts()).rejects.toMatchObject({
      code: 'REMOTE_TRANSIENT',
      retryable: true,
      operation: 'investec.request',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('Investec transactions', () => {
  it('retains provider classification and date evidence without trusting a mismatched account', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'transaction-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transactions: [
                {
                  accountId: 'bank',
                  uuid: 'fee-uuid',
                  postedOrder: 12,
                  transactionType: 'FeesAndInterest',
                  status: 'POSTED',
                  type: 'DEBIT',
                  amount: '125.50',
                  currency: 'ZAR',
                  transactionDate: '2026-08-10',
                  postingDate: '2026-08-11',
                  valueDate: '2026-08-10',
                  actionDate: '2026-08-09',
                  description: 'MONTHLY BANK FEE',
                },
              ],
            },
            meta: { totalPages: 1 },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'transaction-test-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    await expect(
      client.listTransactions({
        accountId: 'bank',
        from: parsePlainDate('2026-08-01'),
        to: parsePlainDate('2026-08-10'),
        includePending: true,
      }),
    ).resolves.toMatchObject([
      {
        accountId: 'bank',
        transactionType: 'FeesAndInterest',
        amount: 125_500n,
        postingDate: parsePlainDate('2026-08-11'),
        valueDate: parsePlainDate('2026-08-10'),
        actionDate: parsePlainDate('2026-08-09'),
      },
    ]);
  });

  it('rejects a transaction returned under the wrong requested account', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'mismatch-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transactions: [
                {
                  accountId: 'other-bank-account',
                  status: 'POSTED',
                  type: 'DEBIT',
                  amount: '1.00',
                  currency: 'ZAR',
                  transactionDate: '2026-08-10',
                },
              ],
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'transaction-mismatch-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    await expect(
      client.listTransactions({
        accountId: 'bank',
        from: parsePlainDate('2026-08-10'),
        to: parsePlainDate('2026-08-10'),
        includePending: true,
      }),
    ).rejects.toMatchObject({ code: 'SCHEMA_DRIFT' });
  });

  it('accepts explicit nulls for unavailable optional transaction fields', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'nullable-token', expires_in: 1800 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            data: {
              transactions: [
                {
                  accountId: 'bank',
                  uuid: '',
                  postedOrder: 1,
                  transactionType: null,
                  status: 'POSTED',
                  type: 'CREDIT',
                  amount: 10,
                  transactionDate: '2026-08-12',
                  postingDate: '2026-08-12',
                  valueDate: null,
                  actionDate: '2026-08-12',
                  description: 'TRANSFER',
                  reference: null,
                },
              ],
            },
          }),
          { status: 200 },
        ),
      );
    vi.stubGlobal('fetch', fetchMock);
    const client = new InvestecClient(
      {
        baseUrl: 'https://investec.test',
        clientId: 'nullable-transaction-client',
        clientSecret: 'secret',
        apiKey: 'key',
      },
      { sleep: async () => undefined },
    );

    const result = await client.listTransactions({
      accountId: 'bank',
      from: parsePlainDate('2026-08-12'),
      to: parsePlainDate('2026-08-12'),
      includePending: true,
    });

    expect(result).toMatchObject([{ accountId: 'bank', postedOrder: 1, currency: 'ZAR' }]);
    expect(result[0]).not.toHaveProperty('uuid');
    expect(result[0]).not.toHaveProperty('valueDate');
  });
});
