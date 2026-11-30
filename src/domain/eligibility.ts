import type { BankTransaction, ErrorCode, PendingPolicy, SyncDecision } from './types.js';

/**
 * Kept as a stable, auditable marker for the narrowly-scoped migration of
 * records that an older worker incorrectly held despite having enough data for
 * the durable fallback identity.
 */
export const LEGACY_MISSING_POSTED_IDENTITY_REASON =
  'Posted transaction requires a UUID or a positive posting order';

export interface EligibilityResult {
  readonly eligible: boolean;
  readonly state: 'observed_pending' | 'eligible' | 'quarantined';
  readonly decision: SyncDecision;
  readonly code?: ErrorCode;
  readonly reason?: string;
}

export interface EligibilityPolicy {
  readonly pendingPolicy: PendingPolicy;
  readonly maxTransactionMilliunits: bigint;
  /** The currency declared by the explicit source-account mapping. */
  readonly expectedCurrency: string;
}

export function decideEligibility(
  transaction: BankTransaction,
  policy: EligibilityPolicy,
): EligibilityResult {
  if (transaction.amount < 0n) {
    return invalid('Negative bank amount is invalid; direction carries the sign');
  }
  if (!Number.isSafeInteger(transaction.postedOrder ?? 0) && transaction.status === 'POSTED') {
    return invalid('postedOrder must be a safe integer');
  }
  if (transaction.currency !== policy.expectedCurrency) {
    return invalid(
      `Transaction currency ${transaction.currency} does not match mapped account currency ${policy.expectedCurrency}`,
    );
  }
  if (transaction.amount > policy.maxTransactionMilliunits) {
    return invalid('Amount exceeds configured review limit');
  }
  if (transaction.status === 'PENDING') {
    if (policy.pendingPolicy === 'enabled_for_proven_classes') {
      return { eligible: true, state: 'observed_pending', decision: 'create_transaction' };
    }
    return {
      eligible: false,
      state: 'observed_pending',
      decision: 'ignore_pending',
      reason:
        policy.pendingPolicy === 'observe_only'
          ? 'Pending writes are disabled'
          : 'Pending identity has not been proven for this class',
    };
  }
  if (transaction.status !== 'POSTED') return invalid(`Unknown bank status ${transaction.status}`);
  if ((transaction.postedOrder ?? 0) < 0) return invalid('postedOrder cannot be negative');
  if (!transaction.uuid?.trim() && !(transaction.postedOrder && transaction.postedOrder > 0)) {
    if (!hasUsableFallbackIdentity(transaction)) {
      return invalid(
        'Posted transaction has no provider identifier and insufficient fallback identity evidence',
      );
    }
  }
  return { eligible: true, state: 'eligible', decision: 'create_transaction' };
}

/**
 * Investec occasionally settles genuine rows without either documented
 * identifier. The fallback hash already includes account, direction, amount,
 * currency, date, description and reference. Requiring some provider text
 * prevents a blank financial tuple from becoming a fabricated identity.
 */
export function hasUsableFallbackIdentity(transaction: BankTransaction): boolean {
  return Boolean(
    transaction.accountId.trim() &&
    (transaction.description?.trim() || transaction.reference?.trim()),
  );
}

function invalid(reason: string): EligibilityResult {
  return {
    eligible: false,
    state: 'quarantined',
    decision: 'require_attention',
    code: 'INVARIANT',
    reason,
  };
}
