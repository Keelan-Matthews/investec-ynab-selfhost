import { normalizeDescription } from '../domain/merchant.js';
import type { HistoricalCategoryEvidence } from '../ports/ledger.js';
import type { YnabDelta, YnabTransaction } from '../ports/ynab.js';

export const HISTORICAL_CATEGORY_LEARNING_VERSION = 'payee-category-v1';

export interface HistoricalYnabEntities {
  readonly payees: ReadonlyMap<
    string,
    { readonly name: string; readonly deleted: boolean; readonly transferAccountId?: string }
  >;
  readonly categories: ReadonlyMap<string, { readonly deleted: boolean; readonly hidden: boolean }>;
}

/**
 * Converts one approved ordinary YNAB row into a category vote. Historical
 * manual rows are valid evidence because Investec is the sole importer, but
 * balance adjustments, transfers, and split parents fail closed.
 */
export function historicalCategoryEvidence(
  transaction: YnabTransaction,
  entities: HistoricalYnabEntities,
): HistoricalCategoryEvidence | undefined {
  if (
    transaction.deleted ||
    !transaction.approved ||
    transaction.amount === 0n ||
    transaction.transferTransactionId ||
    (transaction.subtransactions?.length ?? 0) > 0 ||
    typeof transaction.payeeId !== 'string'
  ) {
    return undefined;
  }
  const payee = entities.payees.get(transaction.payeeId);
  if (!payee || payee.deleted || payee.transferAccountId) return undefined;
  if (isBalanceAdjustment(transaction.payeeName ?? payee.name, transaction.memo ?? undefined)) {
    return undefined;
  }

  const categoryId =
    typeof transaction.categoryId === 'string' ? transaction.categoryId : undefined;
  if (categoryId) {
    const category = entities.categories.get(categoryId);
    if (!category || category.deleted || category.hidden) return undefined;
  }
  return {
    evidenceId: transaction.id,
    accountId: transaction.accountId,
    payeeId: transaction.payeeId,
    ...(categoryId ? { categoryId } : {}),
    direction: transaction.amount < 0n ? 'DEBIT' : 'CREDIT',
  };
}

export function historicalCategoryEvidenceFromDelta(
  delta: YnabDelta,
): readonly HistoricalCategoryEvidence[] {
  if (!delta.isFullSnapshot) return [];
  const entities: HistoricalYnabEntities = {
    payees: new Map(delta.payees.map((payee) => [payee.id, payee])),
    categories: new Map(delta.categories.map((category) => [category.id, category])),
  };
  return delta.transactions.flatMap((transaction) => {
    const evidence = historicalCategoryEvidence(transaction, entities);
    return evidence ? [evidence] : [];
  });
}

function isBalanceAdjustment(payeeName: string | undefined, memo: string | undefined): boolean {
  const values = [payeeName, memo].map((value) => normalizeDescription(value ?? ''));
  return values.some(
    (value) =>
      value === 'STARTING BALANCE' ||
      value === 'BALANCE ADJUSTMENT' ||
      value === 'MANUAL BALANCE ADJUSTMENT' ||
      value === 'RECONCILIATION BALANCE ADJUSTMENT' ||
      value.includes('ENTERED AUTOMATICALLY BY YNAB FOR RECONCILIATION'),
  );
}
