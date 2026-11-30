import { Temporal } from '../domain/date.js';
import {
  decideEligibility,
  hasUsableFallbackIdentity,
  LEGACY_MISSING_POSTED_IDENTITY_REASON,
} from '../domain/eligibility.js';
import {
  createFallbackSourceIdentity,
  createSourceIdentity,
  descriptionAgnosticPendingMatchSignature,
} from '../domain/identity.js';
import { selectLegacyMatch } from '../domain/legacy-match.js';
import {
  HISTORICAL_CATEGORY_LEARNING_VERSION,
  historicalCategoryEvidenceFromDelta,
} from './category-learning.js';
import { isAutomaticProcessingTerminal } from '../domain/state-machine.js';
import {
  merchantSuggestionInputHash,
  normalizeDescription,
  redactMerchantForAi,
  resolveMerchantSuggestion,
} from '../domain/merchant.js';
import { signedMilliunits } from '../domain/money.js';
import type {
  AttentionItem,
  BankTransaction,
  LedgerRecord,
  SourceIdentity,
  SyncConfig,
} from '../domain/types.js';
import { accountMappingFor, assertConfiguration } from './config.js';
import { createTransactionIntent, createTransferIntent } from './intent.js';
import { classifyTransfer } from './transfer-classifier.js';
import type { PayeeCategoryAdvisorPort } from '../ports/classification.js';
import type { InvestecPort } from '../ports/investec.js';
import { IntentConflictError, SourceInvariantError } from '../ports/ledger.js';
import type { LedgerPort } from '../ports/ledger.js';
import { SyncError, type Clock, type Logger, type Metrics } from '../ports/runtime.js';
import type { YnabAccount, YnabPort } from '../ports/ynab.js';
import type { MerchantSuggestion, MerchantSuggestionPort } from '../ports/ai-suggestion.js';

const MAX_AI_CALLS_PER_RUN = 3;
const AI_ENRICHMENT_WINDOW_MS = 30_000;
const AI_LATEST_RUN_OFFSET_MS = 35_000;
const AI_REQUEST_TIMEOUT_MS = 10_000;
const AI_MINIMUM_REQUEST_MS = 100;
const PENDING_DISAPPEARANCE_AFTER_DAYS = 7;

interface AiRunBudget {
  remaining: number;
  deadlineAtEpochMs: number;
}

export interface SyncWorkerDependencies {
  readonly investec: InvestecPort;
  readonly ynab: YnabPort;
  readonly ledger: LedgerPort;
  readonly advisor: PayeeCategoryAdvisorPort;
  readonly suggestionAdvisor?: MerchantSuggestionPort;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly metrics: Metrics;
}

export interface SyncRunResult {
  readonly outcome: 'skipped' | 'paused' | 'completed';
  readonly observed: number;
  readonly created: number;
  readonly attention: number;
  /** True when the mutation ceiling stopped this snapshot before every row was visited. */
  readonly backlogRemaining: boolean;
}

export class SyncWorker {
  constructor(private readonly dependencies: SyncWorkerDependencies) {}

  async run(
    config: SyncConfig,
    input: {
      runId: string;
      scheduledAt: Temporal.Instant;
      from?: Temporal.PlainDate;
      to?: Temporal.PlainDate;
    },
  ): Promise<SyncRunResult> {
    assertConfiguration(config);
    const { clock, ledger, logger, metrics } = this.dependencies;
    const age = clock.now().since(input.scheduledAt).total({ unit: 'seconds' });
    // Scheduler ticks are disposable because the next overlapping poll recovers
    // them. Explicit bounded recovery/backfill jobs are not: FIFO waiting time
    // must never turn a requested historical range into a silent no-op.
    const isBoundedBackfill = Boolean(input.from && input.to);
    if (age > 300 && !isBoundedBackfill) {
      metrics.increment('TickSkippedStale');
      logger.warn('Skipped stale tick', { runId: input.runId, ageSeconds: age });
      return {
        outcome: 'skipped',
        observed: 0,
        created: 0,
        attention: 0,
        backlogRemaining: false,
      };
    }
    if (config.mode === 'paused')
      return {
        outcome: 'paused',
        observed: 0,
        created: 0,
        attention: 0,
        backlogRemaining: false,
      };
    const namespace = `${config.mode.toUpperCase()}#${config.deploymentEpoch}`;
    const leaseUntil = clock.now().add({ seconds: 280 });
    if (!(await ledger.acquireRunLease(namespace, input.runId, leaseUntil))) {
      metrics.increment('TickSkippedLease');
      return {
        outcome: 'skipped',
        observed: 0,
        created: 0,
        attention: 0,
        backlogRemaining: false,
      };
    }
    try {
      const result = await this.reconcile(config, namespace, input.from, input.to);
      metrics.increment(result.outcome === 'completed' ? 'RunSucceeded' : 'RunSkipped');
      await ledger.recordRun(namespace, {
        runId: input.runId,
        occurredAt: clock.now().toString(),
        outcome: result.outcome,
        observed: result.observed,
        created: result.created,
        attention: result.attention,
      });
      return result;
    } finally {
      await ledger.releaseRunLease(namespace, input.runId);
    }
  }

  /** Records the cutover snapshot in the LIVE namespace without issuing a YNAB mutation. */
  async baseline(config: SyncConfig): Promise<number> {
    assertConfiguration({ ...config, mode: 'paused' });
    const namespace = `LIVE#${config.deploymentEpoch}`;
    const { investec, ledger, clock, ynab } = this.dependencies;
    const [accounts, ynabSnapshot] = await Promise.all([
      investec.listAccounts(),
      ynab.fetchDelta(),
    ]);
    const enabled = accounts.filter((account) => Boolean(accountMappingFor(config, account.id)));
    if (config.accountMappings.every((mapping) => !mapping.enabled)) {
      throw new Error('Cannot baseline without at least one enabled account mapping');
    }
    if (enabled.length !== config.accountMappings.filter((mapping) => mapping.enabled).length) {
      throw new Error('Cannot baseline an incomplete Investec account snapshot');
    }
    const from = clock
      .now()
      .toZonedDateTimeISO(config.sourceTimezone)
      .toPlainDate()
      .subtract({ days: config.overlapDays });
    const transactions = (
      await Promise.all(
        enabled.map((account) =>
          investec.listTransactions({ accountId: account.id, from, includePending: true }),
        ),
      )
    ).flat();
    const availableYnab = ynabSnapshot.transactions.filter((transaction) => !transaction.deleted);
    const claimedYnabIds = new Set<string>();
    let adopted = 0;
    for (const transaction of [...transactions].sort(compareProcessingOrder)) {
      if (transaction.status !== 'POSTED') continue;
      const mapping = accountMappingFor(config, transaction.accountId);
      if (
        !mapping ||
        !decideEligibility(transaction, eligibilityPolicy(config, mapping.currency)).eligible
      ) {
        continue;
      }
      const identity = identityFor(transaction);
      const record: LedgerRecord = {
        namespace,
        identity,
        transaction,
        state: 'observed_posted',
        version: 0,
      };
      await ledger.observe(record);
      const expectedAmount = signedMilliunits(transaction.direction, transaction.amount);
      const candidates = availableYnab
        .filter(
          (candidate) =>
            !claimedYnabIds.has(candidate.id) &&
            candidate.accountId === mapping.ynabAccountId &&
            candidate.amount === expectedAmount &&
            Math.abs(
              transaction.transactionDate.until(Temporal.PlainDate.from(candidate.date), {
                largestUnit: 'day',
              }).days,
            ) <= 10,
        )
        .map((candidate) => ({
          candidate,
          distance: Math.abs(
            transaction.transactionDate.until(Temporal.PlainDate.from(candidate.date), {
              largestUnit: 'day',
            }).days,
          ),
        }));
      const exactImport = candidates.filter(
        ({ candidate }) => candidate.importId === identity.importId,
      );
      const closestDistance = candidates.length
        ? Math.min(...candidates.map(({ distance }) => distance))
        : undefined;
      const closest = candidates.filter(({ distance }) => distance === closestDistance);
      const match =
        exactImport.length === 1 ? exactImport[0] : closest.length === 1 ? closest[0] : undefined;
      if (!match) continue;
      await ledger.adoptLegacy(namespace, identity, match.candidate);
      claimedYnabIds.add(match.candidate.id);
      adopted += 1;
    }
    return adopted;
  }

