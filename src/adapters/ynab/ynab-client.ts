import { z } from 'zod';

import type { MutationIntent } from '../../domain/types.js';
import { fetchJson, RemoteHttpError } from '../common/http.js';
import { SyncError } from '../../ports/runtime.js';
import type {
  CreateResult,
  YnabAccountBalance,
  YnabDelta,
  YnabPort,
  YnabReconciliationPort,
  YnabTransaction,
} from '../../ports/ynab.js';
import type { Sleeper } from '../../ports/runtime.js';

const transactionSchema = z.object({
  id: z.string(),
  account_id: z.string(),
  amount: z.number().int(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  import_id: z.string().nullable().optional(),
  transfer_transaction_id: z.string().nullable().optional(),
  matched_transaction_id: z.string().nullable().optional(),
  cleared: z.enum(['cleared', 'uncleared', 'reconciled']),
  approved: z.boolean(),
  deleted: z.boolean().default(false),
  payee_id: z.string().nullable().optional(),
  payee_name: z.string().nullable().optional(),
  category_id: z.string().nullable().optional(),
  memo: z.string().nullable().optional(),
  subtransactions: z
    .array(
      z.object({
        id: z.string(),
        amount: z.number().int(),
        deleted: z.boolean().default(false),
        payee_id: z.string().nullable().optional(),
        category_id: z.string().nullable().optional(),
      }),
    )
    .optional(),
});
const accountSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().optional(),
  transfer_payee_id: z.string().nullable().optional(),
  closed: z.boolean(),
  deleted: z.boolean().default(false),
  on_budget: z.boolean(),
});
const accountBalanceSchema = accountSchema.extend({
  balance: z.number().int(),
  cleared_balance: z.number().int(),
  uncleared_balance: z.number().int(),
  last_reconciled_at: z.string().nullable().optional(),
});
const payeeSchema = z.object({
  id: z.string(),
  name: z.string(),
  deleted: z.boolean().default(false),
  transfer_account_id: z.string().nullable().optional(),
});
const categorySchema = z.object({
  id: z.string(),
  name: z.string(),
  deleted: z.boolean().default(false),
  hidden: z.boolean().default(false),
});
const planDeltaSchema = z.object({
  data: z.object({
    server_knowledge: z.number(),
    plan: z.object({
      accounts: z.array(accountSchema),
      transactions: z.array(transactionSchema),
      payees: z.array(payeeSchema),
      categories: z.array(categorySchema),
    }),
  }),
});
const createResponseSchema = z.object({
  data: z.object({
    // YNAB omits the transaction when it accepts the request but declines an
    // import ID it has already seen. Some provider versions have returned null.
    transaction: transactionSchema.nullish(),
    duplicate_import_ids: z.array(z.string()).optional().default([]),
  }),
});

export class YnabClient implements YnabPort, YnabReconciliationPort {
  private static requestTimes: number[] = [];
  constructor(
    private readonly input: { baseUrl: string; planId: string; token: string; currency: string },
    private readonly sleeper: Sleeper,
  ) {}

  async fetchDelta(lastKnowledgeOfServer?: number): Promise<YnabDelta> {
    const query =
      lastKnowledgeOfServer === undefined
        ? ''
        : `?last_knowledge_of_server=${lastKnowledgeOfServer}`;
    let recoveredFromInvalidCursor = false;
    let response: unknown;
    try {
      response = await this.request<unknown>(`/v1/plans/${this.input.planId}${query}`);
    } catch (error) {
      if (
        lastKnowledgeOfServer === undefined ||
        !(error instanceof RemoteHttpError) ||
        error.statusCode !== 400
      ) {
        throw error;
      }
      // An old server-knowledge cursor can become invalid. Fetch a complete
      // snapshot once and let the ledger upsert it before advancing its cursor;
      // never delete the existing mirror as a recovery shortcut.
      response = await this.request<unknown>(`/v1/plans/${this.input.planId}`);
      recoveredFromInvalidCursor = true;
    }
    const data = parseProvider('ynab.fetchDelta', () => planDeltaSchema.parse(response).data);
    const plan = data.plan;
    return {
      serverKnowledge: data.server_knowledge,
      isFullSnapshot: lastKnowledgeOfServer === undefined || recoveredFromInvalidCursor,
      ...(recoveredFromInvalidCursor ? { recoveredFromInvalidCursor: true } : {}),
      accounts: plan.accounts.map((account) => ({
        id: account.id,
        name: account.name,
        ...(account.type ? { type: account.type } : {}),
        ...(account.transfer_payee_id ? { transferPayeeId: account.transfer_payee_id } : {}),
        closed: account.closed,
        deleted: account.deleted,
        onBudget: account.on_budget,
      })),
      transactions: plan.transactions.map(toTransaction),
      payees: plan.payees.map((payee) => ({
        id: payee.id,
        name: payee.name,
        deleted: payee.deleted,
        ...(payee.transfer_account_id ? { transferAccountId: payee.transfer_account_id } : {}),
      })),
      categories: plan.categories.map((category) => ({
        id: category.id,
        name: category.name,
        deleted: category.deleted,
        hidden: category.hidden,
      })),
    };
  }

