import type { SQSHandler, SQSRecord } from 'aws-lambda';
import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import { z } from 'zod';

import { DynamoConfigStore } from '../aws/config-store.js';
import { DynamoLedger } from '../aws/dynamo-ledger.js';
import { AwsLogger, AwsMetrics } from '../aws/powertools.js';
import { LedgerPayeeCategoryAdvisor } from '../aws/ledger-advisor.js';
import { SsmParameterSecretPort } from '../aws/parameter-store.js';
import { InvestecClient } from '../investec/investec-client.js';
import { YnabClient } from '../ynab/ynab-client.js';
import { OpenAiMerchantSuggestion } from '../openai/openai-merchant-suggestion.js';
import { writeGuardedReconciliation, writeGuardedYnab } from '../ynab/write-guard.js';
import { systemClock, timerSleeper } from '../runtime/defaults.js';
import { SyncWorker, type SyncRunResult } from '../../application/sync-worker.js';
import { WeeklyReconciler } from '../../application/weekly-reconciler.js';
import { parsePlainDate, Temporal } from '../../domain/date.js';
import { SyncError } from '../../ports/runtime.js';
import {
  classifyRuntimeError,
  executeMessageWithPolicy,
  isolateWeeklyReconciliation,
} from './error-policy.js';

const eventSchema = z
  .object({
    scheduledTime: z.string(),
    scheduleArn: z.string().optional(),
    mode: z.enum(['paused', 'shadow', 'live']),
    deploymentEpoch: z.string().min(1),
    schemaVersion: z.literal(1),
    action: z.enum(['sync', 'baseline', 'backfill', 'doctor', 'discover']).default('sync'),
    from: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    to: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    continuation: z
      .object({
        rootMessageId: z.string().min(1).max(100),
        generation: z.number().int().nonnegative().safe(),
      })
      .optional(),
  })
  .superRefine((input, context) => {
    const hasBoundedRange = Boolean(input.from && input.to);
    if (input.action === 'backfill' && !hasBoundedRange) {
      context.addIssue({
        code: 'custom',
        message: 'Backfill messages require both from and to',
        path: ['from'],
      });
    }
    if (input.action !== 'backfill' && (input.from || input.to || input.continuation)) {
      context.addIssue({
        code: 'custom',
        message: 'Only bounded backfill messages may carry a range or continuation lineage',
        path: ['action'],
      });
    }
    if (input.from && input.to && input.from > input.to) {
      context.addIssue({
        code: 'custom',
        message: 'Backfill from must not be after to',
        path: ['from'],
      });
    }
  });

type WorkerMessage = z.infer<typeof eventSchema>;
type ContinuationSender = (command: SendMessageCommand) => Promise<unknown>;

export function parseWorkerMessage(body: string): WorkerMessage {
  return eventSchema.parse(JSON.parse(body));
}

export function shouldRunWeeklyReconciliation(
  input: WorkerMessage,
  result: SyncRunResult,
): boolean {
  return input.action === 'sync' && result.outcome === 'completed' && !result.backlogRemaining;
}

/**
 * Enqueues a new FIFO delivery for an unfinished bounded range. The stable
 * lineage/generation deduplication ID makes retrying this send safe while the
 * timestamp remains fresh enough for normal queue delay.
 */
export async function enqueueBackfillContinuation(input: {
  readonly input: WorkerMessage;
  readonly result: SyncRunResult;
  readonly currentMessageId: string;
  readonly now: Temporal.Instant;
  readonly queueUrl: string;
  readonly send: ContinuationSender;
}): Promise<boolean> {
  if (
    input.input.action !== 'backfill' ||
    !input.input.from ||
    !input.input.to ||
    !input.result.backlogRemaining
  ) {
    return false;
  }
  const rootMessageId = input.input.continuation?.rootMessageId ?? input.currentMessageId;
  const previousGeneration = input.input.continuation?.generation ?? 0;
  if (previousGeneration >= Number.MAX_SAFE_INTEGER) {
    throw new SyncError(
      'INVARIANT',
      false,
      'Backfill continuation generation overflow',
      'sqs.continueBackfill',
    );
  }
  const generation = previousGeneration + 1;
  const body = {
    scheduledTime: input.now.toString(),
    scheduleArn: 'continuation',
    mode: input.input.mode,
    deploymentEpoch: input.input.deploymentEpoch,
    schemaVersion: 1 as const,
    action: 'backfill' as const,
    from: input.input.from,
    to: input.input.to,
    continuation: { rootMessageId, generation },
  };
  try {
    await input.send(
      new SendMessageCommand({
        QueueUrl: input.queueUrl,
        MessageGroupId: 'bank-sync',
        MessageDeduplicationId: `backfill:${rootMessageId}:${generation}`,
        MessageBody: JSON.stringify(body),
      }),
    );
  } catch (cause) {
    const classified = classifyRuntimeError(cause);
    throw new SyncError(
      classified.code,
      classified.retryable,
      'Could not enqueue bounded backfill continuation',
      'sqs.continueBackfill',
      cause,
    );
  }
  return true;
}