  /** Fetches only provider inventories and stores no credentials, raw transactions, or full numbers. */
  async discover(config: SyncConfig): Promise<void> {
    assertConfiguration({ ...config, mode: 'paused' });
    const [investecAccounts, ynab] = await Promise.all([
      this.dependencies.investec.listAccounts(),
      this.dependencies.ynab.fetchDelta(),
    ]);
    await this.dependencies.ledger.putOperationalReport(operationalNamespace(config), {
      kind: 'discovery',
      createdAt: this.dependencies.clock.now().toString(),
      ok: true,
      summary: {
        investecAccounts: investecAccounts.map((account) => ({
          id: account.id,
          currency: account.currency,
          ...(account.accountNumberHint ? { accountNumberHint: account.accountNumberHint } : {}),
        })),
        ynabAccounts: ynab.accounts.map((account) => ({
          id: account.id,
          name: account.name,
          ...(account.type ? { type: account.type } : {}),
          onBudget: account.onBudget,
          closed: account.closed,
          deleted: account.deleted,
          hasTransferPayee: Boolean(account.transferPayeeId),
        })),
        activeYnabCategories: ynab.categories
          .filter((category) => !category.deleted)
          .map((category) => ({ id: category.id, name: category.name })),
      },
    });
  }

  /** Performs a read-only end-to-end provider/configuration check. */
  async doctor(config: SyncConfig): Promise<void> {
    assertConfiguration({ ...config, mode: 'paused' });
    const [investecAccounts, ynab] = await Promise.all([
      this.dependencies.investec.listAccounts(),
      this.dependencies.ynab.fetchDelta(),
    ]);
    const bankById = new Map(investecAccounts.map((account) => [account.id, account]));
    const ynabById = new Map(ynab.accounts.map((account) => [account.id, account]));
    const categories = new Set(
      ynab.categories
        .filter((category) => !category.deleted && !category.hidden)
        .map((category) => category.id),
    );
    const failures: string[] = [];
    for (const mapping of config.accountMappings.filter((candidate) => candidate.enabled)) {
      const bank = bankById.get(mapping.investecAccountId);
      const account = ynabById.get(mapping.ynabAccountId);
      if (!bank) failures.push(`Missing Investec mapping ${mapping.investecAccountId}`);
      else if (bank.currency !== mapping.currency)
        failures.push(`Investec currency mismatch ${mapping.investecAccountId}`);
      if (!account || account.closed || account.deleted)
        failures.push(`Unavailable YNAB mapping ${mapping.ynabAccountId}`);
      else if (account.onBudget !== mapping.onBudget)
        failures.push(`YNAB budget-state mismatch ${mapping.ynabAccountId}`);
    }
    for (const route of config.transferRoutes) {
      const destinationMapping = config.accountMappings.find(
        (mapping) =>
          mapping.enabled && mapping.investecAccountId === route.destinationInvestecAccountId,
      );
      const destination = destinationMapping
        ? ynabById.get(destinationMapping.ynabAccountId)
        : undefined;
      if (
        !destination ||
        destination.closed ||
        destination.deleted ||
        !destination.transferPayeeId
      ) {
        failures.push(`Unavailable transfer destination ${route.destinationInvestecAccountId}`);
      }
      if (route.trackingCategoryId && !categories.has(route.trackingCategoryId)) {
        failures.push(`Unavailable transfer category ${route.trackingCategoryId}`);
      }
    }
    for (const route of config.externalTransferRoutes ?? []) {
      const destination = ynabById.get(route.destinationYnabAccountId);
      if (
        !destination ||
        destination.closed ||
        destination.deleted ||
        destination.onBudget ||
        !destination.transferPayeeId
      ) {
        failures.push(
          `Unavailable external transfer destination ${route.destinationYnabAccountId}`,
        );
      }
      if (!categories.has(route.trackingCategoryId)) {
        failures.push(`Unavailable external transfer category ${route.trackingCategoryId}`);
      }
    }
    await this.dependencies.ledger.putOperationalReport(operationalNamespace(config), {
      kind: 'doctor',
      createdAt: this.dependencies.clock.now().toString(),
      ok: failures.length === 0,
      summary: {
        enabledMappings: config.accountMappings.filter((mapping) => mapping.enabled).length,
        transferRoutes: config.transferRoutes.length,
        externalTransferRoutes: config.externalTransferRoutes?.length ?? 0,
        aiEnabled: config.aiSuggestions.enabled,
        failures,
      },
    });
    if (failures.length > 0) throw new Error(`Remote doctor failed: ${failures.join('; ')}`);
  }