  async create(intent: MutationIntent): Promise<CreateResult> {
    const body = {
      transaction: {
        account_id: intent.ynabAccountId,
        date: intent.date.toString(),
        amount: Number(intent.amount),
        import_id: intent.importId,
        cleared: intent.cleared ?? 'cleared',
        approved: false,
        memo: null,
        ...(intent.transferPayeeId ? { payee_id: intent.transferPayeeId } : {}),
        ...(intent.payeeId ? { payee_id: intent.payeeId } : {}),
        ...(intent.payeeName ? { payee_name: intent.payeeName } : {}),
        ...(intent.categoryId !== undefined ? { category_id: intent.categoryId } : {}),
      },
    };
    let created: CreateResult;
    try {
      const result = await this.request<unknown>(
        '/v1/plans/' + this.input.planId + '/transactions',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      );
      const data = parseProvider('ynab.create', () => createResponseSchema.parse(result).data);
      if (data.duplicate_import_ids.includes(intent.importId)) {
        created = await this.resolveExistingIntent(intent);
      } else {
        const transaction = data.transaction;
        if (!transaction) {
          throw new SyncError(
            'SCHEMA_DRIFT',
            false,
            'YNAB create response contained neither the created transaction nor its duplicate import ID',
            'ynab.create',
          );
        }
        created = {
          transactionId: transaction.id,
          ...(transaction.transfer_transaction_id
            ? { counterpartId: transaction.transfer_transaction_id }
            : {}),
          ...(transaction.matched_transaction_id
            ? { matchedTransactionId: transaction.matched_transaction_id }
            : {}),
          adoptedExisting: Boolean(transaction.matched_transaction_id),
        };
      }
    } catch (error) {
      if (!(error instanceof RemoteHttpError) || error.statusCode !== 409) throw error;
      created = await this.resolveExistingIntent(intent, error);
    }
    await this.ensureTransferCounterpart(intent, created);
    return created;
  }

  /**
   * YNAB creates the receiving leg of a transfer itself. Its default cleared
   * state is not guaranteed to inherit the submitted source leg, so a settled
   * bank transfer must explicitly clear the generated counterpart as well.
   */
  private async ensureTransferCounterpart(
    intent: MutationIntent,
    created: CreateResult,
  ): Promise<void> {
    if (intent.kind !== 'transfer') return;
    if (!created.counterpartId) {
      throw new SyncError(
        'CONFLICT',
        false,
        'YNAB did not return a counterpart for a transfer intent',
        'ynab.ensureTransferCounterpart',
      );
    }
    const path = `/v1/plans/${this.input.planId}/transactions/${encodeURIComponent(created.counterpartId)}`;
    const currentResponse = await this.request<unknown>(path);
    const current = parseProvider(
      'ynab.getTransferCounterpart',
      () =>
        z.object({ data: z.object({ transaction: transactionSchema }) }).parse(currentResponse).data
          .transaction,
    );
    if (
      current.deleted ||
      current.id !== created.counterpartId ||
      current.transfer_transaction_id !== created.transactionId
    ) {
      throw new SyncError(
        'CONFLICT',
        false,
        'YNAB transfer counterpart does not link back to the persisted source intent',
        'ynab.ensureTransferCounterpart',
      );
    }
    const desiredCleared = intent.cleared ?? 'cleared';
    const transaction: Record<string, string> = {};
    // Never downgrade a YNAB row. A reconciled destination is user-owned and
    // a newly created pending transfer is already uncleared by construction.
    if (desiredCleared === 'cleared' && current.cleared === 'uncleared') {
      transaction.cleared = 'cleared';
    }
    if (intent.counterpartCategoryId && current.category_id !== intent.counterpartCategoryId) {
      transaction.category_id = intent.counterpartCategoryId;
    }
    if (Object.keys(transaction).length === 0) return;
    await this.request<unknown>(path, {
      method: 'PUT',
      body: JSON.stringify({ transaction }),
    });
  }

