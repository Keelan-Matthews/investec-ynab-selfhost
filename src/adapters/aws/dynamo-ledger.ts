import { createHash } from 'node:crypto';

import {
  ConditionalCheckFailedException,
  DynamoDBClient,
  TransactionCanceledException,
} from '@aws-sdk/client-dynamodb';
import {
  BatchWriteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  type QueryCommandOutput,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { Temporal } from '@js-temporal/polyfill';

import type {
  BankDirection,
  LedgerRecord,
  MutationIntent,
  SourceIdentity,
  SyncState,
} from '../../domain/types.js';
import {
  descriptionAgnosticPendingMatchSignature,
  fallbackMatchSignature,
  hasCardDescriptorFieldEvidence,
  hasMerchantRootMatchEvidence,
  hasPositivePendingMatchEvidence,
  pendingPositiveEvidenceSignatures,
  relaxedPendingMatchSignature,
} from '../../domain/identity.js';
import {
  merchantAliasMatches,
  merchantConsensusAliasSpecificity,
  normalizeDescription,
} from '../../domain/merchant.js';
import { allowedPriorStates } from '../../domain/state-machine.js';
import { IntentConflictError, SourceInvariantError } from '../../ports/ledger.js';
import type {
  AttentionSummary,
  HistoricalCategoryEvidence,
  LearnedClassification,
  LearnedPayeeCategory,
  LedgerPort,
  OperationalReport,
  PayeeMapping,
  RunSummary,
} from '../../ports/ledger.js';
import type { YnabDelta, YnabTransaction } from '../../ports/ynab.js';
import type { YnabAccount } from '../../ports/ynab.js';
import type { AttentionItem } from '../../domain/types.js';
import type { MerchantSuggestion, SuggestionCandidate } from '../../ports/ai-suggestion.js';
import type { WeeklyReconciliationReport } from '../../ports/reconciliation.js';

type Stored = Record<string, unknown>;

interface PendingMatchCandidate {
  readonly identity: SourceIdentity;
  readonly transaction: LedgerRecord['transaction'];
  readonly distance: number;
  readonly isPending: boolean;
  readonly isSamePostedRevision: boolean;
}

export class DynamoLedger implements LedgerPort {
  private readonly client: DynamoDBDocumentClient;
  private readonly pendingMatchIndexCache = new Set<string>();

  constructor(
    private readonly tableName: string,
    client = new DynamoDBClient({}),
  ) {
    this.client = DynamoDBDocumentClient.from(client, {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  async acquireRunLease(
    namespace: string,
    owner: string,
    until: Temporal.Instant,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${namespace}#CTRL`, SK: 'LEASE' },
          UpdateExpression: 'SET #owner = :owner, #expiresAt = :expiresAt',
          ConditionExpression:
            'attribute_not_exists(#owner) OR #owner = :owner OR #expiresAt < :now',
          ExpressionAttributeNames: { '#owner': 'owner', '#expiresAt': 'expiresAt' },
          ExpressionAttributeValues: {
            ':owner': owner,
            ':expiresAt': until.toString(),
            ':now': Temporal.Now.instant().toString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async releaseRunLease(namespace: string, owner: string): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${namespace}#CTRL`, SK: 'LEASE' },
          UpdateExpression: 'REMOVE #owner SET #expiresAt = :expired',
          ConditionExpression: '#owner = :owner',
          ExpressionAttributeNames: { '#owner': 'owner', '#expiresAt': 'expiresAt' },
          ExpressionAttributeValues: { ':owner': owner, ':expired': '1970-01-01T00:00:00Z' },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  async getRecord(namespace: string, identity: SourceIdentity): Promise<LedgerRecord | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: key(namespace, identity),
        ConsistentRead: true,
      }),
    );
    return result.Item ? decodeRecord(result.Item) : undefined;
  }

  async observe(record: LedgerRecord): Promise<void> {
    const item = encodeRecord(record);
    if (record.transaction.postedOrder && record.transaction.status === 'POSTED') {
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              PK: `NS#${record.namespace}#POSTORDER#${record.transaction.accountId}`,
              SK: String(record.transaction.postedOrder).padStart(20, '0'),
              sourceKey: record.identity.key,
            },
            ConditionExpression: 'attribute_not_exists(PK) OR sourceKey = :sourceKey',
            ExpressionAttributeValues: { ':sourceKey': record.identity.key },
          }),
        );
      } catch (error) {
        if (error instanceof ConditionalCheckFailedException) {
          throw new SourceInvariantError('Two source UUIDs claim the same account postedOrder');
        }
        throw error;
      }
    }
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: item,
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
      const current = await this.getRecord(record.namespace, record.identity);
      if (!current) throw error;
      const postedOrderChanged =
        Boolean(current.transaction.postedOrder) &&
        Boolean(record.transaction.postedOrder) &&
        current.transaction.postedOrder !== record.transaction.postedOrder;
      if (
        current.transaction.amount !== record.transaction.amount ||
        current.transaction.direction !== record.transaction.direction ||
        current.transaction.accountId !== record.transaction.accountId ||
        postedOrderChanged
      ) {
        throw new SourceInvariantError(
          'Source identity changed immutable account, amount, direction, or posted order',
        );
      }
      try {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              PK: key(record.namespace, record.identity).PK,
              SK: `REV#${record.transaction.rawFingerprint}`,
              transaction: encodeRecord(record).transaction,
              observedAt: record.transaction.observedAt.toString(),
            },
            ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
          }),
        );
      } catch (revisionError) {
        if (!(revisionError instanceof ConditionalCheckFailedException)) throw revisionError;
      }
      if (
        current.transaction.status === 'PENDING' &&
        (record.transaction.status === 'PENDING' || record.transaction.status === 'POSTED')
      ) {
        await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: key(record.namespace, record.identity),
            UpdateExpression: 'SET #transaction = :transaction, #version = #version + :one',
            ConditionExpression: '#transaction.#status = :pending',
            ExpressionAttributeNames: {
              '#transaction': 'transaction',
              '#status': 'status',
              '#version': 'version',
            },
            ExpressionAttributeValues: {
              ':transaction': encodeRecord(record).transaction,
              ':one': 1,
              ':pending': 'PENDING',
            },
          }),
        );
        if (record.transaction.status === 'POSTED') {
          // The equivalence proof belongs to the prior pending observation,
          // whose date and description may differ from the posted revision.
          // Replacing its aliases also removes the TTL used by older releases.
          await this.putPendingAlias(current);
        }
      }
    }
    if (record.transaction.status === 'PENDING') {
      await this.putPendingAlias(record);
    }
    if (
      record.identity.scheme === 'fallback_v1' &&
      record.transaction.status === 'POSTED' &&
      !record.transaction.uuid?.trim()
    ) {
      await this.putPostedFallbackAlias(record);
    }
  }

  async findPendingMatch(
    namespace: string,
    transaction: LedgerRecord['transaction'],
    maximumDays: number,
    allowCardFieldMatch = false,
  ): Promise<SourceIdentity | 'ambiguous' | 'amount_changed' | undefined> {
    const strictCandidates = await this.pendingCandidates(
      namespace,
      transaction,
      maximumDays,
      strictPendingMatchPartitions(namespace, transaction),
      (candidate) =>
        relaxedPendingMatchSignature(candidate) === relaxedPendingMatchSignature(transaction),
    );
    const strictResolution = resolvePendingCandidates(strictCandidates, true);
    if (strictResolution) return strictResolution;

    const evidencePartitions = pendingEvidencePartitions(namespace, transaction);
    const evidenceCandidates = await this.pendingCandidates(
      namespace,
      transaction,
      maximumDays,
      evidencePartitions,
      (candidate) =>
        candidate.amount === transaction.amount &&
        hasPositivePendingMatchEvidence(candidate, transaction),
    );
    const evidenceResolution = resolvePendingCandidates(evidenceCandidates, true);
    if (evidenceResolution) return evidenceResolution;

    const changedAmountCandidates = (
      await this.pendingCandidates(
        namespace,
        transaction,
        maximumDays,
        evidencePartitions,
        (candidate) =>
          candidate.amount !== transaction.amount &&
          hasPositivePendingMatchEvidence(candidate, transaction),
      )
    ).filter((candidate) => candidate.isPending);
    if (changedAmountCandidates.length > 0) return 'amount_changed';

    const descriptionAgnosticCandidates = await this.pendingCandidates(
      namespace,
      transaction,
      maximumDays,
      [descriptionAgnosticPendingMatchPartition(namespace, transaction)],
      (candidate) =>
        descriptionAgnosticPendingMatchSignature(candidate) ===
        descriptionAgnosticPendingMatchSignature(transaction),
    );
    const samePostedRevision = descriptionAgnosticCandidates.filter(
      (candidate) => candidate.isSamePostedRevision,
    );
    if (samePostedRevision.length > 1) return 'ambiguous';
    if (samePostedRevision[0]) return samePostedRevision[0].identity;

    const merchantRootResolution = resolvePendingCandidates(
      descriptionAgnosticCandidates.filter((candidate) =>
        hasMerchantRootMatchEvidence(candidate.transaction, transaction),
      ),
      true,
    );
    if (merchantRootResolution) return merchantRootResolution;

    const pending = descriptionAgnosticCandidates.filter((candidate) => candidate.isPending);
    if (
      allowCardFieldMatch &&
      pending.length === 1 &&
      hasCardDescriptorFieldEvidence(pending[0]!.transaction, transaction)
    )
      return pending[0]!.identity;
    if (pending.length === 0) return undefined;
    // Amount/account/date proximity without merchant or reference evidence is
    // never proof of identity, even when only one pending candidate exists.
    return 'ambiguous';
  }

  async findPostedFallbackCandidates(
    namespace: string,
    transaction: LedgerRecord['transaction'],
    maximumDays: number,
  ): Promise<readonly LedgerRecord[]> {
    if (transaction.status !== 'POSTED') return [];
    const minimum = transaction.transactionDate.subtract({ days: maximumDays }).toString();
    const maximum = transaction.transactionDate.add({ days: maximumDays }).toString();
    const aliases = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk AND SK BETWEEN :from AND :to',
        ExpressionAttributeValues: {
          ':pk': postedFallbackPartition(namespace, transaction),
          ':from': `${minimum}#`,
          ':to': `${maximum}#\uffff`,
        },
        ConsistentRead: true,
      }),
    );
    const records = await Promise.all(
      (aliases.Items ?? []).map(async (item) => {
        const identity = item.identity as SourceIdentity | undefined;
        if (!identity) return undefined;
        const record = await this.getRecord(namespace, identity);
        if (
          !record ||
          record.identity.scheme !== 'fallback_v1' ||
          record.transaction.status !== 'POSTED' ||
          record.transaction.uuid?.trim()
        ) {
          return undefined;
        }
        return record;
      }),
    );
    const unique = new Map<string, LedgerRecord>();
    for (const record of records) {
      if (record) unique.set(record.identity.key, record);
    }
    return [...unique.values()];
  }

  async ensurePendingMatchIndexed(record: LedgerRecord): Promise<void> {
    if (record.transaction.status !== 'PENDING') return;
    const evidencePartition = pendingEvidencePartitions(record.namespace, record.transaction)[0];
    const cacheAlias = pendingAliasKey(
      evidencePartition ??
        descriptionAgnosticPendingMatchPartition(record.namespace, record.transaction),
      record,
    );
    const cacheKey = `${cacheAlias.PK}\0${cacheAlias.SK}`;
    if (this.pendingMatchIndexCache.has(cacheKey)) return;
    const coarseAlias = pendingAliasKey(
      descriptionAgnosticPendingMatchPartition(record.namespace, record.transaction),
      record,
    );
    const [coarse, evidence] = await Promise.all([
      this.client.send(
        new GetCommand({ TableName: this.tableName, Key: coarseAlias, ConsistentRead: true }),
      ),
      evidencePartition
        ? this.client.send(
            new GetCommand({ TableName: this.tableName, Key: cacheAlias, ConsistentRead: true }),
          )
        : undefined,
    ]);
    if (!coarse.Item || coarse.Item.ttl !== undefined || (evidencePartition && !evidence?.Item)) {
      await this.putPendingAlias(record);
    }
    this.pendingMatchIndexCache.add(cacheKey);
  }

  private async pendingCandidates(
    namespace: string,
    transaction: LedgerRecord['transaction'],
    maximumDays: number,
    partitions: readonly string[],
    signatureMatches: (candidate: LedgerRecord['transaction']) => boolean,
  ): Promise<readonly PendingMatchCandidate[]> {
    const results = await Promise.all(
      partitions.map(async (partition) => {
        const rows: Stored[] = [];
        let cursor: QueryCommandOutput['LastEvaluatedKey'];
        do {
          const page: QueryCommandOutput = await this.client.send(
            new QueryCommand({
              TableName: this.tableName,
              KeyConditionExpression: 'PK = :pk AND SK BETWEEN :start AND :end',
              ExpressionAttributeValues: {
                ':pk': partition,
                ':start':
                  transaction.transactionDate.subtract({ days: maximumDays }).toString() + '#',
                ':end':
                  transaction.transactionDate.add({ days: maximumDays }).toString() + '#\uffff',
              },
              ConsistentRead: true,
              ExclusiveStartKey: cursor,
            }),
          );
          rows.push(...(page.Items ?? []));
          cursor = page.LastEvaluatedKey;
        } while (cursor);
        return rows;
      }),
    );
    const aliases = new Map<string, Stored>();
    for (const item of results.flat()) {
      const identityKey = readIdentityKey(item.identity);
      if (identityKey) aliases.set(identityKey, item);
    }
    const candidates = (
      await Promise.all(
        [...aliases.values()].map(async (item) => {
          const identity = item.identity as SourceIdentity | undefined;
          if (!identity) return undefined;
          const record = await this.getRecord(namespace, identity);
          if (!record) return undefined;
          if (item.ttl !== undefined) await this.makePendingAliasPermanent(item);
          const isPending = record.transaction.status === 'PENDING';
          const isSamePostedRevision =
            record.transaction.status === 'POSTED' &&
            ((Boolean(transaction.uuid?.trim()) && record.transaction.uuid === transaction.uuid) ||
              record.transaction.rawFingerprint === transaction.rawFingerprint);
          if ((!isPending && !isSamePostedRevision) || !signatureMatches(record.transaction)) {
            return undefined;
          }
          const distance = Math.abs(
            record.transaction.transactionDate.until(transaction.transactionDate, {
              largestUnit: 'day',
            }).days,
          );
          return distance <= maximumDays
            ? {
                identity,
                transaction: record.transaction,
                distance,
                isPending,
                isSamePostedRevision,
              }
            : undefined;
        }),
      )
    ).filter((candidate): candidate is PendingMatchCandidate => Boolean(candidate));
    return candidates;
  }

  private async putPendingAlias(record: LedgerRecord): Promise<void> {
    await Promise.all(
      [
        ...pendingMatchPartitions(record.namespace, record.transaction),
        ...pendingEvidencePartitions(record.namespace, record.transaction),
      ].map((partition) =>
        this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              ...pendingAliasKey(partition, record),
              identity: record.identity,
            },
          }),
        ),
      ),
    );
    const cacheAlias = pendingAliasKey(
      pendingEvidencePartitions(record.namespace, record.transaction)[0] ??
        descriptionAgnosticPendingMatchPartition(record.namespace, record.transaction),
      record,
    );
    this.pendingMatchIndexCache.add(`${cacheAlias.PK}\0${cacheAlias.SK}`);
  }

  private async putPostedFallbackAlias(record: LedgerRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...postedFallbackAliasKey(record),
          identity: record.identity,
        },
      }),
    );
  }

  private async makePendingAliasPermanent(alias: Stored): Promise<void> {
    if (typeof alias.PK !== 'string' || typeof alias.SK !== 'string') return;
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: alias.PK, SK: alias.SK },
          UpdateExpression: 'REMOVE #ttl',
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK)',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
        }),
      );
    } catch (error) {
      // DynamoDB may expire a legacy alias between the strongly-consistent
      // query and this migration. The current run can still use its snapshot.
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  async recordUnidentifiedAttention(input: {
    namespace: string;
    accountId: string;
    fingerprint: string;
    item: AttentionItem;
  }): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: `NS#${input.namespace}#UNIDENTIFIED#${sourceHash(input.accountId + '\0' + input.fingerprint)}`,
            SK: 'ATTENTION',
            accountId: input.accountId,
            fingerprint: input.fingerprint,
            reason: input.item.reason,
            GSI1PK: `NS#${input.namespace}#STATE#quarantined`,
            GSI1SK: input.item.createdAt.toString(),
          },
          // An overlap is expected to see malformed historical rows again. Keep the
          // first audit record and report it only once, rather than turning every poll
          // into a fresh alert.
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async markState(namespace: string, identity: SourceIdentity, state: SyncState): Promise<void> {
    const transition = stateTransitionCondition(state, true);
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key(namespace, identity),
        UpdateExpression: 'SET #state = :state, #gsi1pk = :gsi, #gsi1sk = :now',
        ConditionExpression: `attribute_exists(PK) AND attribute_exists(SK) AND ${transition.expression}`,
        ExpressionAttributeNames: { '#state': 'state', '#gsi1pk': 'GSI1PK', '#gsi1sk': 'GSI1SK' },
        ExpressionAttributeValues: {
          ':state': state,
          ':gsi': `NS#${namespace}#STATE#${state}`,
          ':now': Temporal.Now.instant().toString(),
          ...transition.values,
        },
      }),
    );
  }

  async observePending(input: {
    namespace: string;
    accountId: string;
    fingerprint: string;
    observedAt: Temporal.Instant;
  }): Promise<void> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            PK: `NS#${input.namespace}#PENDING#${sourceHash(input.accountId + '\0' + input.fingerprint)}`,
            SK: 'OBS',
            accountId: input.accountId,
            fingerprint: input.fingerprint,
            observedAt: input.observedAt.toString(),
            ttl: Math.floor(Number(input.observedAt.epochMilliseconds) / 1000 + 400 * 86400),
          },
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  async reconcilePendingVisibility(input: {
    namespace: string;
    accountId: string;
    visibleIdentities: readonly SourceIdentity[];
    observedAt: Temporal.Instant;
    missingAfterDays: number;
  }): Promise<number> {
    const partition = pendingVisibilityPartition(input.namespace, input.accountId);
    const markers: Stored[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: { ':pk': partition },
          ConsistentRead: true,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }),
      );
      markers.push(...(result.Items ?? []));
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);

    const bySourceKey = new Map<string, Stored>();
    for (const marker of markers) {
      const sourceKey = readIdentityKey(marker.identity);
      if (sourceKey) bySourceKey.set(sourceKey, marker);
    }
    const visibleKeys = new Set(input.visibleIdentities.map((identity) => identity.key));

    // Lazily seed visibility state for pending rows created before this feature.
    // This is one durable write per row, not one write per one-minute poll.
    for (const identity of input.visibleIdentities) {
      if (bySourceKey.has(identity.key)) continue;
      const record = await this.getRecord(input.namespace, identity);
      if (!record || !isYnabLinkedPending(record)) continue;
      await this.putPendingVisibilityMarker(record, input.observedAt);
      bySourceKey.set(identity.key, {
        ...pendingVisibilityKey(input.namespace, input.accountId, identity),
        identity,
      });
    }

    let attentionCreated = 0;
    for (const [sourceKey, marker] of bySourceKey) {
      const identity = marker.identity as SourceIdentity | undefined;
      if (!identity) continue;
      if (typeof marker.resolvedAt === 'string') continue;
      const markerKey = pendingVisibilityKey(input.namespace, input.accountId, identity);
      const record = await this.getRecord(input.namespace, identity);
      if (!record || !isYnabLinkedPending(record)) {
        await this.resolvePendingVisibilityMarker(markerKey, input.observedAt);
        continue;
      }
      if (visibleKeys.has(sourceKey)) {
        if (typeof marker.missingSince === 'string') {
          await this.clearPendingMissingSince(markerKey, input.observedAt);
        }
        continue;
      }
      if (typeof marker.missingSince !== 'string') {
        await this.startPendingMissingWindow(markerKey, input.observedAt);
        continue;
      }
      const missingSince = Temporal.Instant.from(marker.missingSince);
      if (
        input.observedAt.since(missingSince).total({ unit: 'hours' }) <
        input.missingAfterDays * 24
      ) {
        continue;
      }
      if (typeof marker.attentionAt === 'string') continue;
      const created = await this.recordUnidentifiedAttention({
        namespace: input.namespace,
        accountId: input.accountId,
        fingerprint: `${identity.importId}:pending-disappeared`,
        item: {
          sourceKey: identity.key,
          code: 'CONFLICT',
          reason: 'Pending YNAB row disappeared from Investec without a posted match',
          createdAt: input.observedAt,
        },
      });
      await this.markPendingVisibilityAttention(markerKey, input.observedAt);
      attentionCreated += Number(created);
    }
    return attentionCreated;
  }

  private async putPendingVisibilityMarker(
    record: LedgerRecord,
    observedAt: Temporal.Instant,
  ): Promise<void> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...pendingVisibilityKey(
              record.namespace,
              record.transaction.accountId,
              record.identity,
            ),
            identity: record.identity,
            firstSeenAt: observedAt.toString(),
          },
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  private async startPendingMissingWindow(
    markerKey: { PK: string; SK: string },
    observedAt: Temporal.Instant,
  ): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: markerKey,
          UpdateExpression: 'SET #missingSince = :now, #updatedAt = :now',
          ConditionExpression: 'attribute_exists(PK) AND attribute_not_exists(#missingSince)',
          ExpressionAttributeNames: {
            '#missingSince': 'missingSince',
            '#updatedAt': 'updatedAt',
          },
          ExpressionAttributeValues: { ':now': observedAt.toString() },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  private async clearPendingMissingSince(
    markerKey: { PK: string; SK: string },
    observedAt: Temporal.Instant,
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: markerKey,
        UpdateExpression: 'REMOVE #missingSince SET #updatedAt = :now',
        ExpressionAttributeNames: {
          '#missingSince': 'missingSince',
          '#updatedAt': 'updatedAt',
        },
        ExpressionAttributeValues: { ':now': observedAt.toString() },
      }),
    );
  }

  private async resolvePendingVisibilityMarker(
    markerKey: { PK: string; SK: string },
    observedAt: Temporal.Instant,
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: markerKey,
        UpdateExpression: 'SET #resolvedAt = :now, #ttl = :ttl REMOVE #missingSince',
        ExpressionAttributeNames: {
          '#resolvedAt': 'resolvedAt',
          '#ttl': 'ttl',
          '#missingSince': 'missingSince',
        },
        ExpressionAttributeValues: {
          ':now': observedAt.toString(),
          ':ttl': Math.floor(Number(observedAt.epochMilliseconds) / 1000 + 30 * 86_400),
        },
      }),
    );
  }

  private async markPendingVisibilityAttention(
    markerKey: { PK: string; SK: string },
    observedAt: Temporal.Instant,
  ): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: markerKey,
        UpdateExpression: 'SET #attentionAt = :now',
        ExpressionAttributeNames: { '#attentionAt': 'attentionAt' },
        ExpressionAttributeValues: { ':now': observedAt.toString() },
      }),
    );
  }

  async claimIntent(
    namespace: string,
    identity: SourceIdentity,
    intent: MutationIntent,
  ): Promise<LedgerRecord> {
    const transition = stateTransitionCondition('intent_persisted', true);
    let result;
    try {
      result = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key(namespace, identity),
          UpdateExpression:
            'SET #intent = if_not_exists(#intent, :intent), #state = :state, #version = #version + :one, #gsi1pk = :gsi, #gsi1sk = :now',
          ConditionExpression: `attribute_exists(PK) AND ${transition.expression} AND (attribute_not_exists(#intent) OR (#intent.#importId = :importId AND #intent.#payloadHash = :payloadHash))`,
          ExpressionAttributeNames: {
            '#intent': 'intent',
            '#state': 'state',
            '#version': 'version',
            '#importId': 'importId',
            '#payloadHash': 'payloadHash',
            '#gsi1pk': 'GSI1PK',
            '#gsi1sk': 'GSI1SK',
          },
          ExpressionAttributeValues: {
            ':intent': encodeIntent(intent),
            ':state': 'intent_persisted',
            ':one': 1,
            ':importId': intent.importId,
            ':payloadHash': intent.payloadHash,
            ':gsi': `NS#${namespace}#STATE#intent_persisted`,
            ':now': Temporal.Now.instant().toString(),
            ...transition.values,
          },
          ReturnValues: 'ALL_NEW',
        }),
      );
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) {
        throw new IntentConflictError(
          'Cannot claim an immutable intent from the current source state, or a different intent already exists',
        );
      }
      throw error;
    }
    if (!result.Attributes) throw new Error('Intent claim returned no record');
    const claimed = decodeRecord(result.Attributes);
    if (claimed.transaction.status === 'PENDING') {
      await this.putPendingVisibilityMarker(claimed, Temporal.Now.instant());
    }
    return claimed;
  }

  async completeIntent(
    namespace: string,
    identity: SourceIdentity,
    ynabTransactionId: string,
    counterpartId?: string,
    matchedTransactionId?: string,
  ): Promise<void> {
    const sourceKey = key(namespace, identity);
    const ynabIds = [
      ynabTransactionId,
      ...(counterpartId ? [counterpartId] : []),
      ...(matchedTransactionId ? [matchedTransactionId] : []),
    ];
    await this.client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: sourceKey,
              UpdateExpression: `SET #state = :state, #ynabTransactionId = :id, #version = #version + :one, #gsi1pk = :gsi, #gsi1sk = :now${counterpartId ? ', #counterpartId = :counterpart' : ''}${matchedTransactionId ? ', #matchedTransactionId = :matched' : ''}`,
              ConditionExpression: '#state = :expected',
              ExpressionAttributeNames: {
                '#state': 'state',
                '#ynabTransactionId': 'ynabTransactionId',
                '#version': 'version',
                '#gsi1pk': 'GSI1PK',
                '#gsi1sk': 'GSI1SK',
                ...(counterpartId ? { '#counterpartId': 'ynabCounterpartId' } : {}),
                ...(matchedTransactionId
                  ? { '#matchedTransactionId': 'ynabMatchedTransactionId' }
                  : {}),
              },
              ExpressionAttributeValues: {
                ':state': 'remotely_confirmed',
                ':id': ynabTransactionId,
                ':one': 1,
                ':expected': 'intent_persisted',
                ':gsi': `NS#${namespace}#STATE#remotely_confirmed`,
                ':now': Temporal.Now.instant().toString(),
                ...(counterpartId ? { ':counterpart': counterpartId } : {}),
                ...(matchedTransactionId ? { ':matched': matchedTransactionId } : {}),
              },
            },
          },
          ...ynabIds.map((ynabId) => ({
            Put: {
              TableName: this.tableName,
              Item: {
                PK: `NS#${namespace}#YNAB_LINK`,
                SK: ynabId,
                identity,
              },
              ConditionExpression: 'attribute_not_exists(PK) OR #identity.#key = :sourceKey',
              ExpressionAttributeNames: { '#identity': 'identity', '#key': 'key' },
              ExpressionAttributeValues: { ':sourceKey': identity.key },
            },
          })),
        ],
      }),
    );
  }

  async claimReplacement(record: LedgerRecord, replacement: YnabTransaction): Promise<void> {
    const { namespace, identity, intent, ynabTransactionId: old } = record;
    if (
      !old ||
      replacement.id === old ||
      intent?.kind !== 'transaction' ||
      intent.cleared !== 'uncleared' ||
      record.ynabCounterpartId ||
      replacement.deleted ||
      replacement.transferTransactionId ||
      !intent.importId ||
      intent.importId !== identity.importId ||
      replacement.importId !== intent.importId ||
      replacement.accountId !== intent.ynabAccountId ||
      replacement.amount !== intent.amount
    ) {
      throw new SourceInvariantError('Replacement does not match the immutable pending import');
    }
    const PK = `NS#${namespace}#YNAB_LINK`;
    const TableName = this.tableName;
    const owner = {
      ExpressionAttributeNames: { '#i': 'identity', '#k': 'key' },
      ExpressionAttributeValues: { ':owner': identity.key },
    };
    try {
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName,
                Key: key(namespace, identity),
                ConditionExpression:
                  'ynabTransactionId = :old AND (#s = :confirmed OR #s = :deleted) AND intent.payloadHash = :hash',
                UpdateExpression:
                  'SET ynabTransactionId = :id, replacesYnabTransactionId = :old, #s = :confirmed, GSI1PK = :gsi, GSI1SK = :now, replacementSettlementPending = :yes ADD #v :one',
                ExpressionAttributeNames: { '#s': 'state', '#v': 'version' },
                ExpressionAttributeValues: {
                  ':old': old,
                  ':id': replacement.id,
                  ':confirmed': 'remotely_confirmed',
                  ':deleted': 'user_deleted',
                  ':hash': intent.payloadHash,
                  ':gsi': `NS#${namespace}#STATE#remotely_confirmed`,
                  ':now': Temporal.Now.instant().toString(),
                  ':yes': true,
                  ':one': 1,
                },
              },
            },
            {
              Delete: {
                TableName,
                Key: { PK, SK: old },
                ConditionExpression: '#i.#k = :owner',
                ...owner,
              },
            },
            {
              Put: {
                TableName,
                Item: { PK, SK: replacement.id, identity },
                ConditionExpression: 'attribute_not_exists(PK) OR #i.#k = :owner',
                ...owner,
              },
            },
          ],
        }),
      );
    } catch (error) {
      if (
        error instanceof TransactionCanceledException &&
        error.CancellationReasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')
      ) {
        throw new SourceInvariantError('Replacement link is stale or owned by another source');
      }
      throw error;
    }
  }

  async finishReplacement(record: LedgerRecord): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: key(record.namespace, record.identity),
        UpdateExpression: 'REMOVE replacementSettlementPending',
        ConditionExpression: 'ynabTransactionId = :id',
        ExpressionAttributeValues: { ':id': record.ynabTransactionId },
      }),
    );
  }

  async adoptLegacy(
    namespace: string,
    identity: SourceIdentity,
    transaction: YnabTransaction,
  ): Promise<void> {
    const counterpartId = transaction.transferTransactionId;
    const matchedTransactionId = transaction.matchedTransactionId;
    const ynabIds = [
      transaction.id,
      ...(counterpartId ? [counterpartId] : []),
      ...(matchedTransactionId ? [matchedTransactionId] : []),
    ];
    const source = await this.getRecord(namespace, identity);
    if (!source) throw new Error('Cannot adopt a legacy transaction without an observed source');
    const transition = stateTransitionCondition('adopted_legacy');
    const normalizedDescription = normalizeDescription(source.transaction.description ?? '');
    const learningUpdatedAt = Temporal.Now.instant().toString();
    const learning =
      !counterpartId &&
      !transaction.deleted &&
      transaction.approved &&
      typeof transaction.payeeId === 'string' &&
      normalizedDescription
        ? [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  PK: learningKey(
                    namespace,
                    transaction.accountId,
                    normalizedDescription,
                    source.transaction.direction,
                  ),
                  SK: transaction.id,
                  active: true,
                  payeeId: transaction.payeeId,
                  ...(transaction.categoryId ? { categoryId: transaction.categoryId } : {}),
                  updatedAt: learningUpdatedAt,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  PK: payeeCategoryLearningKey(
                    namespace,
                    transaction.accountId,
                    transaction.payeeId,
                    source.transaction.direction,
                  ),
                  SK: transaction.id,
                  active: true,
                  payeeId: transaction.payeeId,
                  ...(transaction.categoryId ? { categoryId: transaction.categoryId } : {}),
                  updatedAt: learningUpdatedAt,
                },
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...learningReverseKey(namespace, transaction.id),
                  descriptionLearningPk: learningKey(
                    namespace,
                    transaction.accountId,
                    normalizedDescription,
                    source.transaction.direction,
                  ),
                  payeeCategoryLearningPk: payeeCategoryLearningKey(
                    namespace,
                    transaction.accountId,
                    transaction.payeeId,
                    source.transaction.direction,
                  ),
                  updatedAt: learningUpdatedAt,
                },
              },
            },
          ]
        : [];
    await this.client.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Update: {
              TableName: this.tableName,
              Key: key(namespace, identity),
              UpdateExpression: `SET #state = :state, #ynabTransactionId = :id, #version = #version + :one, #gsi1pk = :gsi, #gsi1sk = :now${counterpartId ? ', #counterpartId = :counterpart' : ''}${matchedTransactionId ? ', #matchedTransactionId = :matched' : ''}`,
              // Adoption records an independently-created YNAB row without
              // mutating it. Only declared non-terminal aggregate states may
              // transition, so a concurrent quarantine or completion wins.
              ConditionExpression: transition.expression,
              ExpressionAttributeNames: {
                '#state': 'state',
                '#ynabTransactionId': 'ynabTransactionId',
                '#version': 'version',
                '#gsi1pk': 'GSI1PK',
                '#gsi1sk': 'GSI1SK',
                ...(counterpartId ? { '#counterpartId': 'ynabCounterpartId' } : {}),
                ...(matchedTransactionId
                  ? { '#matchedTransactionId': 'ynabMatchedTransactionId' }
                  : {}),
              },
              ExpressionAttributeValues: {
                ':state': 'adopted_legacy',
                ':id': transaction.id,
                ':one': 1,
                ':gsi': `NS#${namespace}#STATE#adopted_legacy`,
                ':now': Temporal.Now.instant().toString(),
                ...transition.values,
                ...(counterpartId ? { ':counterpart': counterpartId } : {}),
                ...(matchedTransactionId ? { ':matched': matchedTransactionId } : {}),
              },
            },
          },
          ...ynabIds.map((ynabId) => ({
            Put: {
              TableName: this.tableName,
              Item: { PK: `NS#${namespace}#YNAB_LINK`, SK: ynabId, identity },
              ConditionExpression: 'attribute_not_exists(PK) OR #identity.#key = :sourceKey',
              ExpressionAttributeNames: { '#identity': 'identity', '#key': 'key' },
              ExpressionAttributeValues: { ':sourceKey': identity.key },
            },
          })),
          ...learning,
        ],
      }),
    );
  }

  async quarantine(
    namespace: string,
    identity: SourceIdentity,
    item: AttentionItem,
  ): Promise<boolean> {
    const transition = stateTransitionCondition('quarantined');
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key(namespace, identity),
          UpdateExpression:
            'SET #state = :state, #reason = :reason, #gsi1pk = :gsi, #gsi1sk = :created',
          // Re-processing the same quarantined source is normal during the overlap.
          // The conditional transition both gives callers an exact "new item"
          // signal and prevents quarantine from demoting a completed aggregate.
          ConditionExpression: `attribute_exists(PK) AND attribute_exists(SK) AND ${transition.expression}`,
          ExpressionAttributeNames: {
            '#state': 'state',
            '#reason': 'reason',
            '#gsi1pk': 'GSI1PK',
            '#gsi1sk': 'GSI1SK',
          },
          ExpressionAttributeValues: {
            ':state': 'quarantined',
            ':reason': item.reason,
            ':gsi': `NS#${namespace}#STATE#quarantined`,
            ':created': item.createdAt.toString(),
            ...transition.values,
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async resolveQuarantine(namespace: string, identity: SourceIdentity): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key(namespace, identity),
          UpdateExpression: 'SET #state = :state, #gsi1pk = :gsi, #gsi1sk = :now',
          ConditionExpression: '#state = :quarantined',
          ExpressionAttributeNames: {
            '#state': 'state',
            '#gsi1pk': 'GSI1PK',
            '#gsi1sk': 'GSI1SK',
          },
          ExpressionAttributeValues: {
            ':state': 'suppressed',
            ':quarantined': 'quarantined',
            ':gsi': `NS#${namespace}#STATE#suppressed`,
            ':now': Temporal.Now.instant().toString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async retryQuarantine(
    namespace: string,
    identity: SourceIdentity,
    expectedReason: string,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: key(namespace, identity),
          UpdateExpression: 'SET #state = :state, #gsi1pk = :gsi, #gsi1sk = :now REMOVE #reason',
          ConditionExpression: '#state = :quarantined AND #reason = :expectedReason',
          ExpressionAttributeNames: {
            '#state': 'state',
            '#reason': 'reason',
            '#gsi1pk': 'GSI1PK',
            '#gsi1sk': 'GSI1SK',
          },
          ExpressionAttributeValues: {
            ':state': 'retry_wait',
            ':quarantined': 'quarantined',
            ':expectedReason': expectedReason,
            ':gsi': `NS#${namespace}#STATE#retry_wait`,
            ':now': Temporal.Now.instant().toString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async recordClassificationAttention(
    namespace: string,
    identity: SourceIdentity,
    item: AttentionItem,
  ): Promise<boolean> {
    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            ...classificationAttentionKey(namespace, identity),
            identity,
            reason: item.reason,
            GSI1PK: `NS#${namespace}#STATE#quarantined`,
            GSI1SK: item.createdAt.toString(),
          },
          ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)',
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async resolveClassificationAttention(namespace: string, identity: SourceIdentity): Promise<void> {
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: classificationAttentionKey(namespace, identity),
          UpdateExpression: 'REMOVE #gsi1pk, #gsi1sk SET #resolvedAt = :now',
          ConditionExpression: 'attribute_exists(PK) AND attribute_exists(SK)',
          ExpressionAttributeNames: {
            '#gsi1pk': 'GSI1PK',
            '#gsi1sk': 'GSI1SK',
            '#resolvedAt': 'resolvedAt',
          },
          ExpressionAttributeValues: { ':now': Temporal.Now.instant().toString() },
        }),
      );
    } catch (error) {
      if (!(error instanceof ConditionalCheckFailedException)) throw error;
    }
  }

  async getYnabKnowledge(namespace: string): Promise<number | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#CTRL`, SK: 'YNAB' },
        ConsistentRead: true,
      }),
    );
    return typeof result.Item?.knowledge === 'number' ? result.Item.knowledge : undefined;
  }

  async hasHistoricalCategoryLearningSeed(namespace: string, version: string): Promise<boolean> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: historicalCategorySeedKey(namespace, version),
        ConsistentRead: true,
      }),
    );
    return result.Item?.complete === true;
  }

  async seedHistoricalCategoryLearning(
    namespace: string,
    version: string,
    evidence: readonly HistoricalCategoryEvidence[],
  ): Promise<number> {
    if (await this.hasHistoricalCategoryLearningSeed(namespace, version)) return 0;
    const updatedAt = Temporal.Now.instant().toString();
    const writes: Array<{ PutRequest: { Item: Record<string, unknown> } }> = evidence.map(
      (item) => ({
        PutRequest: {
          Item: {
            PK: payeeCategoryLearningKey(namespace, item.accountId, item.payeeId, item.direction),
            // Use the YNAB transaction ID directly. A later user correction can
            // overwrite this exact vote instead of leaving stale historical evidence.
            SK: item.evidenceId,
            active: true,
            payeeId: item.payeeId,
            ...(item.categoryId ? { categoryId: item.categoryId } : {}),
            source: 'historical_seed',
            updatedAt,
          },
        },
      }),
    );
    for (let index = 0; index < writes.length; index += 25) {
      let pending = writes.slice(index, index + 25);
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        if (attempt === 8) {
          throw new Error('DynamoDB did not accept the complete category-learning seed');
        }
        const response = await this.client.send(
          new BatchWriteCommand({ RequestItems: { [this.tableName]: pending } }),
        );
        pending = (response.UnprocessedItems?.[this.tableName] ?? []).flatMap((request) =>
          request.PutRequest?.Item ? [{ PutRequest: { Item: request.PutRequest.Item } }] : [],
        );
        if (pending.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 1_000)));
        }
      }
    }
    // Marker is deliberately last. Any interruption repeats idempotent puts;
    // it can never advertise a partially seeded history as complete.
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          ...historicalCategorySeedKey(namespace, version),
          complete: true,
          evidenceCount: evidence.length,
          completedAt: Temporal.Now.instant().toString(),
        },
      }),
    );
    return evidence.length;
  }

  async commitYnabDelta(namespace: string, delta: YnabDelta): Promise<void> {
    // Cursor advancement is last: an interrupted mirror write is replayed from the old cursor.
    const entities = [
      ...delta.accounts.map((value) => ({ kind: 'ACCOUNT', id: value.id, value })),
      ...delta.payees.map((value) => ({ kind: 'PAYEE', id: value.id, value })),
      ...delta.categories.map((value) => ({ kind: 'CATEGORY', id: value.id, value })),
      ...delta.transactions.map((value) => ({
        kind: 'TRANSACTION',
        id: value.id,
        value: {
          ...value,
          amount: value.amount.toString(),
          ...(value.subtransactions
            ? {
                subtransactions: value.subtransactions.map((subtransaction) => ({
                  ...subtransaction,
                  amount: subtransaction.amount.toString(),
                })),
              }
            : {}),
        },
        ...(!value.deleted
          ? {
              GSI2PK: ynabMatchPartition(namespace, value.accountId, value.amount),
              GSI2SK: `${value.date}#${value.id}`,
            }
          : {}),
      })),
    ];
    const updatedAt = Temporal.Now.instant().toString();
    const writes: Array<{ PutRequest: { Item: Record<string, unknown> } }> = [
      ...entities.map((entity) => ({
        PutRequest: {
          Item: {
            PK: `NS#${namespace}#YNAB#${entity.kind}`,
            SK: entity.id,
            value: entity.value,
            ...('GSI2PK' in entity ? { GSI2PK: entity.GSI2PK, GSI2SK: entity.GSI2SK } : {}),
            updatedAt,
          },
        },
      })),
      ...delta.transactions
        .filter((transaction) => !transaction.deleted)
        .map((transaction) => ({
          PutRequest: {
            Item: {
              PK: strongYnabMatchPartition(namespace, transaction.accountId, transaction.amount),
              SK: transaction.id,
              transactionId: transaction.id,
              updatedAt,
            },
          },
        })),
    ];
    for (let index = 0; index < writes.length; index += 25) {
      let pending = writes.slice(index, index + 25);
      for (let attempt = 0; pending.length > 0; attempt += 1) {
        if (attempt === 8)
          throw new Error('DynamoDB did not accept the complete YNAB mirror batch');
        const response = await this.client.send(
          new BatchWriteCommand({ RequestItems: { [this.tableName]: pending } }),
        );
        pending = (response.UnprocessedItems?.[this.tableName] ?? []).flatMap((request) =>
          request.PutRequest?.Item ? [{ PutRequest: { Item: request.PutRequest.Item } }] : [],
        );
        if (pending.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, Math.min(25 * 2 ** attempt, 1_000)));
        }
      }
    }
    for (const transaction of delta.transactions.filter((value) => value.deleted)) {
      const link = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${namespace}#YNAB_LINK`, SK: transaction.id },
          ConsistentRead: true,
        }),
      );
      if (link.Item?.identity) {
        const source = await this.getRecord(namespace, link.Item.identity as SourceIdentity);
        // YNAB may tombstone the absorbed manual row, not the active import.
        if (
          source &&
          (source.ynabTransactionId === transaction.id ||
            source.ynabCounterpartId === transaction.id)
        ) {
          await this.markState(namespace, source.identity, 'user_deleted');
        }
      }
    }
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#CTRL`,
          SK: 'YNAB',
          knowledge: delta.serverKnowledge,
          updatedAt: Temporal.Now.instant().toString(),
        },
      }),
    );
  }

  async recordYnabCorrections(namespace: string, delta: YnabDelta): Promise<void> {
    for (const transaction of delta.transactions) {
      // YNAB deletion tombstones may omit import_id. The durable YNAB link and
      // learning reverse record still prove ownership and let us deactivate the
      // old vote; non-deleted rows continue to require our versioned import ID.
      if (
        (!transaction.importId || !/^INV[12]:/.test(transaction.importId)) &&
        !transaction.deleted
      ) {
        continue;
      }
      const link = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${namespace}#YNAB_LINK`, SK: transaction.id },
          ConsistentRead: true,
        }),
      );
      if (!link.Item?.identity) continue;
      const identity = link.Item.identity as SourceIdentity;
      const record = await this.getRecord(namespace, identity);
      if (!record || record.intent?.kind !== 'transaction') continue;
      const normalizedDescription = normalizeDescription(record.transaction.description ?? '');
      if (!normalizedDescription) continue;
      const ordinaryPayeeActive =
        !transaction.deleted &&
        transaction.approved &&
        !transaction.transferTransactionId &&
        typeof transaction.payeeId === 'string';
      const categoryActive = ordinaryPayeeActive && typeof transaction.categoryId === 'string';
      const updatedAt = Temporal.Now.instant().toString();
      const descriptionLearningPk = learningKey(
        namespace,
        transaction.accountId,
        normalizedDescription,
        record.transaction.direction,
      );
      const payeeCategoryLearningPk = ordinaryPayeeActive
        ? payeeCategoryLearningKey(
            namespace,
            transaction.accountId,
            transaction.payeeId,
            record.transaction.direction,
          )
        : undefined;
      const reverseKey = learningReverseKey(namespace, transaction.id);
      const reverse = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: reverseKey,
          ConsistentRead: true,
        }),
      );
      const previousDescriptionPk =
        typeof reverse.Item?.descriptionLearningPk === 'string'
          ? reverse.Item.descriptionLearningPk
          : undefined;
      const previousPayeeCategoryPk =
        typeof reverse.Item?.payeeCategoryLearningPk === 'string'
          ? reverse.Item.payeeCategoryLearningPk
          : undefined;
      const deactivate = (partitionKey: string) => ({
        Update: {
          TableName: this.tableName,
          Key: { PK: partitionKey, SK: transaction.id },
          UpdateExpression: 'SET #active = :inactive, #updatedAt = :updatedAt',
          ExpressionAttributeNames: { '#active': 'active', '#updatedAt': 'updatedAt' },
          ExpressionAttributeValues: { ':inactive': false, ':updatedAt': updatedAt },
        },
      });
      const staleItems = [
        ...(previousDescriptionPk && previousDescriptionPk !== descriptionLearningPk
          ? [deactivate(previousDescriptionPk)]
          : []),
        ...(previousPayeeCategoryPk && previousPayeeCategoryPk !== payeeCategoryLearningPk
          ? [deactivate(previousPayeeCategoryPk)]
          : []),
      ];
      await this.client.send(
        new TransactWriteCommand({
          TransactItems: [
            ...staleItems,
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  PK: descriptionLearningPk,
                  SK: transaction.id,
                  active: ordinaryPayeeActive,
                  ...(ordinaryPayeeActive ? { payeeId: transaction.payeeId } : {}),
                  ...(categoryActive ? { categoryId: transaction.categoryId } : {}),
                  updatedAt,
                },
              },
            },
            ...(payeeCategoryLearningPk
              ? [
                  {
                    Put: {
                      TableName: this.tableName,
                      Item: {
                        PK: payeeCategoryLearningPk,
                        SK: transaction.id,
                        active: true,
                        payeeId: transaction.payeeId,
                        ...(categoryActive ? { categoryId: transaction.categoryId } : {}),
                        updatedAt,
                      },
                    },
                  },
                ]
              : []),
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  ...reverseKey,
                  descriptionLearningPk,
                  ...(payeeCategoryLearningPk ? { payeeCategoryLearningPk } : {}),
                  updatedAt,
                },
              },
            },
          ],
        }),
      );
      if (categoryActive) await this.resolveClassificationAttention(namespace, identity);
    }
  }

  async getYnabAccounts(namespace: string): Promise<readonly YnabAccount[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `NS#${namespace}#YNAB#ACCOUNT` },
        ConsistentRead: true,
      }),
    );
    return (result.Items ?? []).map((item) => item.value as YnabAccount);
  }

  async findUnlinkedYnabTransactions(input: {
    namespace: string;
    accountId: string;
    amount: bigint;
    fromDate: string;
    toDate: string;
  }): Promise<readonly YnabTransaction[]> {
    const transactionIds = new Set<string>();
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: {
            ':pk': strongYnabMatchPartition(input.namespace, input.accountId, input.amount),
          },
          ProjectionExpression: 'transactionId',
          ConsistentRead: true,
          ...(exclusiveStartKey ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }),
      );
      for (const item of result.Items ?? []) {
        if (typeof item.transactionId === 'string') transactionIds.add(item.transactionId);
      }
      exclusiveStartKey = result.LastEvaluatedKey;
    } while (exclusiveStartKey);

    // Rows mirrored before the strong alias schema only have the legacy GSI
    // projection. Treat that eventually-consistent index as a migration hint,
    // never as proof: every hinted row is strongly re-read below before it can
    // be matched. New mirror commits always write the base-table alias first.
    const legacyOnlyTransactionIds = new Set<string>();
    let legacyExclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const result: QueryCommandOutput = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'YnabMatchIndex',
          KeyConditionExpression: 'GSI2PK = :pk AND GSI2SK BETWEEN :from AND :to',
          ExpressionAttributeValues: {
            ':pk': ynabMatchPartition(input.namespace, input.accountId, input.amount),
            ':from': `${input.fromDate}#`,
            ':to': `${input.toDate}#\uffff`,
          },
          ProjectionExpression: 'SK',
          ...(legacyExclusiveStartKey ? { ExclusiveStartKey: legacyExclusiveStartKey } : {}),
        }),
      );
      for (const item of result.Items ?? []) {
        if (typeof item.SK !== 'string' || transactionIds.has(item.SK)) continue;
        transactionIds.add(item.SK);
        legacyOnlyTransactionIds.add(item.SK);
      }
      legacyExclusiveStartKey = result.LastEvaluatedKey;
    } while (legacyExclusiveStartKey);

    const candidates: YnabTransaction[] = [];
    for (const transactionId of transactionIds) {
      // Match aliases intentionally survive edits and deletions. Revalidating the
      // canonical row makes a stale alias harmless if a mirror commit is interrupted.
      const canonical = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${input.namespace}#YNAB#TRANSACTION`, SK: transactionId },
          ConsistentRead: true,
        }),
      );
      const transaction = decodeYnabTransaction(canonical.Item?.value);
      if (
        !transaction ||
        transaction.deleted ||
        transaction.accountId !== input.accountId ||
        transaction.amount !== input.amount ||
        transaction.date < input.fromDate ||
        transaction.date > input.toDate
      ) {
        continue;
      }
      if (legacyOnlyTransactionIds.has(transactionId)) {
        await this.client.send(
          new PutCommand({
            TableName: this.tableName,
            Item: {
              PK: strongYnabMatchPartition(
                input.namespace,
                transaction.accountId,
                transaction.amount,
              ),
              SK: transaction.id,
              transactionId: transaction.id,
              updatedAt: Temporal.Now.instant().toString(),
            },
          }),
        );
      }
      const link = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${input.namespace}#YNAB_LINK`, SK: transaction.id },
          ProjectionExpression: 'PK',
          ConsistentRead: true,
        }),
      );
      if (!link.Item) candidates.push(transaction);
    }
    return candidates;
  }

  async getYnabSuggestionCandidates(namespace: string): Promise<{
    readonly payees: readonly SuggestionCandidate[];
    readonly categories: readonly SuggestionCandidate[];
  }> {
    const queryKind = (kind: 'PAYEE' | 'CATEGORY') =>
      this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: 'PK = :pk',
          ExpressionAttributeValues: { ':pk': `NS#${namespace}#YNAB#${kind}` },
          ConsistentRead: true,
        }),
      );
    const [payees, categories] = await Promise.all([queryKind('PAYEE'), queryKind('CATEGORY')]);
    const active = (items: readonly Stored[] | undefined, kind: 'payee' | 'category') =>
      (items ?? []).flatMap((item) => {
        const value = item.value as Record<string, unknown> | undefined;
        if (
          !value ||
          value.deleted === true ||
          (kind === 'payee' && typeof value.transferAccountId === 'string') ||
          (kind === 'category' && value.hidden === true) ||
          typeof value.id !== 'string' ||
          typeof value.name !== 'string'
        ) {
          return [];
        }
        return [{ id: value.id, name: value.name }];
      });
    return {
      payees: active(payees.Items, 'payee'),
      categories: active(categories.Items, 'category'),
    };
  }

  async getAiSuggestion(
    namespace: string,
    inputHash: string,
  ): Promise<MerchantSuggestion | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#AI`, SK: inputHash },
      }),
    );
    return result.Item?.suggestion as MerchantSuggestion | undefined;
  }

  async reserveAiSpend(input: {
    namespace: string;
    month: string;
    estimatedMicrousd: number;
    maximumMicrousd: number;
  }): Promise<boolean> {
    if (
      !Number.isSafeInteger(input.estimatedMicrousd) ||
      input.estimatedMicrousd <= 0 ||
      input.maximumMicrousd < input.estimatedMicrousd
    ) {
      return false;
    }
    try {
      await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { PK: `NS#${input.namespace}#AI_USAGE`, SK: input.month },
          UpdateExpression:
            'SET #spent = if_not_exists(#spent, :zero) + :estimated, #updatedAt = :now',
          ConditionExpression: 'attribute_not_exists(#spent) OR #spent <= :remaining',
          ExpressionAttributeNames: { '#spent': 'spentMicrousd', '#updatedAt': 'updatedAt' },
          ExpressionAttributeValues: {
            ':zero': 0,
            ':estimated': input.estimatedMicrousd,
            ':remaining': input.maximumMicrousd - input.estimatedMicrousd,
            ':now': Temporal.Now.instant().toString(),
          },
        }),
      );
      return true;
    } catch (error) {
      if (error instanceof ConditionalCheckFailedException) return false;
      throw error;
    }
  }

  async putAiSuggestion(
    namespace: string,
    identity: SourceIdentity,
    suggestion: MerchantSuggestion,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#AI`,
          SK: suggestion.inputHash,
          identity,
          suggestion,
          createdAt: Temporal.Now.instant().toString(),
        },
      }),
    );
  }

  async getInvestecCheckpoint(
    namespace: string,
    accountId: string,
  ): Promise<Temporal.PlainDate | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#CTRL`, SK: `INVESTEC#${accountId}` },
        ConsistentRead: true,
      }),
    );
    return typeof result.Item?.date === 'string'
      ? Temporal.PlainDate.from(result.Item.date)
      : undefined;
  }

  async setInvestecCheckpoint(
    namespace: string,
    accountId: string,
    date: Temporal.PlainDate,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#CTRL`,
          SK: `INVESTEC#${accountId}`,
          date: date.toString(),
          updatedAt: Temporal.Now.instant().toString(),
        },
      }),
    );
  }

  async listAttention(namespace: string): Promise<readonly AttentionSummary[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'DueStateIndex',
        KeyConditionExpression: 'GSI1PK = :state',
        ExpressionAttributeValues: { ':state': `NS#${namespace}#STATE#quarantined` },
      }),
    );
    return (result.Items ?? []).map((item) => ({
      sourceKey: readIdentityKey(item.identity) ?? String(item.PK),
      kind: String(item.PK).includes('#CLASSIFICATION#') ? 'classification' : 'source',
      state: 'quarantined',
      ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
      ...(typeof item.GSI1SK === 'string' ? { createdAt: item.GSI1SK } : {}),
    }));
  }

  async recordRun(namespace: string, run: RunSummary): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#RUNS`,
          SK: `${run.occurredAt}#${run.runId}`,
          ...run,
          ttl: Math.floor(Date.parse(run.occurredAt) / 1000 + 400 * 86400),
        },
      }),
    );
  }

  async listRuns(namespace: string, limit: number): Promise<readonly RunSummary[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': `NS#${namespace}#RUNS` },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (result.Items ?? []).map((item) => ({
      runId: String(item.runId),
      occurredAt: String(item.occurredAt),
      outcome: String(item.outcome),
      observed: Number(item.observed),
      created: Number(item.created),
      attention: Number(item.attention),
    }));
  }

  async putOperationalReport(namespace: string, report: OperationalReport): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#REPORT`,
          SK: report.kind.toUpperCase(),
          ...report,
        },
      }),
    );
  }

  async getOperationalReport(
    namespace: string,
    kind: OperationalReport['kind'],
  ): Promise<OperationalReport | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#REPORT`, SK: kind.toUpperCase() },
      }),
    );
    return result.Item
      ? {
          kind,
          createdAt: String(result.Item.createdAt),
          ok: result.Item.ok === true,
          summary: (result.Item.summary ?? {}) as Readonly<Record<string, unknown>>,
        }
      : undefined;
  }

  async getWeeklyReconciliation(
    namespace: string,
    period: string,
  ): Promise<WeeklyReconciliationReport | undefined> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#RECONCILIATION`, SK: period },
        ConsistentRead: true,
      }),
    );
    if (!result.Item?.report) return undefined;
    return decodeWeeklyReconciliation(result.Item.report);
  }

  async putWeeklyReconciliation(
    namespace: string,
    report: WeeklyReconciliationReport,
  ): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: `NS#${namespace}#RECONCILIATION`,
          SK: report.period,
          report: {
            ...report,
            accounts: report.accounts.map((account) => ({
              ...account,
              investecClearedBalance: account.investecClearedBalance.toString(),
              ynabClearedBalance: account.ynabClearedBalance.toString(),
            })),
          },
        },
      }),
    );
  }

  async putPayeeMapping(mapping: PayeeMapping): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          PK: 'MAPPINGS#PAYEE',
          SK: `${mapping.accountId}#${sourceHash(mapping.normalizedDescription)}`,
          ...mapping,
          updatedAt: Temporal.Now.instant().toString(),
        },
      }),
    );
  }

  async findPayeeMapping(
    namespace: string,
    accountId: string,
    normalizedDescription: string,
  ): Promise<PayeeMapping | undefined> {
    for (const scope of [accountId, '*']) {
      const result = await this.client.send(
        new GetCommand({
          TableName: this.tableName,
          Key: { PK: 'MAPPINGS#PAYEE', SK: `${scope}#${sourceHash(normalizedDescription)}` },
          ConsistentRead: true,
        }),
      );
      if (result.Item) {
        const mapping = decodePayeeMapping(result.Item);
        if (mapping.approved) {
          const validated = await this.validateOrdinaryMapping(namespace, mapping);
          if (validated) return validated;
        }
      }
    }
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': 'MAPPINGS#PAYEE' },
        ConsistentRead: true,
      }),
    );
    for (const scope of [accountId, '*']) {
      const decoded = (result.Items ?? [])
        .map(decodePayeeMapping)
        .filter(
          (mapping) =>
            mapping.approved &&
            mapping.accountId === scope &&
            merchantAliasMatches(mapping.normalizedDescription, normalizedDescription),
        );
      const candidates = (
        await Promise.all(
          decoded.map((mapping) => this.validateOrdinaryMapping(namespace, mapping)),
        )
      )
        .filter((mapping): mapping is PayeeMapping => Boolean(mapping))
        .sort(
          (left, right) =>
            right.normalizedDescription.split(' ').length -
            left.normalizedDescription.split(' ').length,
        );
      const bestLength = candidates[0]?.normalizedDescription.split(' ').length;
      const best = candidates.filter(
        (candidate) => candidate.normalizedDescription.split(' ').length === bestLength,
      );
      if (best.length === 1) return best[0];
      if (
        best.length > 1 &&
        best.every(
          (candidate) =>
            candidate.payeeId === best[0]?.payeeId &&
            candidate.payeeName === best[0]?.payeeName &&
            candidate.categoryId === best[0]?.categoryId,
        )
      ) {
        return best[0];
      }

      const approvedForScope = (result.Items ?? [])
        .map(decodePayeeMapping)
        .filter((mapping) => mapping.approved && mapping.accountId === scope);
      const validatedForScope = (
        await Promise.all(
          approvedForScope.map((mapping) => this.validateOrdinaryMapping(namespace, mapping)),
        )
      ).filter((mapping): mapping is PayeeMapping => Boolean(mapping));
      const byPayee = new Map<string, PayeeMapping[]>();
      for (const mapping of validatedForScope) {
        const target = mapping.payeeId ? `id:${mapping.payeeId}` : `name:${mapping.payeeName}`;
        const group = byPayee.get(target) ?? [];
        group.push(mapping);
        byPayee.set(target, group);
      }
      const consensus = [...byPayee.values()]
        .map((group) => ({
          group,
          specificity: merchantConsensusAliasSpecificity(
            group.map((mapping) => mapping.normalizedDescription),
            normalizedDescription,
          ),
        }))
        .filter(({ specificity }) => specificity > 0)
        .sort((left, right) => right.specificity - left.specificity);
      const topSpecificity = consensus[0]?.specificity;
      const top = consensus.filter((candidate) => candidate.specificity === topSpecificity);
      if (top.length === 1) {
        const group = top[0]!.group;
        const first = group[0]!;
        const categoryIds = new Set(group.map((mapping) => mapping.categoryId));
        return {
          accountId: scope,
          normalizedDescription,
          ...(first.payeeId ? { payeeId: first.payeeId } : {}),
          ...(first.payeeName ? { payeeName: first.payeeName } : {}),
          ...(categoryIds.size === 1 && first.categoryId ? { categoryId: first.categoryId } : {}),
          approved: true,
          ...(group.some((mapping) => mapping.origin === 'manual')
            ? { origin: 'manual' as const }
            : first.origin
              ? { origin: first.origin }
              : {}),
        };
      }
    }
    return undefined;
  }

  async findLearnedClassification(
    namespace: string,
    accountId: string,
    normalizedDescription: string,
    direction: BankDirection,
  ): Promise<LearnedClassification | undefined> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: {
          ':pk': learningKey(namespace, accountId, normalizedDescription, direction),
        },
        ConsistentRead: true,
      }),
    );
    const storedExamples = (result.Items ?? []).filter(
      (item) => item.active === true && typeof item.payeeId === 'string',
    );
    const payeeIdsToValidate = [...new Set(storedExamples.map((item) => String(item.payeeId)))];
    const validPayeeIds = new Set(
      (
        await Promise.all(
          payeeIdsToValidate.map(async (payeeId) => ({
            payeeId,
            active: await this.hasActiveYnabEntity(namespace, 'PAYEE', payeeId),
          })),
        )
      )
        .filter(({ active }) => active)
        .map(({ payeeId }) => payeeId),
    );
    const categoryIdsToValidate = [
      ...new Set(
        storedExamples.flatMap((item) =>
          typeof item.categoryId === 'string' ? [item.categoryId] : [],
        ),
      ),
    ];
    const validCategoryIds = new Set(
      (
        await Promise.all(
          categoryIdsToValidate.map(async (categoryId) => ({
            categoryId,
            active: await this.hasActiveYnabEntity(namespace, 'CATEGORY', categoryId),
          })),
        )
      )
        .filter(({ active }) => active)
        .map(({ categoryId }) => categoryId),
    );
    const examples = storedExamples.filter((item) => validPayeeIds.has(String(item.payeeId)));
    if (examples.length === 0) return undefined;
    const payeeIds = new Set(examples.map((item) => String(item.payeeId)));
    const categoryExamples = examples.filter(
      (item) =>
        typeof item.categoryId === 'string' && validCategoryIds.has(String(item.categoryId)),
    );
    const categoryIds = new Set(categoryExamples.map((item) => String(item.categoryId)));
    const payeeConflicted = payeeIds.size !== 1;
    const categoryConflicted = categoryIds.size > 1 || categoryExamples.length !== examples.length;
    return {
      evidenceCount: examples.length,
      payeeConflicted,
      categoryConflicted,
      conflicted: payeeConflicted || categoryConflicted,
      ...(!payeeConflicted ? { payeeId: [...payeeIds][0] } : {}),
      ...(!payeeConflicted && !categoryConflicted && categoryIds.size === 1
        ? { categoryCorrectionId: [...categoryIds][0] }
        : {}),
      ...(!payeeConflicted &&
      !categoryConflicted &&
      categoryExamples.length >= 3 &&
      categoryIds.size === 1
        ? { categoryId: [...categoryIds][0] }
        : {}),
    };
  }

  async findLearnedPayeeCategory(
    namespace: string,
    accountId: string,
    payeeId: string,
    direction: BankDirection,
  ): Promise<LearnedPayeeCategory | undefined> {
    if (!(await this.hasActiveYnabEntity(namespace, 'PAYEE', payeeId))) return undefined;
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: {
          ':pk': payeeCategoryLearningKey(namespace, accountId, payeeId, direction),
        },
        ConsistentRead: true,
      }),
    );
    const examples = (result.Items ?? []).filter(
      (item) => item.active === true && item.payeeId === payeeId,
    );
    if (examples.length === 0) return undefined;
    const categoryIds = [
      ...new Set(
        examples.flatMap((item) => (typeof item.categoryId === 'string' ? [item.categoryId] : [])),
      ),
    ];
    const validCategoryIds = new Set(
      (
        await Promise.all(
          categoryIds.map(async (categoryId) => ({
            categoryId,
            active: await this.hasActiveYnabEntity(namespace, 'CATEGORY', categoryId),
          })),
        )
      )
        .filter(({ active }) => active)
        .map(({ categoryId }) => categoryId),
    );
    const categorizedExamples = examples.filter(
      (item) => typeof item.categoryId === 'string' && validCategoryIds.has(item.categoryId),
    );
    const activeCategoryIds = new Set(categorizedExamples.map((item) => String(item.categoryId)));
    const conflicted =
      categorizedExamples.length !== examples.length || activeCategoryIds.size !== 1;
    return {
      evidenceCount: examples.length,
      conflicted,
      ...(!conflicted && examples.length >= 3 ? { categoryId: [...activeCategoryIds][0] } : {}),
    };
  }

  async listPayeeMappings(): Promise<readonly PayeeMapping[]> {
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': 'MAPPINGS#PAYEE' },
      }),
    );
    return (result.Items ?? []).map(decodePayeeMapping);
  }

  async hasActiveYnabEntity(
    namespace: string,
    kind: 'PAYEE' | 'CATEGORY',
    id: string,
  ): Promise<boolean> {
    const result = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: `NS#${namespace}#YNAB#${kind}`, SK: id },
        ConsistentRead: true,
      }),
    );
    const value = result.Item?.value as Record<string, unknown> | undefined;
    return Boolean(
      value &&
      value.deleted !== true &&
      (kind !== 'PAYEE' || typeof value.transferAccountId !== 'string') &&
      (kind !== 'CATEGORY' || value.hidden !== true),
    );
  }

  private async validateOrdinaryMapping(
    namespace: string,
    mapping: PayeeMapping,
  ): Promise<PayeeMapping | undefined> {
    if (!mapping.payeeId && !mapping.payeeName) return undefined;
    if (mapping.payeeId && !(await this.hasActiveYnabEntity(namespace, 'PAYEE', mapping.payeeId))) {
      return undefined;
    }
    if (
      mapping.categoryId &&
      !(await this.hasActiveYnabEntity(namespace, 'CATEGORY', mapping.categoryId))
    ) {
      const { categoryId: invalidCategoryId, ...safeMapping } = mapping;
      void invalidCategoryId;
      return safeMapping;
    }
    return mapping;
  }

  async findRecordsByState(
    namespace: string,
    states: readonly SyncState[],
  ): Promise<readonly LedgerRecord[]> {
    const records = await Promise.all(
      states.map(async (state) => {
        const result = await this.client.send(
          new QueryCommand({
            TableName: this.tableName,
            IndexName: 'DueStateIndex',
            KeyConditionExpression: 'GSI1PK = :state',
            ExpressionAttributeValues: { ':state': `NS#${namespace}#STATE#${state}` },
          }),
        );
        return (result.Items ?? [])
          .filter((item) => item.identity && item.transaction)
          .map(decodeRecord);
      }),
    );
    return records.flat();
  }
}