  private async reconcile(
    config: SyncConfig,
    namespace: string,
    requestedFrom?: Temporal.PlainDate,
    requestedTo?: Temporal.PlainDate,
  ): Promise<SyncRunResult> {
    const { investec, ynab, ledger, clock, logger, metrics } = this.dependencies;
    const startedAt = Date.now();
    const accounts = await investec.listAccounts();
    const mapped = accounts.filter((account) => Boolean(accountMappingFor(config, account.id)));
    const enabledMappings = config.accountMappings.filter((mapping) => mapping.enabled);
    if (mapped.length !== enabledMappings.length) {
      throw new Error('Investec account snapshot is incomplete for the enabled account mappings');
    }
    for (const account of mapped) {
      const mapping = accountMappingFor(config, account.id);
      if (!mapping || account.currency !== mapping.currency) {
        throw new Error('Investec account currency does not match the configured mapping');
      }
    }
    const overlapFrom =
      requestedFrom ??
      clock
        .now()
        .toZonedDateTimeISO(config.sourceTimezone)
        .toPlainDate()
        .subtract({ days: config.overlapDays });
    const today = clock.now().toZonedDateTimeISO(config.sourceTimezone).toPlainDate();
    const checkpoints = new Map<string, Temporal.PlainDate | undefined>();
    const allTransactions = (
      await Promise.all(
        mapped.map(async (account) => {
          const checkpoint = requestedFrom
            ? undefined
            : await ledger.getInvestecCheckpoint(namespace, account.id);
          checkpoints.set(account.id, checkpoint);
          const from =
            checkpoint && Temporal.PlainDate.compare(checkpoint, overlapFrom) < 0
              ? checkpoint
              : overlapFrom;
          return investec.listTransactions({
            accountId: account.id,
            from,
            to: requestedTo ?? today,
            includePending: true,
          });
        }),
      )
    )
      .flat()
      .filter(
        (transaction) =>
          !requestedTo || Temporal.PlainDate.compare(transaction.transactionDate, requestedTo) <= 0,
      );
    const priorKnowledge = await ledger.getYnabKnowledge(namespace);
    const categoryHistorySeeded = await ledger.hasHistoricalCategoryLearningSeed(
      namespace,
      HISTORICAL_CATEGORY_LEARNING_VERSION,
    );
    // Existing deployments already have a delta cursor but not the new
    // payee/account/direction history index. Request exactly one full snapshot;
    // subsequent minute polls return to the normal delta cursor.
    const delta = await ynab.fetchDelta(categoryHistorySeeded ? priorKnowledge : undefined);
    if (
      delta.serverKnowledge !== priorKnowledge ||
      delta.accounts.length > 0 ||
      delta.transactions.length > 0 ||
      delta.payees.length > 0 ||
      delta.categories.length > 0
    ) {
      // Corrections must be durable before advancing YNAB's delta cursor. If this
      // write fails, replaying the same delta is safe; advancing first would make
      // those user-owned corrections permanently unreachable on the next run.
      await ledger.recordYnabCorrections(namespace, delta);
      await ledger.commitYnabDelta(namespace, delta);
    }
    if (!categoryHistorySeeded) {
      if (!delta.isFullSnapshot) {
        throw new Error('Historical category learning requires a complete YNAB snapshot');
      }
      const seeded = await ledger.seedHistoricalCategoryLearning(
        namespace,
        HISTORICAL_CATEGORY_LEARNING_VERSION,
        historicalCategoryEvidenceFromDelta(delta),
      );
      logger.info('Seeded historical category learning', { namespace, evidence: seeded });
    }
    const ynabAccounts = new Map(
      (await ledger.getYnabAccounts(namespace)).map((account) => [account.id, account]),
    );
    for (const mapping of enabledMappings) {
      const account = ynabAccounts.get(mapping.ynabAccountId);
      if (!account || account.closed || account.deleted || account.onBudget !== mapping.onBudget) {
        throw new Error(
          'YNAB account snapshot is missing, closed, deleted, or inconsistent with its mapping',
        );
      }
    }
    let created = 0;
    let mutations = 0;
    let attention = 0;
    const aiBudget: AiRunBudget = {
      remaining: Math.min(config.aiSuggestions.maxSuggestionsPerRun, MAX_AI_CALLS_PER_RUN),
      deadlineAtEpochMs: Math.min(
        startedAt + AI_LATEST_RUN_OFFSET_MS,
        Date.now() + AI_ENRICHMENT_WINDOW_MS,
      ),
    };
    const orderedTransactions = [...allTransactions].sort(compareProcessingOrder);
    const visiblePendingIdentities = new Map<string, SourceIdentity>();
    let processedTransactions = 0;
    for (const transaction of orderedTransactions) {
      let result: Awaited<ReturnType<SyncWorker['handleTransaction']>>;
      try {
        result = await this.handleTransaction({
          config,
          namespace,
          transaction,
          allTransactions,
          ynabAccounts,
          aiBudget,
          visiblePendingIdentities,
        });
      } catch (error) {
        if (error instanceof SourceInvariantError) {
          logger.warn('Recorded one source invariant without stopping safe rows', {
            accountId: transaction.accountId,
            errorType: error.name,
          });
          result = await this.attendSourceInvariant(namespace, transaction, error.message);
        } else if (isTransactionLocalError(error)) {
          logger.warn('Quarantined one transaction-local failure without pausing the worker', {
            accountId: transaction.accountId,
            code: error.code,
            operation: error.operation,
          });
          result = await this.attendTransactionError(
            namespace,
            transaction,
            allTransactions,
            error,
          );
        } else {
          throw error;
        }
      }
      created += result.created;
      mutations += result.mutations;
      attention += result.attention;
      processedTransactions += 1;
      if (mutations >= config.maxMutationsPerRun) {
        logger.warn('Mutation ceiling reached', {
          namespace,
          maxMutationsPerRun: config.maxMutationsPerRun,
        });
        break;
      }
    }
    const backlogRemaining = processedTransactions < orderedTransactions.length;
    const visibilitySweepDue = clock.now().toZonedDateTimeISO(config.sourceTimezone).minute === 0;
    if (
      config.mode === 'live' &&
      config.pendingPolicy === 'enabled_for_proven_classes' &&
      !requestedFrom &&
      !requestedTo &&
      !backlogRemaining &&
      visibilitySweepDue
    ) {
      // Disappearance has a seven-day grace period, so an hourly read is more
      // than sufficient and avoids querying every account on every minute tick.
      for (const account of mapped) {
        attention += await ledger.reconcilePendingVisibility({
          namespace,
          accountId: account.id,
          visibleIdentities: [...visiblePendingIdentities.values()].filter(
            (identity) => identity.accountId === account.id,
          ),
          observedAt: clock.now(),
          missingAfterDays: PENDING_DISAPPEARANCE_AFTER_DAYS,
        });
      }
    }
    metrics.increment('ItemsObserved', allTransactions.length);
    metrics.increment('WritesCreated', created);
    // Attention is an operator-review queue, not a count of every historical row
    // re-observed inside the overlap window. Only publish genuinely new items.
    if (attention > 0) metrics.increment('AttentionCreated', attention);
    metrics.timing('SyncDuration', Date.now() - startedAt);
    if (!requestedFrom && !backlogRemaining) {
      await Promise.all(
        mapped
          .filter((account) => checkpoints.get(account.id)?.toString() !== today.toString())
          .map((account) => ledger.setInvestecCheckpoint(namespace, account.id, today)),
      );
    }
    return {
      outcome: 'completed',
      observed: allTransactions.length,
      created,
      attention,
      backlogRemaining,
    };
  }

