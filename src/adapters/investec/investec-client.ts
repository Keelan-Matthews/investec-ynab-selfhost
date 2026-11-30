import { createHash } from 'node:crypto';

import { z } from 'zod';

import { parsePlainDate, Temporal } from '../../domain/date.js';
import { decimalToMilliunits } from '../../domain/money.js';
import type { BankTransaction } from '../../domain/types.js';
import { fetchJson, RemoteHttpError } from '../common/http.js';
import type {
  InvestecAccount,
  InvestecBalance,
  InvestecBalancePort,
  InvestecPort,
} from '../../ports/investec.js';
import type { Sleeper } from '../../ports/runtime.js';
import { SyncError } from '../../ports/runtime.js';

const accountsSchema = z.object({
  data: z.object({
    accounts: z.array(
      z.object({
        accountId: z.string().min(1),
        accountNumber: z.string().optional(),
        // The SA Private Bank account inventory currently omits currency. The
        // transaction feed is still validated independently before eligibility.
        currency: z.string().default('ZAR'),
      }),
    ),
  }),
});
const transactionSchema = z.object({
  // Investec uses both omission and explicit null for unavailable fields,
  // particularly on savings-account and pending rows.
  accountId: z.string().min(1).nullish(),
  // Some savings-account rows use an empty UUID. The mapper omits it and the
  // domain eligibility rules then require a positive posting order.
  uuid: z.string().nullish(),
  postedOrder: z.number().int().nullish(),
  transactionType: z.string().nullish(),
  status: z.string(),
  type: z.enum(['DEBIT', 'CREDIT']),
  amount: z.union([z.string(), z.number()]),
  currency: z.string().default('ZAR'),
  transactionDate: z.string(),
  postingDate: z.string().nullish(),
  valueDate: z.string().nullish(),
  actionDate: z.string().nullish(),
  description: z.string().nullish(),
  reference: z.string().nullish(),
});
const transactionsSchema = z.object({
  data: z.object({ transactions: z.array(transactionSchema) }),
  meta: z.object({ totalPages: z.number().int().optional() }).optional(),
});
const tokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive().optional(),
});
const balanceSchema = z.object({
  data: z.object({
    accountId: z.string().min(1),
    currentBalance: z.union([z.string(), z.number()]),
    availableBalance: z.union([z.string(), z.number()]),
    currency: z.string().length(3),
  }),
});

export class InvestecClient implements InvestecPort, InvestecBalancePort {
  private static accessTokens = new Map<string, { value: string; expiresAt: number }>();

  constructor(
    private readonly input: {
      baseUrl: string;
      clientId: string;
      clientSecret: string;
      apiKey: string;
    },
    private readonly sleeper: Sleeper,
  ) {}

  async listAccounts(): Promise<readonly InvestecAccount[]> {
    const response = await this.request<unknown>('/za/pb/v1/accounts');
    return parseProvider('investec.listAccounts', () =>
      accountsSchema.parse(response).data.accounts.map((account) => ({
        id: account.accountId,
        currency: account.currency,
        ...(account.accountNumber ? { accountNumberHint: account.accountNumber.slice(-4) } : {}),
      })),
    );
  }

  async listTransactions(input: {
    accountId: string;
    from: Temporal.PlainDate;
    to?: Temporal.PlainDate;
    includePending: boolean;
  }): Promise<readonly BankTransaction[]> {
    const to = input.to ?? Temporal.Now.plainDateISO('Africa/Johannesburg');
    return this.fetchTransactionRange({ ...input, to });
  }

  async getBalance(accountId: string): Promise<InvestecBalance> {
    const response = await this.request<unknown>(
      `/za/pb/v1/accounts/${encodeURIComponent(accountId)}/balance`,
    );
    const balance = parseProvider('investec.getBalance', () => {
      const parsed = balanceSchema.parse(response).data;
      if (parsed.accountId !== accountId) {
        throw new Error('Investec balance belongs to a different requested account');
      }
      return parsed;
    });
    return {
      accountId: balance.accountId,
      currentBalance: decimalToMilliunits(String(balance.currentBalance)),
      availableBalance: decimalToMilliunits(String(balance.availableBalance)),
      currency: balance.currency,
    };
  }