function key(namespace: string, identity: SourceIdentity): { PK: string; SK: string } {
  return { PK: `NS#${namespace}#SRC#${sourceHash(identity.key)}`, SK: 'META' };
}
function classificationAttentionKey(
  namespace: string,
  identity: SourceIdentity,
): { PK: string; SK: string } {
  return { PK: `NS#${namespace}#CLASSIFICATION#${sourceHash(identity.key)}`, SK: 'ATTENTION' };
}
function learningKey(
  namespace: string,
  accountId: string,
  normalizedDescription: string,
  direction: BankDirection,
): string {
  return `NS#${namespace}#LEARNING#${accountId}#${direction}#${sourceHash(normalizedDescription)}`;
}
function payeeCategoryLearningKey(
  namespace: string,
  accountId: string,
  payeeId: string,
  direction: BankDirection,
): string {
  return `NS#${namespace}#PAYEE_CATEGORY#${accountId}#${direction}#${sourceHash(payeeId)}`;
}

function historicalCategorySeedKey(namespace: string, version: string): Stored {
  return { PK: `NS#${namespace}#CTRL`, SK: `CATEGORY_LEARNING#${version}` };
}
function learningReverseKey(
  namespace: string,
  ynabTransactionId: string,
): { PK: string; SK: string } {
  return { PK: `NS#${namespace}#LEARNING_REVERSE`, SK: ynabTransactionId };
}
function ynabMatchPartition(namespace: string, accountId: string, amount: bigint): string {
  return `NS#${namespace}#YNAB_MATCH#${accountId}#${amount.toString()}`;
}
function strongYnabMatchPartition(namespace: string, accountId: string, amount: bigint): string {
  return `NS#${namespace}#YNAB_MATCH_STRONG#${accountId}#${amount.toString()}`;
}
function pendingMatchPartition(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): string {
  return `NS#${namespace}#PENDING_MATCH#${sourceHash(fallbackMatchSignature(transaction))}`;
}
function postedFallbackPartition(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): string {
  return [
    `NS#${namespace}#POSTED_FALLBACK`,
    sourceHash(
      [
        transaction.accountId,
        transaction.direction,
        transaction.amount.toString(),
        transaction.currency,
      ].join('\0'),
    ),
  ].join('#');
}
function postedFallbackAliasKey(record: LedgerRecord): {
  readonly PK: string;
  readonly SK: string;
} {
  return {
    PK: postedFallbackPartition(record.namespace, record.transaction),
    SK: `${record.transaction.transactionDate.toString()}#${sourceHash(record.identity.key)}`,
  };
}
function descriptionAgnosticPendingMatchPartition(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): string {
  return `NS#${namespace}#PENDING_MATCH#${sourceHash(
    descriptionAgnosticPendingMatchSignature(transaction),
  )}`;
}
function strictPendingMatchPartitions(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): readonly string[] {
  return [
    `NS#${namespace}#PENDING_MATCH#${sourceHash(relaxedPendingMatchSignature(transaction))}`,
    pendingMatchPartition(namespace, transaction),
  ];
}
function pendingEvidencePartitions(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): readonly string[] {
  return pendingPositiveEvidenceSignatures(transaction).map((evidence) =>
    [
      `NS#${namespace}#PENDING_EVIDENCE`,
      sourceHash(
        [transaction.accountId, transaction.direction, transaction.currency, evidence].join('\0'),
      ),
    ].join('#'),
  );
}
function pendingMatchPartitions(
  namespace: string,
  transaction: LedgerRecord['transaction'],
): readonly string[] {
  return [
    ...strictPendingMatchPartitions(namespace, transaction),
    descriptionAgnosticPendingMatchPartition(namespace, transaction),
  ];
}
function pendingAliasKey(
  partition: string,
  record: LedgerRecord,
): { readonly PK: string; readonly SK: string } {
  return {
    PK: partition,
    SK: `${record.transaction.transactionDate.toString()}#${sourceHash(record.identity.key)}`,
  };
}
function pendingVisibilityPartition(namespace: string, accountId: string): string {
  return `NS#${namespace}#PENDING_VISIBILITY#${sourceHash(accountId)}`;
}
function pendingVisibilityKey(
  namespace: string,
  accountId: string,
  identity: SourceIdentity,
): { readonly PK: string; readonly SK: string } {
  return {
    PK: pendingVisibilityPartition(namespace, accountId),
    SK: sourceHash(identity.key),
  };
}
function isYnabLinkedPending(record: LedgerRecord): boolean {
  return (
    record.transaction.status === 'PENDING' &&
    (Boolean(record.ynabTransactionId) || record.state === 'intent_persisted')
  );
}
function resolvePendingCandidates(
  candidates: readonly PendingMatchCandidate[],
  allowNearest: boolean,
): SourceIdentity | 'ambiguous' | undefined {
  const samePostedRevision = candidates.filter((candidate) => candidate.isSamePostedRevision);
  if (samePostedRevision.length > 1) return 'ambiguous';
  if (samePostedRevision[0]) return samePostedRevision[0].identity;
  const pending = candidates.filter((candidate) => candidate.isPending);
  if (pending.length === 0) return undefined;
  if (!allowNearest) return pending.length === 1 ? pending[0]?.identity : 'ambiguous';
  const minimumDistance = Math.min(...pending.map((candidate) => candidate.distance));
  const nearest = pending.filter((candidate) => candidate.distance === minimumDistance);
  return nearest.length === 1 ? nearest[0]?.identity : 'ambiguous';
}
function decodeYnabTransaction(value: unknown): YnabTransaction | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const item = value as Record<string, unknown>;
  if (
    typeof item.id !== 'string' ||
    typeof item.accountId !== 'string' ||
    typeof item.amount !== 'string' ||
    typeof item.date !== 'string' ||
    typeof item.cleared !== 'string' ||
    typeof item.approved !== 'boolean' ||
    typeof item.deleted !== 'boolean'
  ) {
    return undefined;
  }
  return {
    id: item.id,
    accountId: item.accountId,
    amount: BigInt(item.amount),
    date: item.date,
    cleared: item.cleared as YnabTransaction['cleared'],
    approved: item.approved,
    deleted: item.deleted,
    ...(typeof item.importId === 'string' ? { importId: item.importId } : {}),
    ...(typeof item.transferTransactionId === 'string'
      ? { transferTransactionId: item.transferTransactionId }
      : {}),
    ...(typeof item.matchedTransactionId === 'string'
      ? { matchedTransactionId: item.matchedTransactionId }
      : {}),
    ...(item.payeeId === null || typeof item.payeeId === 'string' ? { payeeId: item.payeeId } : {}),
    ...(item.payeeName === null || typeof item.payeeName === 'string'
      ? { payeeName: item.payeeName }
      : {}),
    ...(item.categoryId === null || typeof item.categoryId === 'string'
      ? { categoryId: item.categoryId }
      : {}),
    ...(item.memo === null || typeof item.memo === 'string' ? { memo: item.memo } : {}),
    ...(Array.isArray(item.subtransactions)
      ? {
          subtransactions: item.subtransactions.flatMap((value) => {
            if (!value || typeof value !== 'object') return [];
            const subtransaction = value as Record<string, unknown>;
            if (
              typeof subtransaction.id !== 'string' ||
              typeof subtransaction.amount !== 'string' ||
              typeof subtransaction.deleted !== 'boolean'
            ) {
              return [];
            }
            return [
              {
                id: subtransaction.id,
                amount: BigInt(subtransaction.amount),
                deleted: subtransaction.deleted,
                ...(subtransaction.payeeId === null || typeof subtransaction.payeeId === 'string'
                  ? { payeeId: subtransaction.payeeId }
                  : {}),
                ...(subtransaction.categoryId === null ||
                typeof subtransaction.categoryId === 'string'
                  ? { categoryId: subtransaction.categoryId }
                  : {}),
              },
            ];
          }),
        }
      : {}),
  };
}

