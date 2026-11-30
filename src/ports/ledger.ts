import type { Temporal } from '@js-temporal/polyfill';

import type {
  AttentionItem,
  BankTransaction,
  BankDirection,
  LedgerRecord,
  MutationIntent,
  SourceIdentity,
  SyncState,
} from '../domain/types.js';
import type { YnabDelta, YnabTransaction } from './ynab.js';
import type { YnabAccount } from './ynab.js';
import type { MerchantSuggestion, SuggestionCandidate } from './ai-suggestion.js';

export class IntentConflictError extends Error {}

/** A single source row violated a durable identity invariant; other rows remain safe to process. */
export class SourceInvariantError extends Error {}

export interface AttentionSummary {
  readonly sourceKey: string;
  readonly kind: 'source' | 'classification';
  readonly state: SyncState;
  readonly reason?: string;
  readonly createdAt?: string;
}

export interface RunSummary {
  readonly runId: string;
  readonly occurredAt: string;
  readonly outcome: string;
  readonly observed: number;
  readonly created: number;
  readonly attention: number;
}

export interface OperationalReport {
  readonly kind: 'discovery' | 'doctor';
  readonly createdAt: string;
  readonly ok: boolean;
  readonly summary: Readonly<Record<string, unknown>>;
}

export interface PayeeMapping {
  readonly accountId: string;
  readonly normalizedDescription: string;
  readonly payeeId?: string;
  readonly payeeName?: string;
  readonly categoryId?: string;
  readonly approved: boolean;
  /** Missing legacy values stay unknown; explicit IDs remain authoritative while name-only rules can self-heal. */
  readonly origin?: 'manual' | 'legacy_import' | 'ai';
}

export interface LearnedClassification {
  readonly payeeId?: string;
  readonly categoryId?: string;
  /** A unanimous explicit correction that may override a weaker AI-origin rule before auto-learning. */
  readonly categoryCorrectionId?: string;
  readonly evidenceCount: number;
  readonly payeeConflicted?: boolean;
  readonly categoryConflicted?: boolean;
  /** Backward-compatible aggregate retained for existing operators and test doubles. */
  readonly conflicted: boolean;
}

export interface LearnedPayeeCategory {
  readonly categoryId?: string;
  /** Count of approved, active ordinary transactions for this payee/account/direction scope. */
  readonly evidenceCount: number;
  /** True when active examples disagree or any approved example is uncategorized/invalid. */
  readonly conflicted: boolean;
}

export interface HistoricalCategoryEvidence {
  readonly evidenceId: string;
  readonly accountId: string;
  readonly payeeId: string;
  readonly categoryId?: string;
  readonly direction: BankDirection;
}

export type PendingMatchResult = SourceIdentity | 'ambiguous' | 'amount_changed' | undefined;

export interface Lease {
  readonly owner: string;
  readonly expiresAt: Temporal.Instant;
}

