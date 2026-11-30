import type { Temporal } from '@js-temporal/polyfill';

import type { BankTransaction } from '../domain/types.js';
import type { Milliunits } from '../domain/types.js';

export interface InvestecAccount {
  readonly id: string;
  readonly currency: string;
  readonly accountNumberHint?: string;
}

export interface InvestecPort {
  listAccounts(): Promise<readonly InvestecAccount[]>;
  listTransactions(input: {
    accountId: string;
    from: Temporal.PlainDate;
    to?: Temporal.PlainDate;
    includePending: boolean;
  }): Promise<readonly BankTransaction[]>;
}

export interface InvestecBalance {
  readonly accountId: string;
  readonly currentBalance: Milliunits;
  readonly availableBalance: Milliunits;
  readonly currency: string;
}

/** Kept separate from ingestion so balance-based mutations require an explicit capability. */
export interface InvestecBalancePort {
  getBalance(accountId: string): Promise<InvestecBalance>;
}
