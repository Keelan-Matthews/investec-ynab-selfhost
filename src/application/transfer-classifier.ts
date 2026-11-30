import { accountMappingFor } from './config.js';
import type {
  AccountMapping,
  BankTransaction,
  SyncConfig,
  TransferRoute,
} from '../domain/types.js';
import { canPairTransfer } from '../domain/transfer.js';
import type { YnabAccount } from '../ports/ynab.js';

export type TransferClassification =
  | { readonly kind: 'not_transfer' }
  | { readonly kind: 'hold_debit' }
  | { readonly kind: 'hold_credit'; readonly canonicalDebit?: BankTransaction }
  | { readonly kind: 'ambiguous'; readonly reason: string }
  | {
      readonly kind: 'transfer';
      readonly destinationYnabAccountId: string;
      readonly transferPayeeId: string;
      /** The stable credit leg can anchor a known asymmetric Investec transfer. */
      readonly canonicalCredit?: BankTransaction;
      readonly categoryId?: string;
      readonly counterpartCategoryId?: string;
    };

/** A transfer needs both bank legs on an explicit route; description text is only a tie-breaker. */
export function classifyTransfer(input: {
  transaction: BankTransaction;
  allTransactions: readonly BankTransaction[];
  config: SyncConfig;
  ynabAccounts: ReadonlyMap<string, YnabAccount>;
}): TransferClassification {
  const { transaction, config } = input;
  const own = accountMappingFor(config, transaction.accountId);
  if (!own || !config.transferEnabled) return { kind: 'not_transfer' };
  if (transaction.direction === 'CREDIT') {
    const possibleDebits = preferSharedProviderReferences(
      transaction,
      input.allTransactions.filter((candidate) => {
        const route = routeFor(config, candidate.accountId, own.investecAccountId);
        return Boolean(
          route &&
          canPairTransfer(candidate, transaction, route.maximumPostingDays) &&
          routeEvidenceMatches(route, candidate, transaction),
        );
      }),
      (candidate) => candidate,
    );
    if (possibleDebits.length >= 1) {
      const canonicalDebit =
        possibleDebits.length === 1
          ? possibleDebits[0]
          : stableMultiplicityPair(transaction, possibleDebits, input.allTransactions, config);
      if (canonicalDebit) return { kind: 'hold_credit', canonicalDebit };
      return { kind: 'ambiguous', reason: 'Multiple transfer debit candidates for credit' };
    }
    // A credit in the destination account can arrive before the debit-side text
    // which supplies the route evidence. Fail closed and hold it until a matching
    // debit arrives; automatically treating it as income can later duplicate the
    // YNAB-generated transfer counterpart.
    const destinationRoutes = config.transferRoutes.filter(
      (route) =>
        route.destinationInvestecAccountId === own.investecAccountId &&
        route.currency === transaction.currency,
    );
    const hasConfiguredRouteEvidence = destinationRoutes.some((route) =>
      hasRouteEvidence(transaction, route),
    );
    return destinationRoutes.length > 0 &&
      (hasConfiguredRouteEvidence || hasPotentialTransferCreditEvidence(transaction))
      ? { kind: 'hold_credit' }
      : { kind: 'not_transfer' };
  }
  const candidates = preferSharedProviderReferences(
    transaction,
    input.allTransactions.flatMap((candidate) => {
      const route = routeFor(config, own.investecAccountId, candidate.accountId);
      return route &&
        canPairTransfer(transaction, candidate, route.maximumPostingDays) &&
        routeEvidenceMatches(route, transaction, candidate)
        ? [{ credit: candidate, route }]
        : [];
    }),
    (candidate) => candidate.credit,
  );
  let match = candidates[0];
  if (candidates.length > 1) {
    const selected = stableMultiplicityPair(
      transaction,
      candidates.map((candidate) => candidate.credit),
      input.allTransactions,
      config,
    );
    match = selected ? candidates.find((candidate) => candidate.credit === selected) : undefined;
    if (!match) return { kind: 'ambiguous', reason: 'Multiple transfer credit candidates' };
  }
  if (!match) {
    const external = classifyExternalTransfer(transaction, own, config, input.ynabAccounts);
    if (external.kind !== 'not_transfer') return external;
    const hintedInternalRoutes = config.transferRoutes.filter(
      (route) =>
        route.sourceInvestecAccountId === own.investecAccountId &&
        route.currency === transaction.currency &&
        hasRouteEvidence(transaction, route),
    );
    if (hintedInternalRoutes.length > 1) {
      return { kind: 'ambiguous', reason: 'Multiple internal transfer routes match this debit' };
    }
    return hintedInternalRoutes.length === 1 ? { kind: 'hold_debit' } : { kind: 'not_transfer' };
  }
  const destination = accountMappingFor(config, match.credit.accountId);
  if (!destination) return { kind: 'not_transfer' };
  const ynabDestination = input.ynabAccounts.get(destination.ynabAccountId);
  const ynabSource = input.ynabAccounts.get(own.ynabAccountId);
  if (!ynabSource || ynabSource.closed || ynabSource.deleted) {
    return { kind: 'ambiguous', reason: 'Transfer source is closed or unavailable in YNAB' };
  }
  if (!ynabDestination || ynabDestination.closed || ynabDestination.deleted) {
    return { kind: 'ambiguous', reason: 'Transfer destination is closed or unavailable in YNAB' };
  }
  if (!ynabDestination.transferPayeeId) {
    return { kind: 'ambiguous', reason: 'Transfer destination has no current transfer payee' };
  }
  if (own.ynabAccountId === destination.ynabAccountId)
    return { kind: 'ambiguous', reason: 'Self-transfer' };
  if (ynabSource.onBudget !== own.onBudget || ynabDestination.onBudget !== destination.onBudget) {
    return { kind: 'ambiguous', reason: 'Configured on-budget state differs from current YNAB' };
  }
  if (own.onBudget !== destination.onBudget && !match.route.trackingCategoryId) {
    return {
      kind: 'ambiguous',
      reason: 'Budget-to-tracking transfer requires exactly one category policy',
    };
  }
  return {
    kind: 'transfer',
    destinationYnabAccountId: destination.ynabAccountId,
    transferPayeeId: ynabDestination.transferPayeeId,
    canonicalCredit: match.credit,
    ...(own.onBudget && !destination.onBudget && match.route.trackingCategoryId
      ? { categoryId: match.route.trackingCategoryId }
      : {}),
    ...(!own.onBudget && destination.onBudget && match.route.trackingCategoryId
      ? { counterpartCategoryId: match.route.trackingCategoryId }
      : {}),
  };
}