  private async handleTransaction(input: {
    config: SyncConfig;
    namespace: string;
    transaction: BankTransaction;
    allTransactions: readonly BankTransaction[];
    ynabAccounts: ReadonlyMap<string, YnabAccount>;
    aiBudget: AiRunBudget;
    visiblePendingIdentities: Map<string, SourceIdentity>;
  }): Promise<{ created: number; mutations: number; attention: number }> {
    const { config, namespace, transaction } = input;
    const { ledger, clock } = this.dependencies;
    const account = accountMappingFor(config, transaction.accountId);
    if (!account) return this.attend(namespace, transaction, 'No enabled account mapping');
    const eligibility = decideEligibility(transaction, eligibilityPolicy(config, account.currency));
    const resolved = await this.resolveIdentity(namespace, transaction, input.allTransactions);
    if (resolved === 'ambiguous' || resolved === 'amount_changed') {
      const fallback = createFallbackSourceIdentity(transaction);
      const created = await ledger.recordUnidentifiedAttention({
        namespace,
        accountId: transaction.accountId,
        fingerprint: `${fallback.importId}:${resolved}`,
        item: {
          sourceKey: `${transaction.accountId}:unidentified:${transaction.rawFingerprint}`,
          code: 'CONFLICT',
          reason:
            resolved === 'amount_changed'
              ? 'Posted amount differs from a pending row with matching merchant or reference evidence'
              : 'Multiple indistinguishable fallback or pending identities',
          createdAt: clock.now(),
        },
      });
      return { created: 0, mutations: 0, attention: Number(created) };
    }
    const { identity } = resolved;
    let existing = resolved.existing;
    // Version 1 rejected genuine, uniquely-identifiable posted Investec rows
    // simply because the provider omitted UUID and posting order. Reopen only
    // that exact historical mistake, after the current full snapshot has shown
    // this fallback identity is unique. All other quarantine reasons remain
    // terminal and require deliberate review.
    if (
      existing?.state === 'quarantined' &&
      existing.reason === LEGACY_MISSING_POSTED_IDENTITY_REASON &&
      transaction.status === 'POSTED' &&
      !transaction.uuid?.trim() &&
      hasUsableFallbackIdentity(transaction) &&
      (await ledger.retryQuarantine(namespace, identity, LEGACY_MISSING_POSTED_IDENTITY_REASON))
    ) {
      existing = { ...existing, state: 'retry_wait', reason: undefined };
    }
    // Investec can later enrich both sides of a previously ambiguous transfer
    // with the same provider reference. Re-evaluate only this narrow,
    // evidence-backed case. Other quarantine reasons remain operator-owned.
    if (
      existing?.state === 'quarantined' &&
      isTransferAmbiguityReason(existing.reason) &&
      transaction.status === 'POSTED' &&
      existing.transaction.rawFingerprint !== transaction.rawFingerprint
    ) {
      const reclassified = classifyTransfer({
        transaction,
        allTransactions: input.allTransactions,
        config,
        ynabAccounts: input.ynabAccounts,
      });
      if (
        reclassified.kind === 'transfer' &&
        (await ledger.retryQuarantine(namespace, identity, existing.reason ?? ''))
      ) {
        existing = { ...existing, state: 'retry_wait', reason: undefined };
      }
    }
    if (transaction.status === 'PENDING') {
      input.visiblePendingIdentities.set(identity.key, identity);
    }
    const unchanged = existing?.transaction.rawFingerprint === transaction.rawFingerprint;
    const pendingPromotion =
      existing?.transaction.status === 'PENDING' && transaction.status === 'POSTED';
    const terminal = existing ? isAutomaticProcessingTerminal(existing.state) : false;
    // A new deployment may add a safer pending-correlation index. Lazily
    // upgrade every still-visible pending row so no table scan or destructive
    // migration is required, regardless of its current processing state.
    if (unchanged && transaction.status === 'PENDING' && existing) {
      await ledger.ensurePendingMatchIndexed(existing);
    }
    if (
      config.mode === 'live' &&
      transaction.status === 'POSTED' &&
      existing?.state === 'remotely_confirmed' &&
      existing.replacementSettlementPending &&
      !pendingPromotion
    ) {
      return this.settlePending(namespace, existing, transaction, config.mode);
    }
    if (
      config.mode === 'live' &&
      transaction.status === 'POSTED' &&
      existing?.state === 'user_deleted' &&
      existing.intent?.kind === 'transaction' &&
      existing.intent.cleared === 'uncleared'
    ) {
      const intent = existing.intent;
      // On later polls only a mirrored survivor justifies another provider
      // lookup. Never issue a create, even when a real deletion stays unmatched.
      const hints = pendingPromotion
        ? undefined
        : await ledger.findUnlinkedYnabTransactions({
            namespace,
            accountId: intent.ynabAccountId,
            amount: intent.amount,
            fromDate: '0001-01-01',
            toDate: '9999-12-31',
          });
      if (
        !hints ||
        hints.some(
          (row) => row.id !== existing.ynabTransactionId && row.importId === intent.importId,
        )
      ) {
        const replacement = await this.recoverReplacement(existing, transaction);
        if (replacement) {
          const result = await this.settlePending(namespace, replacement, transaction, config.mode);
          if (pendingPromotion) await ledger.observe({ ...replacement, transaction });
          return result;
        }
      }
    }
    if (unchanged && terminal && !pendingPromotion) {
      return { created: 0, mutations: 0, attention: 0 };
    }
    const observed: LedgerRecord = {
      namespace,
      identity,
      transaction,
      state: transaction.status === 'PENDING' ? 'observed_pending' : 'observed_posted',
      version: existing?.version ?? 0,
    };
    // A PENDING -> POSTED source revision is not proof that the linked YNAB row
    // was settled. Persist that revision only after the corresponding remote or
    // local terminal effect succeeds, otherwise a retry would see POSTED and
    // incorrectly skip the still-uncleared YNAB transaction.
    if (!unchanged && !pendingPromotion) await ledger.observe(observed);
    let promotionPersisted = !pendingPromotion;
    const finishPendingPromotion = async <T>(result: T): Promise<T> => {
      if (!promotionPersisted) {
        await ledger.observe(observed);
        promotionPersisted = true;
      }
      return result;
    };
    // Once a live mutation intent exists, it is the only payload that may be
    // retried for this source. Provider descriptions/dates can drift and a
    // transfer counterpart can disappear between attempts; neither is evidence
    // that an unknown YNAB outcome should be replanned. Re-submit the immutable
    // import ID first and let YNAB's duplicate-import recovery prove the result.
    // Shadow intents have never been sent remotely, so they still flow through
    // legacy adoption while n8n remains the writer.
    if (config.mode === 'live' && existing?.state === 'intent_persisted' && existing.intent) {
      const response = await this.dependencies.ynab.create(existing.intent);
      await ledger.completeIntent(
        namespace,
        identity,
        response.transactionId,
        response.counterpartId,
        response.matchedTransactionId,
      );
      if (!pendingPromotion) {
        return finishPendingPromotion({
          created: response.adoptedExisting ? 0 : 1,
          mutations: 1,
          attention: 0,
        });
      }
      const settled = await this.settlePending(
        namespace,
        {
          ...existing,
          state: 'remotely_confirmed',
          ynabTransactionId: response.transactionId,
          ...(response.counterpartId ? { ynabCounterpartId: response.counterpartId } : {}),
          ...(response.matchedTransactionId
            ? { ynabMatchedTransactionId: response.matchedTransactionId }
            : {}),
        },
        transaction,
        config.mode,
      );
      return finishPendingPromotion({
        ...settled,
        created: response.adoptedExisting ? 0 : 1,
        mutations: settled.mutations + 1,
      });
    }
    if (transaction.status === 'PENDING' && !eligibility.eligible) {
      await ledger.observePending({
        namespace,
        accountId: transaction.accountId,
        fingerprint: transaction.rawFingerprint,
        observedAt: transaction.observedAt,
      });
      return { created: 0, mutations: 0, attention: 0 };
    }
    const linkedCreditPromotion =
      terminal &&
      pendingPromotion &&
      existing?.state === 'suppressed' &&
      !existing.ynabTransactionId;
    if (
      terminal &&
      pendingPromotion &&
      existing?.state !== 'user_deleted' &&
      existing?.ynabTransactionId
    ) {
      const settled = await this.settlePending(namespace, existing, transaction, config.mode);
      return finishPendingPromotion(settled);
    }
    // Retain changed provider revisions for audit, but never rewrite a completed/user-owned row.
    if (terminal && !linkedCreditPromotion) {
      return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
    }
    if (!eligibility.eligible) {
      // Oversized rows remain mutation-blocked, but may still safely adopt one
      // exact pre-existing YNAB row. This avoids leaving an already-reconciled
      // bank transaction invisible simply because it exceeds the write ceiling.
      if (transaction.status === 'POSTED') {
        const legacyOnlyIntent = createTransactionIntent({
          source: transaction,
          identity,
          account,
        });
        const legacy = selectLegacyMatch(
          legacyOnlyIntent,
          await ledger.findUnlinkedYnabTransactions({
            namespace,
            accountId: legacyOnlyIntent.ynabAccountId,
            amount: legacyOnlyIntent.amount,
            fromDate: legacyOnlyIntent.date.subtract({ days: 10 }).toString(),
            toDate: legacyOnlyIntent.date.add({ days: 10 }).toString(),
          }),
        );
        if (legacy.kind === 'unique') {
          await ledger.adoptLegacy(namespace, identity, legacy.candidate);
          this.dependencies.metrics.increment('LegacyAdopted');
          return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
        }
      }
      const attended = await this.attend(
        namespace,
        transaction,
        eligibility.reason ?? 'Ineligible source',
      );
      return finishPendingPromotion(attended);
    }
    if (pendingPromotion && existing?.state === 'intent_persisted' && existing.intent) {
      if (config.mode === 'shadow') {
        return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
      }
      const response = await this.dependencies.ynab.create(existing.intent);
      await ledger.completeIntent(
        namespace,
        identity,
        response.transactionId,
        response.counterpartId,
        response.matchedTransactionId,
      );
      const settled = await this.settlePending(
        namespace,
        {
          ...existing,
          state: 'remotely_confirmed',
          ynabTransactionId: response.transactionId,
          ...(response.counterpartId ? { ynabCounterpartId: response.counterpartId } : {}),
        },
        transaction,
        config.mode,
      );
      return finishPendingPromotion({
        ...settled,
        created: response.adoptedExisting ? 0 : 1,
        mutations: settled.mutations + 1,
      });
    }
    const transfer = classifyTransfer({
      transaction,
      allTransactions: input.allTransactions,
      config,
      ynabAccounts: input.ynabAccounts,
    });
    if (transfer.kind === 'hold_debit') {
      if (existing?.state !== 'held_debit') {
        await ledger.markState(namespace, identity, 'held_debit');
      }
      return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
    }
    if (transfer.kind === 'hold_credit') {
      // An identifier-less debit may have already claimed this stable credit as
      // its durable transfer anchor in the same (or an earlier) poll. Preserve
      // that intent regardless of account iteration order.
      if (existing?.state === 'intent_persisted') {
        return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
      }
      if (transaction.status === 'PENDING') {
        if (existing?.state !== 'held_credit') {
          await ledger.markState(namespace, identity, 'held_credit');
        }
        return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
      }
      if (transfer.canonicalDebit) {
        const canonicalResolution = await this.resolveIdentity(
          namespace,
          transfer.canonicalDebit,
          input.allTransactions,
        );
        const canonical =
          typeof canonicalResolution === 'string' ? undefined : canonicalResolution.existing;
        if (
          canonical?.state === 'remotely_confirmed' ||
          canonical?.state === 'adopted_legacy' ||
          canonical?.state === 'baselined'
        ) {
          if (pendingPromotion && existing && canonical.ynabCounterpartId) {
            const settled = await this.settlePending(
              namespace,
              { ...existing, ynabTransactionId: canonical.ynabCounterpartId },
              transaction,
              config.mode,
            );
            if (!settled.deleted) await ledger.markState(namespace, identity, 'suppressed');
            return finishPendingPromotion(settled);
          }
          await ledger.markState(namespace, identity, 'suppressed');
          return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
        }
      }
      if (
        existing?.state === 'held_credit' &&
        clock.now().since(existing.transaction.observedAt).total({ unit: 'hours' }) >= 24
      ) {
        this.dependencies.metrics.increment('PersistentHeldCredit');
      }
      if (existing?.state !== 'held_credit') {
        await ledger.markState(namespace, identity, 'held_credit');
      }
      return finishPendingPromotion({ created: 0, mutations: 0, attention: 0 });
    }
    if (transfer.kind === 'ambiguous') {
      const attended = await this.attend(namespace, transaction, transfer.reason);
      return finishPendingPromotion(attended);
    }
    const advice =
      transfer.kind === 'not_transfer'
        ? await this.dependencies.advisor.advise(transaction, {
            namespace,
            ynabAccountId: account.ynabAccountId,
            importId: identity.importId,
            ...(config.defaultInflowPayeeName
              ? { defaultInflowPayeeName: config.defaultInflowPayeeName }
              : {}),
          })
        : undefined;
    const preliminaryIntent =
      transfer.kind === 'transfer'
        ? createTransferIntent({
            source: transaction,
            identity,
            sourceAccount: account,
            transferPayeeId: transfer.transferPayeeId,
            ...(transfer.categoryId ? { categoryId: transfer.categoryId } : {}),
            ...(transfer.counterpartCategoryId
              ? { counterpartCategoryId: transfer.counterpartCategoryId }
              : {}),
          })
        : createTransactionIntent({
            source: transaction,
            identity,
            account,
            ...advice,
          });
    const legacyWindowStart = preliminaryIntent.date.subtract({ days: 10 }).toString();
    const legacyWindowEnd = preliminaryIntent.date.add({ days: 10 }).toString();
    const legacyMatch = selectLegacyMatch(
      preliminaryIntent,
      await ledger.findUnlinkedYnabTransactions({
        namespace,
        accountId: preliminaryIntent.ynabAccountId,
        amount: preliminaryIntent.amount,
        fromDate: legacyWindowStart,
        toDate: legacyWindowEnd,
      }),
    );
    if (legacyMatch.kind === 'ambiguous') {
      return this.attend(
        namespace,
        transaction,
        `Multiple equally close YNAB rows could represent this source (${legacyMatch.candidateIds.length})`,
      );
    }
    if (legacyMatch.kind === 'unique') {
      let legacyClearedMutation = 0;
      let legacyDeleted = false;
      if (
        config.mode === 'live' &&
        transaction.status === 'POSTED' &&
        legacyMatch.candidate.cleared === 'uncleared'
      ) {
        // Clear a uniquely adopted manual/scheduled row without changing any
        // user-owned fields. Using the posted source date for both date inputs
        // deliberately disables YNAB date movement when the user chose another
        // date. The idempotent PATCH happens before the terminal adoption so a
        // transient failure or lost response is safely retried.
        const result = await this.dependencies.ynab.settlePending({
          transactionId: legacyMatch.candidate.id,
          expectedPendingDate: transaction.transactionDate.toString(),
          postedDate: transaction.transactionDate.toString(),
        });
        legacyClearedMutation = Number(result === 'updated');
        legacyDeleted = result === 'deleted';
        if (result === 'updated') this.dependencies.metrics.increment('LegacyPostedCleared');
      }
      await ledger.adoptLegacy(namespace, identity, legacyMatch.candidate);
      if (legacyDeleted) await ledger.markState(namespace, identity, 'user_deleted');
      this.dependencies.metrics.increment('LegacyAdopted');
      return finishPendingPromotion({
        created: 0,
        mutations: legacyClearedMutation,
        attention: 0,
      });
    }
    const suggestion = await this.suggestUnknownMerchant(
      config,
      namespace,
      identity,
      transaction,
      advice,
      input.aiBudget,
    );
    const merchantTokens = redactMerchantForAi(transaction.description);
    const candidates =
      suggestion && merchantTokens
        ? await this.dependencies.ledger.getYnabSuggestionCandidates(namespace)
        : undefined;
    const resolvedSuggestion =
      transfer.kind === 'not_transfer' && suggestion && merchantTokens && candidates
        ? resolveMerchantSuggestion({ merchantTokens, suggestion, ...candidates })
        : undefined;
    if (suggestion) {
      this.dependencies.logger.info('Merchant suggestion evaluated', {
        inputHash: suggestion.inputHash,
        accepted: Boolean(resolvedSuggestion),
        payeeResolution: resolvedSuggestion?.payeeId
          ? 'existing'
          : resolvedSuggestion?.payeeName
            ? 'canonical_name'
            : 'rejected',
        categoryApplied: Boolean(resolvedSuggestion?.categoryId),
        confidence: suggestion.confidence,
      });
    }
    const effectiveAdvice = resolvedSuggestion
      ? {
          ...resolvedSuggestion,
          // A unique active payee was already established by deterministic
          // evidence. AI may fill its missing category, but cannot replace it.
          ...(advice?.payeeId ? { payeeId: advice.payeeId, payeeName: undefined } : {}),
          ...(resolvedSuggestion.categoryId
            ? { categoryId: resolvedSuggestion.categoryId }
            : {
                categoryId: null,
                requiresAttention: true,
                attentionReason: 'AI identified the payee but category requires review',
              }),
        }
      : advice;
    if (resolvedSuggestion) {
      this.dependencies.metrics.increment('AiSuggestionApplied');
      if (config.mode === 'live' && transaction.description) {
        await ledger.putPayeeMapping({
          accountId: account.ynabAccountId,
          normalizedDescription: normalizeDescription(transaction.description),
          ...(resolvedSuggestion.payeeId ? { payeeId: resolvedSuggestion.payeeId } : {}),
          ...(resolvedSuggestion.payeeName ? { payeeName: resolvedSuggestion.payeeName } : {}),
          ...(resolvedSuggestion.categoryId ? { categoryId: resolvedSuggestion.categoryId } : {}),
          approved: true,
          origin: 'ai',
        });
      }
    }
    const intent =
      transfer.kind === 'transfer'
        ? preliminaryIntent
        : createTransactionIntent({
            source: transaction,
            identity,
            account,
            ...effectiveAdvice,
          });
    const classificationAttention = effectiveAdvice?.requiresAttention
      ? await ledger.recordClassificationAttention(namespace, identity, {
          sourceKey: identity.key,
          code: 'MAPPING_REQUIRED',
          reason: effectiveAdvice.attentionReason ?? 'Classification review required',
          createdAt: clock.now(),
        })
      : false;
    let claimed: LedgerRecord;
    if (existing?.state === 'intent_persisted' && existing.intent) {
      if (
        existing.intent.importId !== intent.importId ||
        existing.intent.payloadHash !== intent.payloadHash
      ) {
        return this.attend(
          namespace,
          transaction,
          'A different immutable intent already exists for this source',
        );
      }
      claimed = existing;
    } else {
      try {
        claimed = await ledger.claimIntent(namespace, identity, intent);
      } catch (error) {
        if (error instanceof IntentConflictError) {
          const attended = await this.attend(namespace, transaction, error.message);
          return finishPendingPromotion(attended);
        }
        throw error;
      }
    }
    if (claimed.state === 'remotely_confirmed')
      return finishPendingPromotion({
        created: 0,
        mutations: 0,
        attention: Number(classificationAttention),
      });
    if (config.mode === 'shadow')
      return finishPendingPromotion({
        created: 0,
        mutations: 0,
        attention: Number(classificationAttention),
      });
    if (!claimed.intent) throw new Error('Claimed ledger record has no immutable intent');
    const response = await this.dependencies.ynab.create(claimed.intent);
    await ledger.completeIntent(
      namespace,
      identity,
      response.transactionId,
      response.counterpartId,
      response.matchedTransactionId,
    );
    return finishPendingPromotion({
      created: response.adoptedExisting ? 0 : 1,
      mutations: 1,
      attention: Number(classificationAttention),
    });
  }

