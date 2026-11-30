import type { Milliunits, MutationIntent } from '../domain/types.js';

export interface YnabAccount {
  readonly id: string;
  readonly name: string;
  readonly type?: string;
  readonly transferPayeeId?: string;
  readonly closed: boolean;
  readonly deleted: boolean;
  readonly onBudget: boolean;
}

export interface YnabTransaction {
  readonly id: string;
  readonly accountId: string;
  readonly amount: Milliunits;
  readonly date: string;
  readonly importId?: string;
  readonly transferTransactionId?: string;
  readonly matchedTransactionId?: string;
  readonly cleared: 'cleared' | 'uncleared' | 'reconciled';
  readonly approved: boolean;
  readonly deleted: boolean;
  readonly payeeId?: string | null;
  readonly payeeName?: string | null;
  readonly categoryId?: string | null;
  readonly memo?: string | null;
  /** Presence is enough to exclude split parents from historical category learning. */
  readonly subtransactions?: readonly {
    readonly id: string;
    readonly amount: Milliunits;
    readonly deleted: boolean;
    readonly payeeId?: string | null;
    readonly categoryId?: string | null;
  }[];
}

export interface YnabDelta {
  readonly serverKnowledge: number;
  /** The response contains a complete plan snapshot, not only cursor changes. */
  readonly isFullSnapshot?: boolean;
  /** The requested server-knowledge cursor was rejected and a full fetch succeeded. */
  readonly recoveredFromInvalidCursor?: boolean;
  readonly accounts: readonly YnabAccount[];
  readonly transactions: readonly YnabTransaction[];
  readonly payees: readonly {
    id: string;
    name: string;
    deleted: boolean;
    transferAccountId?: string;
  }[];
  readonly categories: readonly { id: string; name: string; deleted: boolean; hidden: boolean }[];
}

export interface CreateResult {
  readonly transactionId: string;
  readonly counterpartId?: string;
  readonly matchedTransactionId?: string;
  readonly adoptedExisting: boolean;
}

export interface YnabPort {
  fetchDelta(lastKnowledgeOfServer?: number): Promise<YnabDelta>;
  create(intent: MutationIntent): Promise<CreateResult>;
  settlePending(input: {
    transactionId: string;
    expectedPendingDate: string;
    postedDate: string;
    replacementProof?: Pick<MutationIntent, 'ynabAccountId' | 'amount' | 'importId'>;
  }): Promise<'updated' | 'already_cleared' | 'preserved_reconciled' | 'deleted'>;
  findByImportId(
    accountId: string,
    importId: string,
    sinceDate?: string,
  ): Promise<YnabTransaction | undefined>;
}

export interface YnabAccountBalance {
  readonly accountId: string;
  readonly balance: Milliunits;
  readonly clearedBalance: Milliunits;
  readonly unclearedBalance: Milliunits;
  readonly currency: string;
  readonly closed: boolean;
  readonly deleted: boolean;
  readonly lastReconciledAt?: string;
}

/** Explicit mutation capability used only by the guarded weekly reconciler. */
export interface YnabReconciliationPort {
  getAccountBalance(accountId: string): Promise<YnabAccountBalance>;
  listAccountTransactions(
    accountId: string,
    sinceDate?: string,
  ): Promise<readonly YnabTransaction[]>;
  reconcileTransactions(transactionIds: readonly string[]): Promise<number>;
}