  private async fetchTransactionRange(input: {
    accountId: string;
    from: Temporal.PlainDate;
    to: Temporal.PlainDate;
    includePending: boolean;
  }): Promise<readonly BankTransaction[]> {
    const query = new URLSearchParams({
      fromDate: input.from.toString(),
      toDate: input.to.toString(),
      includePending: String(input.includePending),
    });
    const response = await this.request<unknown>(
      `/za/pb/v1/accounts/${encodeURIComponent(input.accountId)}/transactions?${query.toString()}`,
    );
    const envelope = parseProvider('investec.listTransactions', () =>
      transactionsSchema.parse(response),
    );
    if ((envelope.meta?.totalPages ?? 1) > 1) {
      const days = input.from.until(input.to, { largestUnit: 'day' }).days;
      if (days < 1) {
        throw new SyncError(
          'SCHEMA_DRIFT',
          false,
          'Investec returned an unsplittable paginated transaction day',
          'investec.listTransactions',
        );
      }
      const middle = input.from.add({ days: Math.floor(days / 2) });
      const ranges = await Promise.all([
        this.fetchTransactionRange({ ...input, to: middle }),
        this.fetchTransactionRange({ ...input, from: middle.add({ days: 1 }) }),
      ]);
      const unique = new Map<string, BankTransaction>();
      for (const transaction of ranges.flat()) {
        unique.set(
          `${transaction.accountId}\0${transaction.uuid ?? transaction.rawFingerprint}`,
          transaction,
        );
      }
      return [...unique.values()];
    }
    const parsed = envelope.data.transactions;
    const now = Temporal.Now.instant();
    return parseProvider('investec.listTransactions', () =>
      parsed.map((transaction) => {
        if (transaction.accountId && transaction.accountId !== input.accountId) {
          throw new Error('Investec transaction belongs to a different requested account');
        }
        return {
          accountId: input.accountId,
          ...(transaction.uuid ? { uuid: transaction.uuid } : {}),
          ...(transaction.postedOrder != null ? { postedOrder: transaction.postedOrder } : {}),
          ...(transaction.transactionType ? { transactionType: transaction.transactionType } : {}),
          status: transaction.status,
          direction: transaction.type,
          amount: decimalToMilliunits(String(transaction.amount)),
          currency: transaction.currency,
          transactionDate: parsePlainDate(transaction.transactionDate),
          ...(transaction.postingDate
            ? { postingDate: parsePlainDate(transaction.postingDate) }
            : {}),
          ...(transaction.valueDate ? { valueDate: parsePlainDate(transaction.valueDate) } : {}),
          ...(transaction.actionDate ? { actionDate: parsePlainDate(transaction.actionDate) } : {}),
          ...(transaction.description ? { description: transaction.description } : {}),
          ...(transaction.reference ? { reference: transaction.reference } : {}),
          observedAt: now,
          rawFingerprint: createHash('sha256')
            .update(JSON.stringify(transaction))
            .digest('base64url'),
        };
      }),
    );
  }

  private async request<T>(path: string, refreshed = false): Promise<T> {
    try {
      return await fetchJson<T>(
        `${this.input.baseUrl}${path}`,
        {
          headers: {
            authorization: `Bearer ${await this.token()}`,
            'x-api-key': this.input.apiKey,
          },
        },
        this.sleeper,
      );
    } catch (error) {
      if (error instanceof SyncError && error.code === 'AUTHENTICATION') {
        InvestecClient.accessTokens.delete(this.input.clientId);
        if (!refreshed) return this.request<T>(path, true);
        // Investec's OAuth endpoint has returned short-lived 401s while the
        // same client credentials remain valid. A single failed refresh must
        // not silence every later poll. The two in-process attempts above are
        // still required; after both fail, let SQS retry rather than pausing
        // the integration. A genuinely revoked credential remains visible via
        // the worker-error/DLQ alarms and needs operator action.
        throw new SyncError(
          'REMOTE_TRANSIENT',
          true,
          'Investec OAuth token refresh was rejected twice; retry later',
          'investec.token',
          error,
        );
      }
      // Investec has intermittently returned 404 from valid read endpoints
      // during provider incidents. A failed read must retry through SQS rather
      // than pause every account. Invalid account mappings are still caught by
      // the successful account inventory and domain configuration checks.
      if (error instanceof RemoteHttpError && error.statusCode === 404) {
        throw new SyncError(
          'REMOTE_TRANSIENT',
          true,
          'Investec returned 404 for a read endpoint',
          'investec.request',
          error,
        );
      }
      throw error;
    }
  }

  private async token(): Promise<string> {
    const cached = InvestecClient.accessTokens.get(this.input.clientId);
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;
    const basic = Buffer.from(`${this.input.clientId}:${this.input.clientSecret}`).toString(
      'base64',
    );
    const response = await fetchJson<unknown>(
      `${this.input.baseUrl}/identity/v2/oauth2/token`,
      {
        method: 'POST',
        headers: {
          authorization: `Basic ${basic}`,
          'x-api-key': this.input.apiKey,
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'grant_type=client_credentials',
      },
      this.sleeper,
    );
    const result = parseProvider('investec.token', () => tokenSchema.parse(response));
    InvestecClient.accessTokens.set(this.input.clientId, {
      value: result.access_token,
      expiresAt: Date.now() + Math.max(60, result.expires_in ?? 1800) * 1000,
    });
    return result.access_token;
  }
}

function parseProvider<T>(operation: string, parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new SyncError('SCHEMA_DRIFT', false, 'Investec response schema changed', operation);
  }
}