  private async resolveIdentity(
    namespace: string,
    transaction: BankTransaction,
    allTransactions: readonly BankTransaction[],
  ): Promise<
    | 'ambiguous'
    | 'amount_changed'
    | { identity: SourceIdentity; existing: LedgerRecord | undefined }
  > {
    const { ledger } = this.dependencies;
    // A branch field is weaker evidence than an exact provider reference. Do
    // not use it if two bank rows could claim the same pending purchase.
    const allowCardFieldMatch = () =>
      transaction.status === 'POSTED' &&
      !allTransactions.some(
        (other) =>
          other !== transaction &&
          other.transactionDate.equals(transaction.transactionDate) &&
          descriptionAgnosticPendingMatchSignature(other) ===
            descriptionAgnosticPendingMatchSignature(transaction),
      );
    if (transaction.status === 'PENDING' || !transaction.uuid?.trim()) {
      const fallback = createFallbackSourceIdentity(transaction);
      const indistinguishable = allTransactions.filter(
        (candidate) =>
          candidate.status === transaction.status &&
          (candidate.status === 'PENDING' || !candidate.uuid?.trim()) &&
          createFallbackSourceIdentity(candidate).key === fallback.key,
      );
      if (indistinguishable.length > 1) return 'ambiguous';
      const exact = await ledger.getRecord(namespace, fallback);
      if (exact) return { identity: fallback, existing: exact };
      const revised = await this.findPostedFallbackRevision(
        namespace,
        transaction,
        allTransactions,
      );
      if (revised === 'ambiguous') return 'ambiguous';
      if (revised) return { identity: revised.identity, existing: revised };
      const pending = await ledger.findPendingMatch(
        namespace,
        transaction,
        10,
        allowCardFieldMatch(),
      );
      // Amount drift is only meaningful while correlating a settled row back
      // to an earlier pending observation. A new pending purchase at the same
      // merchant can legitimately have a different amount. Treating that as a
      // revision silently drops repeat visits, because the new fallback
      // identity is never observed or written to YNAB.
      if (pending === 'amount_changed' && transaction.status === 'PENDING') {
        return { identity: fallback, existing: undefined };
      }
      if (
        pending === 'ambiguous' &&
        transaction.status === 'PENDING' &&
        hasDistinctConcurrentPendingRows(transaction, allTransactions, 10)
      ) {
        return { identity: fallback, existing: undefined };
      }
      if (pending === 'ambiguous' || pending === 'amount_changed') return pending;
      if (pending) {
        return { identity: pending, existing: await ledger.getRecord(namespace, pending) };
      }
      return { identity: fallback, existing: undefined };
    }

    const primary = createSourceIdentity(transaction.accountId, transaction.uuid);
    const primaryRecord = await ledger.getRecord(namespace, primary);
    if (primaryRecord) return { identity: primary, existing: primaryRecord };
    if (transaction.status === 'POSTED') {
      // Investec sometimes publishes a settled row without its UUID, then adds
      // the UUID on a later overlapping poll. The prior fallback record is the
      // same bank event and already owns its YNAB import ID. Prefer it before
      // considering a new primary identity, otherwise the UUID enrichment
      // creates a second visible transaction or transfer pair.
      const fallback = createFallbackSourceIdentity(transaction);
      const fallbackRecord = await ledger.getRecord(namespace, fallback);
      if (
        fallbackRecord?.transaction.status === 'POSTED' &&
        !fallbackRecord.transaction.uuid?.trim()
      ) {
        return { identity: fallback, existing: fallbackRecord };
      }
      const revised = await this.findPostedFallbackRevision(
        namespace,
        transaction,
        allTransactions,
      );
      if (revised === 'ambiguous') return 'ambiguous';
      if (revised) return { identity: revised.identity, existing: revised };
      const pending = await ledger.findPendingMatch(
        namespace,
        transaction,
        10,
        allowCardFieldMatch(),
      );
      if (pending === 'ambiguous' || pending === 'amount_changed') return pending;
      if (pending) {
        return { identity: pending, existing: await ledger.getRecord(namespace, pending) };
      }
    }
    return { identity: primary, existing: undefined };
  }