  async settlePending(input: {
    transactionId: string;
    expectedPendingDate: string;
    postedDate: string;
    replacementProof?: Pick<MutationIntent, 'ynabAccountId' | 'amount' | 'importId'>;
  }): Promise<'updated' | 'already_cleared' | 'preserved_reconciled' | 'deleted'> {
    const path = `/v1/plans/${this.input.planId}/transactions/${encodeURIComponent(input.transactionId)}`;
    let currentResponse: unknown;
    try {
      currentResponse = await this.request<unknown>(path);
    } catch (error) {
      // A user can delete a pending YNAB row before Investec later publishes
      // its posted revision. That is a transaction-local ownership decision,
      // not a reason to pause every account's sync.
      if (error instanceof RemoteHttpError && error.statusCode === 404) return 'deleted';
      throw error;
    }
    const current = parseProvider(
      'ynab.getTransaction',
      () =>
        z.object({ data: z.object({ transaction: transactionSchema }) }).parse(currentResponse).data
          .transaction,
    );
    if (current.deleted) return 'deleted';
    const proof = input.replacementProof;
    if (
      proof &&
      (current.id !== input.transactionId ||
        current.account_id !== proof.ynabAccountId ||
        current.import_id !== proof.importId ||
        BigInt(current.amount) !== proof.amount ||
        current.transfer_transaction_id)
    ) {
      throw new SyncError(
        'CONFLICT',
        false,
        'Replacement no longer matches the pending import',
        'ynab.settlePending',
      );
    }
    if (current.cleared === 'reconciled') return 'preserved_reconciled';
    const mayMoveDate = !proof && current.date === input.expectedPendingDate;
    const needsDateUpdate = mayMoveDate && current.date !== input.postedDate;
    if (current.cleared === 'cleared' && !needsDateUpdate) return 'already_cleared';
    try {
      await this.request<unknown>(path, {
        method: 'PATCH',
        body: JSON.stringify({
          transaction: {
            cleared: 'cleared',
            ...(needsDateUpdate ? { date: input.postedDate } : {}),
          },
        }),
      });
    } catch (error) {
      // Replacement or deletion can race the GET as well as precede it.
      if (error instanceof RemoteHttpError && error.statusCode === 404) return 'deleted';
      throw error;
    }
    return 'updated';
  }

  async findByImportId(
    accountId: string,
    importId: string,
    sinceDate?: string,
  ): Promise<YnabTransaction | undefined> {
    const query = sinceDate ? `?${new URLSearchParams({ since_date: sinceDate }).toString()}` : '';
    const result = await this.request<unknown>(
      `/v1/plans/${this.input.planId}/accounts/${encodeURIComponent(accountId)}/transactions${query}`,
    );
    const transactions = parseProvider(
      'ynab.findByImportId',
      () =>
        z.object({ data: z.object({ transactions: z.array(transactionSchema) }) }).parse(result)
          .data.transactions,
    );
    const matches = transactions.filter(
      (transaction) =>
        !transaction.deleted &&
        transaction.account_id === accountId &&
        transaction.import_id === importId,
    );
    if (matches.length > 1)
      throw new SyncError(
        'CONFLICT',
        false,
        'Multiple active YNAB rows claim the same import ID',
        'ynab.findByImportId',
      );
    const found = matches[0];
    return found ? toTransaction(found) : undefined;
  }

  private async resolveExistingIntent(
    intent: MutationIntent,
    cause?: unknown,
  ): Promise<CreateResult> {
    // YNAB defaults this endpoint to roughly one year. Start at the leading
    // edge of its documented +/-10-day manual-import matching window so a
    // durable intent can still be recovered long after it was first created.
    const sinceDate = intent.date.subtract({ days: 10 }).toString();
    const existing = await this.findByImportId(intent.ynabAccountId, intent.importId, sinceDate);
    const transferIntent = intent.kind === 'transfer';
    const linkageMatches =
      Boolean(existing?.transferTransactionId) === transferIntent &&
      (!transferIntent || existing?.payeeId === intent.transferPayeeId);
    if (
      !existing ||
      existing.deleted ||
      existing.accountId !== intent.ynabAccountId ||
      existing.importId !== intent.importId ||
      existing.amount !== intent.amount ||
      !linkageMatches
    ) {
      throw new SyncError(
        'CONFLICT',
        false,
        'YNAB import conflict did not resolve to the persisted intent',
        'ynab.create',
        cause,
      );
    }
    return {
      transactionId: existing.id,
      ...(existing.transferTransactionId ? { counterpartId: existing.transferTransactionId } : {}),
      ...(existing.matchedTransactionId
        ? { matchedTransactionId: existing.matchedTransactionId }
        : {}),
      adoptedExisting: true,
    };
  }

