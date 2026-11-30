import type { Temporal } from '@js-temporal/polyfill';

export type RuntimeMode = 'paused' | 'shadow' | 'live';
export type PendingPolicy = 'observe_only' | 'enabled_for_proven_classes';

export type SyncState =
  | 'observed_pending'
  | 'observed_posted'
  | 'baselined'
  | 'adopted_legacy'
  | 'held_debit'
  | 'held_credit'
  | 'eligible'
  | 'classified'
  | 'intent_persisted'
  | 'remotely_confirmed'
  | 'retry_wait'
  | 'quarantined'
  | 'suppressed'
  | 'user_deleted';

export type SyncDecision =
  | 'adopt_existing'
  | 'create_transaction'
  | 'create_transfer'
  | 'update_cleared_state'
  | 'hold_transfer_credit'
  | 'ignore_pending'
  | 'retry_later'
  | 'require_attention';

export type ErrorCode =
  | 'AUTHENTICATION'
  | 'RATE_LIMITED'
  | 'REMOTE_TRANSIENT'
  | 'REMOTE_PERMANENT'
  | 'SCHEMA_DRIFT'
  | 'MAPPING_REQUIRED'
  | 'AMBIGUOUS_TRANSFER'
  | 'CONFLICT'
  | 'INVARIANT'
  | 'DISABLED';

export type Milliunits = bigint;
export type BankDirection = 'DEBIT' | 'CREDIT';
export type BankStatus = 'PENDING' | 'POSTED' | (string & {});

export interface BankTransaction {
  readonly accountId: string;
  readonly uuid?: string;
  readonly postedOrder?: number;
  /** Provider classification retained for deterministic rules and incident forensics. */
  readonly transactionType?: string;
  readonly status: BankStatus;
  readonly direction: BankDirection;
  readonly amount: Milliunits;
  readonly currency: string;
  readonly transactionDate: Temporal.PlainDate;
  readonly postingDate?: Temporal.PlainDate;
  readonly valueDate?: Temporal.PlainDate;
  readonly actionDate?: Temporal.PlainDate;
  readonly description?: string;
  readonly reference?: string;
  readonly observedAt: Temporal.Instant;
  readonly rawFingerprint: string;
}

export interface SourceIdentity {
  readonly accountId: string;
  readonly uuid: string;
  readonly key: string;
  readonly importId: string;
  readonly scheme?: 'provider_uuid' | 'fallback_v1';
}

export interface AccountMapping {
  readonly investecAccountId: string;
  readonly ynabAccountId: string;
  readonly currency: string;
  readonly enabled: boolean;
  readonly onBudget: boolean;
  readonly accountType:
    'checking' | 'savings' | 'creditCard' | 'cash' | 'otherAsset' | 'otherLiability';
}

/** An explicitly allowed directed bank-to-bank route. Text evidence only disambiguates candidates. */
export interface TransferRoute {
  readonly sourceInvestecAccountId: string;
  readonly destinationInvestecAccountId: string;
  readonly currency: string;
  readonly maximumPostingDays: number;
  readonly evidenceAliases?: readonly string[];
  readonly trackingCategoryId?: string;
}

/**
 * An explicitly configured transfer to a YNAB tracking account which has no
 * matching provider credit leg (for example, a contribution to an externally held investment).
 * It is deliberately separate from TransferRoute so description evidence is a
 * required allow-list, never a heuristic for ordinary bank-to-bank transfers.
 */
export interface ExternalTransferRoute {
  readonly sourceInvestecAccountId: string;
  readonly destinationYnabAccountId: string;
  readonly currency: string;
  readonly evidenceAliases: readonly string[];
  readonly trackingCategoryId: string;
}

export interface AiSuggestionPolicy {
  /** AI remains inert unless this flag and a secret key are both deliberately configured. */
  readonly enabled: boolean;
  /** Cheap structured-output model used when no external lookup is needed. */
  readonly model: 'gpt-4o-mini-2024-07-18' | 'gpt-6-luna';
  /**
   * The search model is configured separately because GPT-4o mini does not
   * support the hosted Responses web-search tool. The older Luna value remains
   * valid for configurations written before the GPT-6 migration.
   */
  readonly webSearchModel?: 'gpt-5.6-luna' | 'gpt-6-luna';
  readonly webSearchEnabled: boolean;
  /** Search depth is explicit so accuracy/cost policy is deployment configuration, not code. */
  readonly webSearchContext: 'low' | 'medium' | 'high';
  readonly maxSuggestionsPerRun: number;
  readonly maxMonthlyUsd: number;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

export interface SyncConfig {
  readonly tenantId: string;
  readonly planId: string;
  readonly mode: RuntimeMode;
  readonly deploymentEpoch: string;
  readonly pendingPolicy: PendingPolicy;
  readonly accountMappings: readonly AccountMapping[];
  readonly transferEnabled: boolean;
  readonly transferRoutes: readonly TransferRoute[];
  readonly externalTransferRoutes?: readonly ExternalTransferRoute[];
  readonly defaultInflowPayeeName?: string;
  readonly aiSuggestions: AiSuggestionPolicy;
  readonly maxMutationsPerRun: number;
  readonly maxTransactionMilliunits: Milliunits;
  readonly overlapDays: number;
  readonly sourceTimezone: string;
  readonly weeklyReconciliation?: {
    readonly enabled: boolean;
    /** ISO weekday: Monday=1 through Sunday=7. */
    readonly weekday: number;
    readonly localHour: number;
  };
  /** Set only by the final cutover baseline; live writes are refused until then. */
  readonly liveBaselineComplete: boolean;
}

export interface LedgerRecord {
  readonly namespace: string;
  readonly identity: SourceIdentity;
  readonly transaction: BankTransaction;
  readonly state: SyncState;
  readonly version: number;
  readonly intent?: MutationIntent;
  readonly ynabTransactionId?: string;
  readonly ynabCounterpartId?: string;
  readonly ynabMatchedTransactionId?: string;
  readonly replacementSettlementPending?: boolean;
  readonly replacesYnabTransactionId?: string;
  readonly dueAt?: Temporal.Instant;
  readonly reason?: string;
}

export interface MutationIntent {
  readonly kind: 'transaction' | 'transfer';
  readonly importId: string;
  readonly payloadHash: string;
  readonly ynabAccountId: string;
  readonly amount: Milliunits;
  readonly date: Temporal.PlainDate;
  readonly cleared?: 'uncleared' | 'cleared';
  readonly transferPayeeId?: string;
  /** Category to apply to YNAB's generated destination-side transfer row. */
  readonly counterpartCategoryId?: string;
  readonly payeeId?: string;
  readonly payeeName?: string;
  readonly categoryId?: string | null;
}

export interface AttentionItem {
  readonly sourceKey: string;
  readonly code: ErrorCode;
  readonly reason: string;
  readonly createdAt: Temporal.Instant;
}