  /**
   * Investec can enrich an identifier-less settled record after its first
   * observation. The financial tuple narrows candidates; one descriptor must
   * still contain the other, and concurrently visible rows are never merged.
   */
  private async findPostedFallbackRevision(
    namespace: string,
    transaction: BankTransaction,
    allTransactions: readonly BankTransaction[],
  ): Promise<LedgerRecord | 'ambiguous' | undefined> {
    if (transaction.status !== 'POSTED') return undefined;
    const currentFingerprints = new Set(
      allTransactions.map((candidate) => candidate.rawFingerprint),
    );
    const candidates = await this.dependencies.ledger.findPostedFallbackCandidates(
      namespace,
      transaction,
      1,
    );
    const evidenced = candidates.filter((candidate) =>
      hasPostedFallbackRevisionEvidence(candidate.transaction, transaction),
    );
    if (evidenced.length === 0) return undefined;
    if (
      evidenced.length !== 1 ||
      currentFingerprints.has(evidenced[0]!.transaction.rawFingerprint)
    ) {
      return 'ambiguous';
    }
    return evidenced[0];
  }

  private async recoverReplacement(
    existing: LedgerRecord,
    posted: BankTransaction,
  ): Promise<LedgerRecord | undefined> {
    const { intent } = existing;
    if (
      !existing.ynabTransactionId ||
      existing.ynabCounterpartId ||
      intent?.kind !== 'transaction' ||
      intent.cleared !== 'uncleared' ||
      intent.importId !== existing.identity.importId ||
      posted.status !== 'POSTED' ||
      intent.amount !== signedMilliunits(posted.direction, posted.amount)
    )
      return;
    const candidate = await this.dependencies.ynab.findByImportId(
      intent.ynabAccountId,
      intent.importId,
      '2000-01-01',
    );
    if (!candidate || candidate.deleted || candidate.id === existing.ynabTransactionId) return;
    if (
      candidate.accountId !== intent.ynabAccountId ||
      candidate.importId !== intent.importId ||
      candidate.amount !== intent.amount ||
      candidate.transferTransactionId
    ) {
      throw new SourceInvariantError('Surviving YNAB row differs from the pending import');
    }
    await this.dependencies.ledger.claimReplacement(existing, candidate);
    return {
      ...existing,
      state: 'remotely_confirmed',
      replacesYnabTransactionId: existing.ynabTransactionId,
      ynabTransactionId: candidate.id,
      replacementSettlementPending: true,
    };
  }