  async getAccountBalance(accountId: string): Promise<YnabAccountBalance> {
    const result = await this.request<unknown>(
      `/v1/plans/${this.input.planId}/accounts/${encodeURIComponent(accountId)}`,
    );
    const account = parseProvider(
      'ynab.getAccountBalance',
      () =>
        z.object({ data: z.object({ account: accountBalanceSchema }) }).parse(result).data.account,
    );
    return {
      accountId: account.id,
      balance: BigInt(account.balance),
      clearedBalance: BigInt(account.cleared_balance),
      unclearedBalance: BigInt(account.uncleared_balance),
      currency: this.input.currency,
      closed: account.closed,
      deleted: account.deleted,
      ...(account.last_reconciled_at ? { lastReconciledAt: account.last_reconciled_at } : {}),
    };
  }

  async listAccountTransactions(
    accountId: string,
    sinceDate?: string,
  ): Promise<readonly YnabTransaction[]> {
    const query = sinceDate ? `?since_date=${encodeURIComponent(sinceDate)}` : '';
    const result = await this.request<unknown>(
      `/v1/plans/${this.input.planId}/accounts/${encodeURIComponent(accountId)}/transactions${query}`,
    );
    const transactions = parseProvider(
      'ynab.listAccountTransactions',
      () =>
        z.object({ data: z.object({ transactions: z.array(transactionSchema) }) }).parse(result)
          .data.transactions,
    );
    return transactions.map(toTransaction);
  }

  async reconcileTransactions(transactionIds: readonly string[]): Promise<number> {
    let reconciled = 0;
    for (let index = 0; index < transactionIds.length; index += 100) {
      const ids = transactionIds.slice(index, index + 100);
      const result = await this.request<unknown>(`/v1/plans/${this.input.planId}/transactions`, {
        method: 'PATCH',
        body: JSON.stringify({
          transactions: ids.map((id) => ({ id, cleared: 'reconciled' })),
        }),
      });
      const updated = parseProvider(
        'ynab.reconcileTransactions',
        () =>
          z.object({ data: z.object({ transaction_ids: z.array(z.string()) }) }).parse(result).data
            .transaction_ids,
      );
      const confirmed = new Set(updated);
      // YNAB keeps the cleared state of linked transfer legs in sync and may
      // therefore return counterpart IDs in addition to the IDs we submitted.
      // That is a valid superset. The safety invariant is that every requested
      // transaction was confirmed, not that the response contains no linked
      // side effects.
      if (ids.some((id) => !confirmed.has(id))) {
        throw new SyncError(
          'CONFLICT',
          false,
          'YNAB did not confirm the complete reconciliation batch',
          'ynab.reconcileTransactions',
        );
      }
      reconciled += ids.length;
    }
    return reconciled;
  }

  private request<T>(path: string, request: { method?: string; body?: string } = {}): Promise<T> {
    return fetchJson<T>(
      `${this.input.baseUrl}${path}`,
      {
        ...request,
        beforeAttempt: () => YnabClient.reserveRequest(),
        headers: {
          authorization: `Bearer ${this.input.token}`,
          'content-type': 'application/json',
        },
      },
      this.sleeper,
    );
  }

  private static reserveRequest(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    YnabClient.requestTimes = YnabClient.requestTimes.filter((time) => time > cutoff);
    if (YnabClient.requestTimes.length >= 150) {
      throw new SyncError(
        'RATE_LIMITED',
        true,
        'YNAB rolling request safety ceiling reached',
        'ynab.request',
      );
    }
    YnabClient.requestTimes.push(Date.now());
  }
}

function parseProvider<T>(operation: string, parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new SyncError('SCHEMA_DRIFT', false, 'YNAB response schema changed', operation);
  }
}

function toTransaction(input: z.infer<typeof transactionSchema>): YnabTransaction {
  return {
    id: input.id,
    accountId: input.account_id,
    amount: BigInt(input.amount),
    date: input.date,
    ...(input.import_id ? { importId: input.import_id } : {}),
    ...(input.transfer_transaction_id
      ? { transferTransactionId: input.transfer_transaction_id }
      : {}),
    ...(input.matched_transaction_id ? { matchedTransactionId: input.matched_transaction_id } : {}),
    cleared: input.cleared,
    approved: input.approved,
    deleted: input.deleted,
    payeeId: input.payee_id,
    payeeName: input.payee_name,
    categoryId: input.category_id,
    memo: input.memo,
    ...(input.subtransactions
      ? {
          subtransactions: input.subtransactions.map((subtransaction) => ({
            id: subtransaction.id,
            amount: BigInt(subtransaction.amount),
            deleted: subtransaction.deleted,
            payeeId: subtransaction.payee_id,
            categoryId: subtransaction.category_id,
          })),
        }
      : {}),
  };
}
