import { createHash } from 'node:crypto';

import type { Temporal } from '@js-temporal/polyfill';

import { signedMilliunits } from '../domain/money.js';
import type {
  AccountMapping,
  BankTransaction,
  MutationIntent,
  SourceIdentity,
} from '../domain/types.js';

export function createTransactionIntent(input: {
  source: BankTransaction;
  identity: SourceIdentity;
  account: AccountMapping;
  date?: Temporal.PlainDate;
  payeeId?: string;
  payeeName?: string;
  categoryId?: string | null;
}): MutationIntent {
  const intent = {
    kind: 'transaction' as const,
    importId: input.identity.importId,
    ynabAccountId: input.account.ynabAccountId,
    amount: signedMilliunits(input.source.direction, input.source.amount),
    date: input.date ?? input.source.transactionDate,
    cleared: input.source.status === 'PENDING' ? ('uncleared' as const) : ('cleared' as const),
    ...(input.payeeId ? { payeeId: input.payeeId } : {}),
    ...(input.payeeName ? { payeeName: input.payeeName } : {}),
    ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
  };
  return { ...intent, payloadHash: hashIntent(intent) };
}

export function createTransferIntent(input: {
  source: BankTransaction;
  identity: SourceIdentity;
  sourceAccount: AccountMapping;
  transferPayeeId: string;
  categoryId?: string;
  counterpartCategoryId?: string;
}): MutationIntent {
  const intent = {
    kind: 'transfer' as const,
    importId: input.identity.importId,
    ynabAccountId: input.sourceAccount.ynabAccountId,
    amount: signedMilliunits('DEBIT', input.source.amount),
    date: input.source.transactionDate,
    cleared: input.source.status === 'PENDING' ? ('uncleared' as const) : ('cleared' as const),
    transferPayeeId: input.transferPayeeId,
    ...(input.categoryId ? { categoryId: input.categoryId } : {}),
    ...(input.counterpartCategoryId ? { counterpartCategoryId: input.counterpartCategoryId } : {}),
  };
  return { ...intent, payloadHash: hashIntent(intent) };
}

function hashIntent(intent: Omit<MutationIntent, 'payloadHash'>): string {
  const canonical = JSON.stringify({
    ...intent,
    amount: intent.amount.toString(),
    date: intent.date.toString(),
  });
  return createHash('sha256').update(canonical).digest('base64url');
}