  private async settlePending(
    namespace: string,
    existing: LedgerRecord,
    posted: BankTransaction,
    mode: SyncConfig['mode'],
  ): Promise<{ created: number; mutations: number; attention: number; deleted?: boolean }> {
    if (mode === 'shadow') return { created: 0, mutations: 0, attention: 0 };
    if (!existing.ynabTransactionId) {
      return this.attend(namespace, posted, 'Pending source has no linked YNAB transaction');
    }
    const result = await this.dependencies.ynab.settlePending({
      transactionId: existing.ynabTransactionId,
      expectedPendingDate: (
        existing.intent?.date ?? existing.transaction.transactionDate
      ).toString(),
      postedDate: posted.transactionDate.toString(),
      ...(existing.replacesYnabTransactionId ? { replacementProof: existing.intent } : {}),
    });
    if (result === 'deleted') {
      if (!existing.replacementSettlementPending && existing.state === 'remotely_confirmed') {
        const replacement = await this.recoverReplacement(existing, posted);
        if (replacement) return this.settlePending(namespace, replacement, posted, mode);
      }
      await this.dependencies.ledger.markState(namespace, existing.identity, 'user_deleted');
    }
    if (existing.replacementSettlementPending)
      await this.dependencies.ledger.finishReplacement(existing);
    if (result === 'updated') this.dependencies.metrics.increment('PendingSettled');
    if (result === 'preserved_reconciled') {
      this.dependencies.metrics.increment('ReconciledPreserved');
    }
    return {
      created: 0,
      mutations: Number(result === 'updated'),
      attention: 0,
      ...(result === 'deleted' ? { deleted: true } : {}),
    };
  }

  private async suggestUnknownMerchant(
    config: SyncConfig,
    namespace: string,
    identity: ReturnType<typeof createSourceIdentity>,
    transaction: BankTransaction,
    advice: Awaited<ReturnType<PayeeCategoryAdvisorPort['advise']>> | undefined,
    budget: AiRunBudget,
  ): Promise<MerchantSuggestion | undefined> {
    const advisor = this.dependencies.suggestionAdvisor;
    const policy = config.aiSuggestions;
    const merchantTokens = redactMerchantForAi(transaction.description);
    if (
      !advisor ||
      !policy.enabled ||
      !advice?.requiresAttention ||
      (advice.payeeId && advice.categoryId) ||
      !merchantTokens
    ) {
      return;
    }
    const effectiveModel = policy.webSearchEnabled
      ? (policy.webSearchModel ?? 'gpt-6-luna')
      : policy.model;
    const inputHash = merchantSuggestionInputHash(
      merchantTokens,
      effectiveModel,
      policy.webSearchEnabled ? policy.webSearchContext : 'disabled',
      `${accountMappingFor(config, transaction.accountId)?.ynabAccountId ?? 'unmapped'}\0${transaction.direction}`,
    );
    try {
      const cached = await this.dependencies.ledger.getAiSuggestion(namespace, inputHash);
      if (cached) return cached;
      if (budget.remaining <= 0) {
        this.dependencies.metrics.increment('AiRunCapReached');
        return;
      }
      if (budget.deadlineAtEpochMs - Date.now() < AI_MINIMUM_REQUEST_MS) {
        this.dependencies.metrics.increment('AiDeadlineExhausted');
        return;
      }
      budget.remaining -= 1;
      const candidates = await this.dependencies.ledger.getYnabSuggestionCandidates(namespace);
      const estimatedMicrousd = policy.webSearchEnabled
        ? { low: 15_000, medium: 25_000, high: 40_000 }[policy.webSearchContext]
        : 1_000;
      const maximumMicrousd = Math.floor(policy.maxMonthlyUsd * 1_000_000);
      const month = this.dependencies.clock
        .now()
        .toZonedDateTimeISO('UTC')
        .toPlainDate()
        .toString()
        .slice(0, 7);
      if (
        !(await this.dependencies.ledger.reserveAiSpend({
          // Spend is tenant/month scoped, never deployment-epoch scoped. A
          // shadow/live rollout must not silently reset the monthly ceiling.
          namespace: `AI#${config.tenantId}`,
          month,
          estimatedMicrousd,
          maximumMicrousd,
        }))
      ) {
        this.dependencies.metrics.increment('AiBudgetExhausted');
        return;
      }
      const availableRequestMs = budget.deadlineAtEpochMs - Date.now();
      if (availableRequestMs < AI_MINIMUM_REQUEST_MS) {
        this.dependencies.metrics.increment('AiDeadlineExhausted');
        return;
      }
      const suggestion = await advisor.suggest({
        inputHash,
        merchantTokens,
        payees: candidates.payees,
        categories: candidates.categories,
        model: effectiveModel,
        webSearchEnabled: policy.webSearchEnabled,
        webSearchContext: policy.webSearchContext,
        maxInputTokens: policy.maxInputTokens,
        maxOutputTokens: policy.maxOutputTokens,
        timeoutMs: Math.min(AI_REQUEST_TIMEOUT_MS, availableRequestMs),
      });
      await this.dependencies.ledger.putAiSuggestion(namespace, identity, suggestion);
      this.dependencies.metrics.increment('AiSuggestionCreated');
      return suggestion;
    } catch (error) {
      this.dependencies.metrics.increment('AiSuggestionFailed');
      if (error instanceof SyncError && error.providerCode === 'credit_balance_exhausted') {
        this.dependencies.metrics.increment('AiCreditsExhausted');
      }
      this.dependencies.logger.warn('Optional merchant suggestion failed', {
        inputHash,
        errorType: error instanceof Error ? error.name : 'unknown',
        ...(error instanceof SyncError
          ? { errorCode: error.code, providerCode: error.providerCode }
          : {}),
      });
      return undefined;
    }
  }

