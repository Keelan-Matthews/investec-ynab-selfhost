import type { BankTransaction } from './types.js';
import { withinCalendarDays } from './date.js';

export interface TransferCandidate {
  readonly debit: BankTransaction;
  readonly credit: BankTransaction;
}

export function canPairTransfer(
  debit: BankTransaction,
  credit: BankTransaction,
  maxDays: number,
): boolean {
  return (
    debit.direction === 'DEBIT' &&
    credit.direction === 'CREDIT' &&
    debit.accountId !== credit.accountId &&
    debit.amount === credit.amount &&
    debit.currency === credit.currency &&
    withinCalendarDays(debit.transactionDate, credit.transactionDate, maxDays)
  );
}

export function findUniqueTransferCredit(
  debit: BankTransaction,
  candidates: readonly BankTransaction[],
  maxDays: number,
): BankTransaction | undefined | 'ambiguous' {
  const matches = candidates.filter((candidate) => canPairTransfer(debit, candidate, maxDays));
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : 'ambiguous';
}