function classifyExternalTransfer(
  transaction: BankTransaction,
  source: AccountMapping,
  config: SyncConfig,
  ynabAccounts: ReadonlyMap<string, YnabAccount>,
): TransferClassification {
  if (transaction.direction !== 'DEBIT') return { kind: 'not_transfer' };
  const matches = (config.externalTransferRoutes ?? []).filter(
    (route) =>
      route.sourceInvestecAccountId === source.investecAccountId &&
      route.currency === transaction.currency &&
      hasRouteEvidence(transaction, route),
  );
  if (matches.length === 0) return { kind: 'not_transfer' };
  if (matches.length > 1) {
    return { kind: 'ambiguous', reason: 'Multiple external transfer routes match this debit' };
  }
  const [route] = matches;
  if (!route) return { kind: 'not_transfer' };
  const destination = ynabAccounts.get(route.destinationYnabAccountId);
  if (!destination || destination.closed || destination.deleted || !destination.transferPayeeId) {
    return { kind: 'ambiguous', reason: 'External transfer destination is unavailable in YNAB' };
  }
  if (destination.onBudget) {
    return {
      kind: 'ambiguous',
      reason: 'External transfer destination must be a tracking account',
    };
  }
  return {
    kind: 'transfer',
    destinationYnabAccountId: destination.id,
    transferPayeeId: destination.transferPayeeId,
    categoryId: route.trackingCategoryId,
  };
}

function routeFor(
  config: SyncConfig,
  sourceInvestecAccountId: string,
  destinationInvestecAccountId: string,
): TransferRoute | undefined {
  return config.transferRoutes.find(
    (route) =>
      route.sourceInvestecAccountId === sourceInvestecAccountId &&
      route.destinationInvestecAccountId === destinationInvestecAccountId,
  );
}

function hasRouteEvidence(
  transaction: BankTransaction,
  route: Pick<TransferRoute, 'evidenceAliases'>,
): boolean {
  const text = normalizeEvidence(`${transaction.description ?? ''} ${transaction.reference ?? ''}`);
  return (route.evidenceAliases ?? []).some((alias) => {
    const normalizedAlias = normalizeEvidence(alias);
    return normalizedAlias.length >= 3 && ` ${text} `.includes(` ${normalizedAlias} `);
  });
}