const continuationQueue = new SQSClient({});

export const handler: SQSHandler = async (event) => {
  const logger = new AwsLogger();
  const metrics = new AwsMetrics();
  try {
    for (const message of event.Records) {
      await executeMessageWithPolicy({
        execute: () => processMessage(message, logger, metrics),
        pause: () => new DynamoConfigStore(requiredEnv('TABLE_NAME')).pause(),
        logger,
        metrics,
      });
    }
  } finally {
    try {
      metrics.flush();
    } catch {
      // Metrics are diagnostic only. A flush failure must not replace the
      // original delivery error or replay a successfully imported transaction.
      try {
        logger.error('Failed to flush worker metrics', { operation: 'metrics.flush' });
      } catch {
        // There is no remaining safe observability path at this boundary.
      }
    }
  }
};

async function processMessage(
  message: SQSRecord,
  logger: AwsLogger,
  metrics: AwsMetrics,
): Promise<void> {
  const input = parseWorkerMessage(message.body);
  const tableName = requiredEnv('TABLE_NAME');
  const configStore = new DynamoConfigStore(tableName);
  const config = await configStore.get();
  if (
    config.mode === 'paused' &&
    input.action !== 'baseline' &&
    input.action !== 'doctor' &&
    input.action !== 'discover'
  ) {
    metrics.increment('PausedHeartbeat');
    return;
  }
  if (input.mode !== config.mode || input.deploymentEpoch !== config.deploymentEpoch) {
    logger.warn('Rejected message for inactive runtime epoch', {
      mode: input.mode,
      epoch: input.deploymentEpoch,
    });
    return;
  }
  const secret = await new SsmParameterSecretPort(requiredEnv('CREDENTIAL_PARAMETER_NAME')).get();
  const ledger = new DynamoLedger(tableName);
  const investec = new InvestecClient(
    { baseUrl: requiredEnv('INVESTEC_BASE_URL'), ...secret.investec },
    timerSleeper,
  );
  const planCurrency = config.accountMappings.find((mapping) => mapping.enabled)?.currency ?? 'ZAR';
  const rawYnab = new YnabClient(
    {
      baseUrl: requiredEnv('YNAB_BASE_URL'),
      planId: config.planId,
      token: secret.ynab.personalAccessToken,
      currency: planCurrency,
    },
    timerSleeper,
  );
  const worker = new SyncWorker({
    investec,
    ynab: writeGuardedYnab(rawYnab, config.mode),
    ledger,
    advisor: new LedgerPayeeCategoryAdvisor(ledger),
    ...(config.aiSuggestions.enabled && secret.openai
      ? {
          suggestionAdvisor: new OpenAiMerchantSuggestion(
            { baseUrl: requiredEnv('OPENAI_BASE_URL'), apiKey: secret.openai.apiKey },
            timerSleeper,
          ),
        }
      : {}),
    clock: systemClock,
    logger,
    metrics,
  });
  if (input.action === 'discover') {
    await worker.discover(config);
    logger.info('Stored sanitized provider discovery report');
    return;
  }
  if (input.action === 'doctor') {
    await worker.doctor(config);
    logger.info('Remote doctor passed');
    return;
  }
  if (input.action === 'baseline') {
    const adopted = await worker.baseline(config);
    await configStore.markLiveBaselineComplete(input.deploymentEpoch);
    logger.info('Completed live baseline', { adopted });
    return;
  }
  const result = await worker.run(config, {
    runId: message.messageId,
    scheduledAt: Temporal.Instant.from(input.scheduledTime),
    ...(input.from ? { from: parsePlainDate(input.from) } : {}),
    ...(input.to ? { to: parsePlainDate(input.to) } : {}),
  });
  if (input.action === 'backfill' && result.backlogRemaining) {
    await enqueueBackfillContinuation({
      input,
      result,
      currentMessageId: message.messageId,
      now: systemClock.now(),
      queueUrl: requiredEnv('WORK_QUEUE_URL'),
      send: (command) => continuationQueue.send(command),
    });
    logger.info('Enqueued bounded backfill continuation', {
      rootMessageId: input.continuation?.rootMessageId ?? message.messageId,
      generation: (input.continuation?.generation ?? 0) + 1,
    });
  }
  if (shouldRunWeeklyReconciliation(input, result)) {
    await isolateWeeklyReconciliation({
      execute: () =>
        new WeeklyReconciler({
          investec,
          ynab: writeGuardedReconciliation(rawYnab, config.mode),
          ledger,
          clock: systemClock,
          logger,
          metrics,
        }).runIfDue(config, `LIVE#${config.deploymentEpoch}`),
      logger,
      metrics,
    });
  }
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