function decodeWeeklyReconciliation(value: unknown): WeeklyReconciliationReport {
  if (!value || typeof value !== 'object') throw new Error('Malformed reconciliation report');
  const report = value as Record<string, unknown>;
  if (
    typeof report.period !== 'string' ||
    typeof report.createdAt !== 'string' ||
    !Array.isArray(report.accounts)
  ) {
    throw new Error('Malformed reconciliation report');
  }
  return {
    period: report.period,
    createdAt: report.createdAt,
    accounts: report.accounts.map((raw) => {
      if (!raw || typeof raw !== 'object') throw new Error('Malformed reconciliation account');
      const account = raw as Record<string, unknown>;
      if (
        typeof account.investecAccountId !== 'string' ||
        typeof account.ynabAccountId !== 'string' ||
        typeof account.investecClearedBalance !== 'string' ||
        typeof account.ynabClearedBalance !== 'string' ||
        (account.outcome !== 'reconciled' &&
          account.outcome !== 'already_reconciled' &&
          account.outcome !== 'balance_mismatch' &&
          account.outcome !== 'postflight_mismatch' &&
          account.outcome !== 'unsupported_precision') ||
        typeof account.reconciledTransactions !== 'number'
      ) {
        throw new Error('Malformed reconciliation account');
      }
      return {
        investecAccountId: account.investecAccountId,
        ynabAccountId: account.ynabAccountId,
        investecClearedBalance: BigInt(account.investecClearedBalance),
        ynabClearedBalance: BigInt(account.ynabClearedBalance),
        outcome: account.outcome,
        reconciledTransactions: account.reconciledTransactions,
      };
    }),
  };
}
function sourceHash(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}
function stateTransitionCondition(
  target: SyncState,
  includeTarget = false,
): { expression: string; values: Record<string, SyncState> } {
  const states = [...allowedPriorStates(target), ...(includeTarget ? [target] : [])];
  if (states.length === 0) throw new Error(`Sync state ${target} has no permitted prior states`);
  const placeholders = states.map((_, index) => `:allowedState${index}`);
  return {
    expression: `#state IN (${placeholders.join(', ')})`,
    values: Object.fromEntries(states.map((state, index) => [`:allowedState${index}`, state])),
  };
}
function readIdentityKey(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const keyValue = (value as Record<string, unknown>).key;
  return typeof keyValue === 'string' ? keyValue : undefined;
}
function decodePayeeMapping(item: Stored): PayeeMapping {
  const origin =
    item.origin === 'ai' || item.origin === 'legacy_import' || item.origin === 'manual'
      ? item.origin
      : undefined;
  return {
    accountId: String(item.accountId),
    normalizedDescription: String(item.normalizedDescription),
    ...(typeof item.payeeId === 'string' ? { payeeId: item.payeeId } : {}),
    ...(typeof item.payeeName === 'string' ? { payeeName: item.payeeName } : {}),
    ...(typeof item.categoryId === 'string' ? { categoryId: item.categoryId } : {}),
    approved: item.approved === true,
    ...(origin ? { origin } : {}),
  };
}
function encodeIntent(intent: MutationIntent): Stored {
  return { ...intent, amount: intent.amount.toString(), date: intent.date.toString() };
}
function encodeRecord(record: LedgerRecord): Stored {
  return {
    ...key(record.namespace, record.identity),
    namespace: record.namespace,
    identity: record.identity,
    transaction: {
      ...record.transaction,
      amount: record.transaction.amount.toString(),
      transactionDate: record.transaction.transactionDate.toString(),
      ...(record.transaction.postingDate
        ? { postingDate: record.transaction.postingDate.toString() }
        : {}),
      ...(record.transaction.valueDate
        ? { valueDate: record.transaction.valueDate.toString() }
        : {}),
      ...(record.transaction.actionDate
        ? { actionDate: record.transaction.actionDate.toString() }
        : {}),
      observedAt: record.transaction.observedAt.toString(),
    },
    state: record.state,
    version: record.version,
    ...(record.intent ? { intent: encodeIntent(record.intent) } : {}),
    ynabTransactionId: record.ynabTransactionId,
    ynabCounterpartId: record.ynabCounterpartId,
    ynabMatchedTransactionId: record.ynabMatchedTransactionId,
  };
}
function decodeRecord(item: Stored): LedgerRecord {
  const transaction = item.transaction as Record<string, unknown>;
  const identity = item.identity as SourceIdentity;
  return {
    namespace: String(item.namespace),
    identity,
    transaction: {
      ...transaction,
      accountId: String(transaction.accountId),
      status: String(transaction.status),
      direction: String(transaction.direction) as 'DEBIT' | 'CREDIT',
      amount: BigInt(String(transaction.amount)),
      currency: String(transaction.currency),
      transactionDate: Temporal.PlainDate.from(String(transaction.transactionDate)),
      observedAt: Temporal.Instant.from(String(transaction.observedAt)),
      rawFingerprint: String(transaction.rawFingerprint),
      ...(transaction.uuid ? { uuid: String(transaction.uuid) } : {}),
      ...(transaction.postedOrder !== undefined
        ? { postedOrder: Number(transaction.postedOrder) }
        : {}),
      ...(transaction.transactionType
        ? { transactionType: String(transaction.transactionType) }
        : {}),
      ...(transaction.postingDate
        ? { postingDate: Temporal.PlainDate.from(String(transaction.postingDate)) }
        : {}),
      ...(transaction.valueDate
        ? { valueDate: Temporal.PlainDate.from(String(transaction.valueDate)) }
        : {}),
      ...(transaction.actionDate
        ? { actionDate: Temporal.PlainDate.from(String(transaction.actionDate)) }
        : {}),
      ...(transaction.description ? { description: String(transaction.description) } : {}),
      ...(transaction.reference ? { reference: String(transaction.reference) } : {}),
    },
    state: item.state as SyncState,
    version: Number(item.version),
    ...(item.replacementSettlementPending === true ? { replacementSettlementPending: true } : {}),
    ...(typeof item.replacesYnabTransactionId === 'string'
      ? { replacesYnabTransactionId: item.replacesYnabTransactionId }
      : {}),
    ...(item.intent ? { intent: decodeIntent(item.intent as Stored) } : {}),
    ...(item.ynabTransactionId ? { ynabTransactionId: String(item.ynabTransactionId) } : {}),
    ...(item.ynabCounterpartId ? { ynabCounterpartId: String(item.ynabCounterpartId) } : {}),
    ...(item.ynabMatchedTransactionId
      ? { ynabMatchedTransactionId: String(item.ynabMatchedTransactionId) }
      : {}),
    ...(typeof item.reason === 'string' ? { reason: item.reason } : {}),
  };
}
function decodeIntent(item: Stored): MutationIntent {
  return {
    kind: item.kind as 'transaction' | 'transfer',
    importId: String(item.importId),
    payloadHash: String(item.payloadHash),
    ynabAccountId: String(item.ynabAccountId),
    amount: BigInt(String(item.amount)),
    date: Temporal.PlainDate.from(String(item.date)),
    ...(item.cleared === 'uncleared' || item.cleared === 'cleared'
      ? { cleared: item.cleared }
      : {}),
    ...(item.transferPayeeId ? { transferPayeeId: String(item.transferPayeeId) } : {}),
    ...(item.payeeId ? { payeeId: String(item.payeeId) } : {}),
    ...(item.payeeName ? { payeeName: String(item.payeeName) } : {}),
    ...(item.categoryId !== undefined ? { categoryId: item.categoryId as string | null } : {}),
  };
}