  private async attend(
    namespace: string,
    transaction: BankTransaction,
    reason: string,
  ): Promise<{ created: 0; mutations: 0; attention: number }> {
    const identity = identityFor(transaction);
    const item: AttentionItem = {
      sourceKey: identity.key,
      code: 'INVARIANT',
      reason,
      createdAt: this.dependencies.clock.now(),
    };
    const created = await this.dependencies.ledger.quarantine(namespace, identity, item);
    return { created: 0, mutations: 0, attention: Number(created) };
  }

  private async attendSourceInvariant(
    namespace: string,
    transaction: BankTransaction,
    reason: string,
  ): Promise<{ created: 0; mutations: 0; attention: number }> {
    const identity = identityFor(transaction);
    const existing = await this.dependencies.ledger.getRecord(namespace, identity);
    if (existing?.state === 'quarantined') return this.attend(namespace, transaction, reason);
    if (existing && !isAutomaticProcessingTerminal(existing.state)) {
      return this.attend(namespace, transaction, reason);
    }
    // Completed/user-owned aggregates are immutable. Record the new conflict
    // independently so it remains actionable without demoting their state.
    const created = await this.dependencies.ledger.recordUnidentifiedAttention({
      namespace,
      accountId: transaction.accountId,
      fingerprint: `${identity.importId}:source-invariant`,
      item: {
        sourceKey: identity.key,
        code: 'INVARIANT',
        reason,
        createdAt: this.dependencies.clock.now(),
      },
    });
    return { created: 0, mutations: 0, attention: Number(created) };
  }

  private async attendTransactionError(
    namespace: string,
    transaction: BankTransaction,
    allTransactions: readonly BankTransaction[],
    error: SyncError,
  ): Promise<{ created: 0; mutations: 0; attention: number }> {
    const resolved = await this.resolveIdentity(namespace, transaction, allTransactions);
    const identity = typeof resolved === 'string' ? identityFor(transaction) : resolved.identity;
    const existing = await this.dependencies.ledger.getRecord(namespace, identity);
    const item: AttentionItem = {
      sourceKey: identity.key,
      code: error.code,
      reason: error.message,
      createdAt: this.dependencies.clock.now(),
    };
    if (existing && !isAutomaticProcessingTerminal(existing.state)) {
      const created = await this.dependencies.ledger.quarantine(namespace, identity, item);
      return { created: 0, mutations: 0, attention: Number(created) };
    }
    const created = await this.dependencies.ledger.recordUnidentifiedAttention({
      namespace,
      accountId: transaction.accountId,
      fingerprint: `${identity.importId}:${error.code}:${error.operation}`,
      item,
    });
    return { created: 0, mutations: 0, attention: Number(created) };
  }
}

function isTransactionLocalError(error: unknown): error is SyncError {
  return (
    error instanceof SyncError &&
    !error.retryable &&
    ['CONFLICT', 'MAPPING_REQUIRED', 'AMBIGUOUS_TRANSFER', 'INVARIANT'].includes(error.code)
  );
}

function compareProcessingOrder(left: BankTransaction, right: BankTransaction): number {
  const direction = Number(left.direction === 'CREDIT') - Number(right.direction === 'CREDIT');
  if (direction !== 0) return direction;
  const status = Number(left.status !== 'PENDING') - Number(right.status !== 'PENDING');
  if (status !== 0) return status;
  return (
    Temporal.PlainDate.compare(left.transactionDate, right.transactionDate) ||
    left.accountId.localeCompare(right.accountId) ||
    (left.postedOrder ?? Number.MAX_SAFE_INTEGER) -
      (right.postedOrder ?? Number.MAX_SAFE_INTEGER) ||
    (left.uuid ?? left.rawFingerprint).localeCompare(right.uuid ?? right.rawFingerprint)
  );
}

/**
 * Two separately visible pending rows are affirmative evidence that the bank
 * observed two purchases, even when their financial invariants are identical.
 * This permits both durable identities; it never authorizes merging either row.
 */
function hasDistinctConcurrentPendingRows(
  transaction: BankTransaction,
  allTransactions: readonly BankTransaction[],
  maximumDays: number,
): boolean {
  const signature = descriptionAgnosticPendingMatchSignature(transaction);
  const identities = new Set<string>();
  for (const candidate of allTransactions) {
    if (
      candidate.status !== 'PENDING' ||
      descriptionAgnosticPendingMatchSignature(candidate) !== signature
    ) {
      continue;
    }
    const distance = Math.abs(
      candidate.transactionDate.until(transaction.transactionDate, { largestUnit: 'day' }).days,
    );
    if (distance <= maximumDays) identities.add(createFallbackSourceIdentity(candidate).key);
  }
  return identities.size > 1;
}

function eligibilityPolicy(config: SyncConfig, expectedCurrency: string) {
  return {
    pendingPolicy: config.pendingPolicy,
    maxTransactionMilliunits: config.maxTransactionMilliunits,
    expectedCurrency,
  };
}

function identityFor(transaction: BankTransaction): SourceIdentity {
  return transaction.uuid?.trim()
    ? createSourceIdentity(transaction.accountId, transaction.uuid)
    : createFallbackSourceIdentity(transaction);
}

function hasPostedFallbackRevisionEvidence(
  earlier: BankTransaction,
  later: BankTransaction,
): boolean {
  const earlierReference = normalizeDescription(earlier.reference ?? '');
  const laterReference = normalizeDescription(later.reference ?? '');
  if (
    earlierReference.length >= 6 &&
    laterReference.length >= 6 &&
    earlierReference === laterReference
  ) {
    return true;
  }
  const earlierDescription = normalizeDescription(earlier.description ?? '');
  const laterDescription = normalizeDescription(later.description ?? '');
  const [shorter, longer] =
    earlierDescription.length <= laterDescription.length
      ? [earlierDescription, laterDescription]
      : [laterDescription, earlierDescription];
  return shorter.length >= 12 && longer.includes(shorter);
}

function isTransferAmbiguityReason(reason: string | undefined): boolean {
  return (
    reason === 'Multiple transfer credit candidates' ||
    reason === 'Multiple transfer debit candidates for credit'
  );
}

function operationalNamespace(config: SyncConfig): string {
  const phase =
    config.mode === 'live' || config.deploymentEpoch.startsWith('live-') ? 'LIVE' : 'SHADOW';
  return `${phase}#${config.deploymentEpoch}`;
}