export interface LedgerPort {
  acquireRunLease(namespace: string, owner: string, until: Temporal.Instant): Promise<boolean>;
  releaseRunLease(namespace: string, owner: string): Promise<void>;
  getRecord(namespace: string, identity: SourceIdentity): Promise<LedgerRecord | undefined>;
  observe(record: LedgerRecord): Promise<void>;
  /** Lazily adds new pending-match index versions without scanning historical records. */
  ensurePendingMatchIndexed(record: LedgerRecord): Promise<void>;
  findPendingMatch(
    namespace: string,
    transaction: BankTransaction,
    maximumDays: number,
    allowCardFieldMatch?: boolean,
  ): Promise<PendingMatchResult>;
  /**
   * Returns identifier-less settled candidates with the same immutable
   * financial tuple. Callers must still prove a descriptor revision before
   * reusing one, because amount and date alone are never identity evidence.
   */
  findPostedFallbackCandidates(
    namespace: string,
    transaction: BankTransaction,
    maximumDays: number,
  ): Promise<readonly LedgerRecord[]>;
  /**
   * Tracks only pending rows which may exist in YNAB. Missing rows become
   * operator attention after a grace period; this never mutates YNAB.
   */
  reconcilePendingVisibility(input: {
    namespace: string;
    accountId: string;
    visibleIdentities: readonly SourceIdentity[];
    observedAt: Temporal.Instant;
    missingAfterDays: number;
  }): Promise<number>;
  observePending(input: {
    namespace: string;
    accountId: string;
    fingerprint: string;
    observedAt: Temporal.Instant;
  }): Promise<void>;
  recordUnidentifiedAttention(input: {
    namespace: string;
    accountId: string;
    fingerprint: string;
    item: AttentionItem;
  }): Promise<boolean>;
  markState(namespace: string, identity: SourceIdentity, state: SyncState): Promise<void>;
  claimIntent(
    namespace: string,
    identity: SourceIdentity,
    intent: MutationIntent,
  ): Promise<LedgerRecord>;
  completeIntent(
    namespace: string,
    identity: SourceIdentity,
    ynabTransactionId: string,
    counterpartId?: string,
    matchedTransactionId?: string,
  ): Promise<void>;
  adoptLegacy(
    namespace: string,
    identity: SourceIdentity,
    transaction: YnabTransaction,
  ): Promise<void>;
  claimReplacement(record: LedgerRecord, replacement: YnabTransaction): Promise<void>;
  finishReplacement(record: LedgerRecord): Promise<void>;
  /** Returns true only when this call creates a new operator-review item. */
  quarantine(namespace: string, identity: SourceIdentity, item: AttentionItem): Promise<boolean>;
  /** Explicit operator action; automatic processing may never leave quarantine. */
  resolveQuarantine(namespace: string, identity: SourceIdentity): Promise<boolean>;
  /**
   * Reopens a source only when it is still quarantined for the exact expected
   * reason. This supports audited narrow migrations without weakening other
   * safety holds.
   */
  retryQuarantine(
    namespace: string,
    identity: SourceIdentity,
    expectedReason: string,
  ): Promise<boolean>;
  recordClassificationAttention(
    namespace: string,
    identity: SourceIdentity,
    item: AttentionItem,
  ): Promise<boolean>;
  resolveClassificationAttention(namespace: string, identity: SourceIdentity): Promise<void>;
  getYnabKnowledge(namespace: string): Promise<number | undefined>;
  commitYnabDelta(namespace: string, delta: YnabDelta): Promise<void>;
  recordYnabCorrections(namespace: string, delta: YnabDelta): Promise<void>;
  /** Idempotently seeds payee/category history and records a version marker only after all writes. */
  seedHistoricalCategoryLearning(
    namespace: string,
    version: string,
    evidence: readonly HistoricalCategoryEvidence[],
  ): Promise<number>;
  hasHistoricalCategoryLearningSeed(namespace: string, version: string): Promise<boolean>;
  getYnabAccounts(namespace: string): Promise<readonly YnabAccount[]>;
  findUnlinkedYnabTransactions(input: {
    namespace: string;
    accountId: string;
    amount: bigint;
    fromDate: string;
    toDate: string;
  }): Promise<readonly YnabTransaction[]>;
  getYnabSuggestionCandidates(namespace: string): Promise<{
    readonly payees: readonly SuggestionCandidate[];
    readonly categories: readonly SuggestionCandidate[];
  }>;
  getAiSuggestion(namespace: string, inputHash: string): Promise<MerchantSuggestion | undefined>;
  reserveAiSpend(input: {
    namespace: string;
    month: string;
    estimatedMicrousd: number;
    maximumMicrousd: number;
  }): Promise<boolean>;
  putAiSuggestion(
    namespace: string,
    identity: SourceIdentity,
    suggestion: MerchantSuggestion,
  ): Promise<void>;
  getInvestecCheckpoint(
    namespace: string,
    accountId: string,
  ): Promise<Temporal.PlainDate | undefined>;
  setInvestecCheckpoint(
    namespace: string,
    accountId: string,
    date: Temporal.PlainDate,
  ): Promise<void>;
  listAttention(namespace: string): Promise<readonly AttentionSummary[]>;
  recordRun(namespace: string, run: RunSummary): Promise<void>;
  listRuns(namespace: string, limit: number): Promise<readonly RunSummary[]>;
  putOperationalReport(namespace: string, report: OperationalReport): Promise<void>;
  getOperationalReport(
    namespace: string,
    kind: OperationalReport['kind'],
  ): Promise<OperationalReport | undefined>;
  putPayeeMapping(mapping: PayeeMapping): Promise<void>;
  findPayeeMapping(
    namespace: string,
    accountId: string,
    normalizedDescription: string,
  ): Promise<PayeeMapping | undefined>;
  findLearnedClassification(
    namespace: string,
    accountId: string,
    normalizedDescription: string,
    direction: BankDirection,
  ): Promise<LearnedClassification | undefined>;
  findLearnedPayeeCategory(
    namespace: string,
    accountId: string,
    payeeId: string,
    direction: BankDirection,
  ): Promise<LearnedPayeeCategory | undefined>;
  listPayeeMappings(): Promise<readonly PayeeMapping[]>;
  findRecordsByState(
    namespace: string,
    states: readonly SyncState[],
  ): Promise<readonly LedgerRecord[]>;
}
