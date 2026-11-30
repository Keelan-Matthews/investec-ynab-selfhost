import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { z } from 'zod';

import type { SyncConfig } from '../../domain/types.js';
import { assertConfiguration } from '../../application/config.js';

const schema = z.object({
  tenantId: z.string().min(1),
  planId: z.string().min(1),
  mode: z.enum(['paused', 'shadow', 'live']),
  deploymentEpoch: z.string().min(1),
  pendingPolicy: z.enum(['observe_only', 'enabled_for_proven_classes']),
  transferEnabled: z.boolean(),
  transferRoutes: z.array(
    z.object({
      sourceInvestecAccountId: z.string().min(1),
      destinationInvestecAccountId: z.string().min(1),
      currency: z.string().min(3).max(3),
      maximumPostingDays: z.number().int().min(0).max(14),
      evidenceAliases: z.array(z.string().min(1)).optional(),
      trackingCategoryId: z.string().min(1).optional(),
    }),
  ),
  externalTransferRoutes: z
    .array(
      z.object({
        sourceInvestecAccountId: z.string().min(1),
        destinationYnabAccountId: z.string().min(1),
        currency: z.string().min(3).max(3),
        evidenceAliases: z.array(z.string().min(1)).min(1),
        trackingCategoryId: z.string().min(1),
      }),
    )
    .default([]),
  defaultInflowPayeeName: z.string().min(1).optional(),
  aiSuggestions: z.object({
    enabled: z.boolean(),
    model: z.enum(['gpt-4o-mini-2024-07-18', 'gpt-6-luna']),
    webSearchModel: z.enum(['gpt-5.6-luna', 'gpt-6-luna']).default('gpt-6-luna'),
    webSearchEnabled: z.boolean(),
    webSearchContext: z.enum(['low', 'medium', 'high']).default('low'),
    maxSuggestionsPerRun: z.number().int().min(0).max(20),
    maxMonthlyUsd: z.number().min(0).max(10),
    maxInputTokens: z.number().int().positive().max(2_000),
    maxOutputTokens: z.number().int().positive().max(500),
  }),
  maxMutationsPerRun: z.number().int().positive(),
  maxTransactionMilliunits: z.string().regex(/^\d+$/),
  overlapDays: z.number().int().positive(),
  sourceTimezone: z.string().min(1),
  weeklyReconciliation: z
    .object({
      enabled: z.boolean(),
      weekday: z.number().int().min(1).max(7),
      localHour: z.number().int().min(0).max(23),
    })
    .optional(),
  liveBaselineComplete: z.boolean().default(false),
  accountMappings: z.array(
    z.object({
      investecAccountId: z.string(),
      ynabAccountId: z.string(),
      currency: z.string(),
      enabled: z.boolean(),
      onBudget: z.boolean(),
      accountType: z.enum([
        'checking',
        'savings',
        'creditCard',
        'cash',
        'otherAsset',
        'otherLiability',
      ]),
    }),
  ),
});

export class DynamoConfigStore {
  private readonly client: DynamoDBDocumentClient;
  constructor(
    private readonly tableName: string,
    client = new DynamoDBClient({}),
  ) {
    this.client = DynamoDBDocumentClient.from(client);
  }
  async get(): Promise<SyncConfig> {
    const item = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { PK: 'CONFIG', SK: 'ACTIVE' },
        ConsistentRead: true,
      }),
    );
    if (!item.Item?.config) throw new Error('No active configuration; run setup first');
    const config = schema.parse(item.Item.config);
    const decoded = {
      ...config,
      maxTransactionMilliunits: BigInt(config.maxTransactionMilliunits),
    };
    assertConfiguration(decoded);
    return decoded;
  }
  async put(config: SyncConfig, initialSetup = false): Promise<void> {
    assertConfiguration(config);
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        ...(initialSetup
          ? {
              ConditionExpression:
                'attribute_not_exists(PK) OR (#c.#m = :p AND #c.#e = :i AND #c.#b = :f AND #c.#plan = :plan)',
              ExpressionAttributeNames: {
                '#c': 'config',
                '#m': 'mode',
                '#e': 'deploymentEpoch',
                '#b': 'liveBaselineComplete',
                '#plan': 'planId',
              },
              ExpressionAttributeValues: {
                ':p': 'paused',
                ':i': 'initial',
                ':f': false,
                ':plan': config.planId,
              },
            }
          : {}),
        Item: {
          PK: 'CONFIG',
          SK: 'ACTIVE',
          config: {
            ...config,
            maxTransactionMilliunits: config.maxTransactionMilliunits.toString(),
          },
        },
      }),
    );
  }
  async pause(): Promise<void> {
    const config = await this.get();
    await this.put({ ...config, mode: 'paused' });
  }
  async markLiveBaselineComplete(expectedEpoch: string): Promise<void> {
    const config = await this.get();
    if (config.deploymentEpoch !== expectedEpoch || config.liveBaselineComplete) {
      throw new Error('Baseline completion does not match the active deployment epoch');
    }
    await this.put({ ...config, liveBaselineComplete: true });
  }
}
