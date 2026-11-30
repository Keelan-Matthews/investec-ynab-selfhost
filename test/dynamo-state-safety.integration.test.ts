import { CreateTableCommand, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { beforeAll, describe, expect, it } from 'vitest';

import { DynamoLedger } from '../src/adapters/aws/dynamo-ledger.js';
import { DynamoConfigStore } from '../src/adapters/aws/config-store.js';
import { readFile } from 'node:fs/promises';
import { SyncWorker } from '../src/application/sync-worker.js';
import { Temporal } from '../src/domain/date.js';
import { createSourceIdentity } from '../src/domain/identity.js';
import type {
  BankTransaction,
  LedgerRecord,
  MutationIntent,
  SyncConfig,
  SyncState,
} from '../src/domain/types.js';

const endpoint = process.env.DYNAMODB_ENDPOINT;
const integration = endpoint ? describe : describe.skip;

integration('DynamoLedger state and pre-observation safety', () => {
  const tableName = `state-safety-${Date.now()}`;
  const client = new DynamoDBClient({
    endpoint,
    region: 'af-south-1',
    credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
  });
  const ledger = new DynamoLedger(tableName, client);
  const namespace = 'SHADOW#state-safety';
  let nextPostedOrder = 1;

  beforeAll(async () => createLedgerTable(client, tableName));

  it('allows staged discovery but never resets a running or baselined installation', async () => {
    const store = new DynamoConfigStore(tableName, client);
    const seed = JSON.parse(await readFile('config/sync.example.json', 'utf8')) as SyncConfig;
    const config = { ...seed, maxTransactionMilliunits: BigInt(seed.maxTransactionMilliunits) };
    await store.put(config, true);
    await store.put(config, true);
    await expect(store.put({ ...config, planId: 'different-plan' }, true)).rejects.toThrow();
    await store.put({ ...config, deploymentEpoch: 'live-example', liveBaselineComplete: true });
    await expect(store.put(config, true)).rejects.toThrow();
    expect((await store.get()).liveBaselineComplete).toBe(true);
  });

  it('prevents automatic escape or demotion of terminal states but permits explicit resolution', async () => {
    const terminalStates: readonly SyncState[] = [
      'quarantined',
      'remotely_confirmed',
      'adopted_legacy',
      'baselined',
      'suppressed',
      'user_deleted',
    ];

    for (const state of terminalStates) {
      const record = sourceRecord(`terminal-${state}`, state);
      await ledger.observe(record);
      await expect(
        ledger.claimIntent(namespace, record.identity, intentFor(record)),
      ).rejects.toThrow();
      await expect(ledger.markState(namespace, record.identity, 'held_debit')).rejects.toThrow();
      await expect(
        ledger.quarantine(namespace, record.identity, {
          sourceKey: record.identity.key,
          code: 'INVARIANT',
          reason: 'must not demote a terminal aggregate',
          createdAt: Temporal.Instant.from('2026-08-10T10:00:00Z'),
        }),
      ).resolves.toBe(false);
      await expect(ledger.getRecord(namespace, record.identity)).resolves.toMatchObject({ state });
    }

    const quarantined = await ledger.getRecord(
      namespace,
      createSourceIdentity('account', 'terminal-quarantined'),
    );
    expect(quarantined).toBeDefined();
    await expect(
      ledger.markState(namespace, quarantined!.identity, 'suppressed'),
    ).rejects.toThrow();
    await expect(ledger.resolveQuarantine(namespace, quarantined!.identity)).resolves.toBe(true);
    await expect(ledger.getRecord(namespace, quarantined!.identity)).resolves.toMatchObject({
      state: 'suppressed',
    });
    await expect(ledger.resolveQuarantine(namespace, quarantined!.identity)).resolves.toBe(false);
    await expect(
      ledger.claimIntent(namespace, quarantined!.identity, intentFor(quarantined!)),
    ).rejects.toThrow();
  });

  it('allows the aggregate transitions used by normal transfer planning', async () => {
    const record = sourceRecord('legal-held-debit', 'observed_posted');
    await ledger.observe(record);
    await expect(
      ledger.markState(namespace, record.identity, 'held_debit'),
    ).resolves.toBeUndefined();
    await expect(
      ledger.claimIntent(namespace, record.identity, intentFor(record)),
    ).resolves.toMatchObject({
      state: 'intent_persisted',
    });
  });

  it('durably records a posting-order conflict whose source record was never created', async () => {
    const existing = sourceRecord('posting-order-owner', 'observed_posted');
    await ledger.observe(existing);
    const conflictingTransaction: BankTransaction = {
      ...existing.transaction,
      uuid: 'posting-order-conflict',
      rawFingerprint: 'posting-order-conflict',
    };
    const config: SyncConfig = {
      tenantId: 'tenant',
      planId: 'plan',
      mode: 'shadow',
      deploymentEpoch: 'state-safety',
      pendingPolicy: 'observe_only',
      accountMappings: [
        {
          investecAccountId: 'account',
          ynabAccountId: 'ynab-account',
          currency: 'ZAR',
          enabled: true,
          onBudget: true,
          accountType: 'checking',
        },
      ],
      transferEnabled: false,
      transferRoutes: [],
      aiSuggestions: {
        enabled: false,
        model: 'gpt-4o-mini-2024-07-18',
        webSearchEnabled: false,
        webSearchContext: 'low',
        maxSuggestionsPerRun: 1,
        maxMonthlyUsd: 1,
        maxInputTokens: 100,
        maxOutputTokens: 50,
      },
      maxMutationsPerRun: 20,
      maxTransactionMilliunits: 100_000_000n,
      overlapDays: 14,
      sourceTimezone: 'Africa/Johannesburg',
      liveBaselineComplete: false,
    };
    const worker = new SyncWorker({
      investec: {
        listAccounts: async () => [{ id: 'account', currency: 'ZAR' }],
        listTransactions: async () => [conflictingTransaction],
      },
      ynab: {
        fetchDelta: async () => ({
          serverKnowledge: 1,
          isFullSnapshot: true,
          accounts: [
            {
              id: 'ynab-account',
              name: 'Account',
              closed: false,
              deleted: false,
              onBudget: true,
            },
          ],
          transactions: [],
          payees: [],
          categories: [],
        }),
        create: async () => {
          throw new Error('conflicting source must not reach YNAB');
        },
        settlePending: async () => 'updated',
        findByImportId: async () => undefined,
      },
      ledger,
      advisor: { advise: async () => ({ categoryId: null }) },
      clock: { now: () => Temporal.Instant.from('2026-08-10T10:00:00Z') },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      metrics: { increment: () => undefined, timing: () => undefined },
    });

    await expect(
      worker.run(config, {
        runId: 'posting-order-conflict-first',
        scheduledAt: Temporal.Instant.from('2026-08-10T10:00:00Z'),
      }),
    ).resolves.toMatchObject({ outcome: 'completed', attention: 1, created: 0 });
    await expect(
      worker.run(config, {
        runId: 'posting-order-conflict-overlap',
        scheduledAt: Temporal.Instant.from('2026-08-10T10:00:00Z'),
      }),
    ).resolves.toMatchObject({ outcome: 'completed', attention: 0, created: 0 });

    const conflictingIdentity = createSourceIdentity('account', 'posting-order-conflict');
    await expect(ledger.getRecord(namespace, conflictingIdentity)).resolves.toBeUndefined();
    const attention = await ledger.listAttention(namespace);
    expect(
      attention.some(
        (item) =>
          item.kind === 'source' &&
          item.sourceKey.includes('#UNIDENTIFIED#') &&
          item.reason?.includes('postedOrder') === true,
      ),
    ).toBe(true);
  });

  function sourceRecord(uuid: string, state: SyncState): LedgerRecord {
    const transaction: BankTransaction = {
      accountId: 'account',
      uuid,
      postedOrder: nextPostedOrder++,
      status: 'POSTED',
      direction: 'DEBIT',
      amount: 1_000n,
      currency: 'ZAR',
      transactionDate: Temporal.PlainDate.from('2026-08-10'),
      description: 'MERCHANT',
      observedAt: Temporal.Instant.from('2026-08-10T10:00:00Z'),
      rawFingerprint: uuid,
    };
    return {
      namespace,
      identity: createSourceIdentity(transaction.accountId, uuid),
      transaction,
      state,
      version: 0,
    };
  }
});

function intentFor(record: LedgerRecord): MutationIntent {
  return {
    kind: 'transaction',
    importId: record.identity.importId,
    payloadHash: `intent-${record.identity.importId}`,
    ynabAccountId: 'ynab-account',
    amount: -record.transaction.amount,
    date: record.transaction.transactionDate,
  };
}

async function createLedgerTable(client: DynamoDBClient, tableName: string): Promise<void> {
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
        { AttributeName: 'GSI1PK', AttributeType: 'S' },
        { AttributeName: 'GSI1SK', AttributeType: 'S' },
        { AttributeName: 'GSI2PK', AttributeType: 'S' },
        { AttributeName: 'GSI2SK', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: 'DueStateIndex',
          KeySchema: [
            { AttributeName: 'GSI1PK', KeyType: 'HASH' },
            { AttributeName: 'GSI1SK', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          IndexName: 'YnabMatchIndex',
          KeySchema: [
            { AttributeName: 'GSI2PK', KeyType: 'HASH' },
            { AttributeName: 'GSI2SK', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );
}