function normalizeEvidence(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleUpperCase('en-ZA')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function hasPotentialTransferCreditEvidence(transaction: BankTransaction): boolean {
  const text = normalizeEvidence(
    `${transaction.transactionType ?? ''} ${transaction.description ?? ''} ${transaction.reference ?? ''}`,
  );
  if (/\b(?:SALARY|INTEREST|REFUND|REVERSAL|CASHBACK|REBATE)\b/.test(text)) return false;
  return /\b(?:TRANSFER|INCOMING|RECEIVED|EFT)\b/.test(text);
}

function routeEvidenceMatches(
  route: TransferRoute,
  debit: BankTransaction,
  credit: BankTransaction,
): boolean {
  const debitReferences = transferReferenceTokens(debit);
  const creditReferences = transferReferenceTokens(credit);
  // Investec's internal transfer rows normally repeat a provider-generated
  // reference on both legs. When both sides expose one, it is stronger than
  // account-name aliases and prevents an older same-value transfer in the
  // configured posting window from becoming a second candidate.
  if (debitReferences.size > 0 && creditReferences.size > 0) {
    return [...debitReferences].some((reference) => creditReferences.has(reference));
  }
  return (
    (route.evidenceAliases?.length ?? 0) === 0 ||
    hasRouteEvidence(debit, route) ||
    hasRouteEvidence(credit, route)
  );
}

function transferReferenceTokens(transaction: BankTransaction): ReadonlySet<string> {
  const text = normalizeEvidence(`${transaction.description ?? ''} ${transaction.reference ?? ''}`);
  return new Set(text.match(/\b[A-Z]{2,8}\d{6,}\b/g) ?? []);
}

/**
 * A reference can be absent from one side of a legitimate transfer. If one or
 * more eligible candidates do share the current row's reference, however,
 * they are strictly stronger than every alias-only candidate in the posting
 * window and must be preferred.
 */
function preferSharedProviderReferences<T>(
  transaction: BankTransaction,
  candidates: readonly T[],
  counterpart: (candidate: T) => BankTransaction,
): readonly T[] {
  const references = transferReferenceTokens(transaction);
  if (references.size === 0) return candidates;
  const shared = candidates.filter((candidate) => {
    const candidateReferences = transferReferenceTokens(counterpart(candidate));
    return [...references].some((reference) => candidateReferences.has(reference));
  });
  return shared.length > 0 ? shared : candidates;
}

/**
 * Two or more identical transfers are economically interchangeable. Pair them by stable provider
 * order only when both sides have equal multiplicity on one explicit route; otherwise fail closed.
 */
function stableMultiplicityPair(
  transaction: BankTransaction,
  counterparts: readonly BankTransaction[],
  allTransactions: readonly BankTransaction[],
  config: SyncConfig,
): BankTransaction | undefined {
  const counterpartAccountIds = new Set(counterparts.map((candidate) => candidate.accountId));
  if (counterpartAccountIds.size !== 1) return undefined;
  const counterpartAccountId = counterparts[0]?.accountId;
  if (!counterpartAccountId) return undefined;
  const route =
    transaction.direction === 'DEBIT'
      ? routeFor(config, transaction.accountId, counterpartAccountId)
      : routeFor(config, counterpartAccountId, transaction.accountId);
  if (!route) return undefined;
  const primarySide = allTransactions.filter((candidate) => {
    if (
      candidate.accountId !== transaction.accountId ||
      candidate.direction !== transaction.direction ||
      candidate.amount !== transaction.amount ||
      candidate.currency !== transaction.currency
    ) {
      return false;
    }
    return counterparts.some((counterpart) =>
      transaction.direction === 'DEBIT'
        ? canPairTransfer(candidate, counterpart, route.maximumPostingDays) &&
          routeEvidenceMatches(route, candidate, counterpart)
        : canPairTransfer(counterpart, candidate, route.maximumPostingDays) &&
          routeEvidenceMatches(route, counterpart, candidate),
    );
  });
  if (primarySide.length !== counterparts.length) return undefined;
  const sortedPrimary = [...primarySide].sort(compareProviderOrder);
  const sortedCounterparts = [...counterparts].sort(compareProviderOrder);
  const index = sortedPrimary.findIndex((candidate) => sameSource(candidate, transaction));
  return index >= 0 ? sortedCounterparts[index] : undefined;
}

function compareProviderOrder(left: BankTransaction, right: BankTransaction): number {
  return (
    (left.postedOrder ?? Number.MAX_SAFE_INTEGER) -
      (right.postedOrder ?? Number.MAX_SAFE_INTEGER) ||
    (left.uuid ?? left.rawFingerprint).localeCompare(right.uuid ?? right.rawFingerprint)
  );
}

function sameSource(left: BankTransaction, right: BankTransaction): boolean {
  return (
    left.accountId === right.accountId &&
    (left.uuid ?? left.rawFingerprint) === (right.uuid ?? right.rawFingerprint)
  );
}
