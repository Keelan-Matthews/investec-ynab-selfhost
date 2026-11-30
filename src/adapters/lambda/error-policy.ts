import { ZodError } from 'zod';

import type { ErrorCode } from '../../domain/types.js';
import { SyncError, type Logger, type Metrics } from '../../ports/runtime.js';

export interface RuntimeErrorClassification {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly operation: string;
  readonly errorType: string;
}

const AUTHENTICATION_NAMES = new Set([
  'AccessDeniedException',
  'CredentialsProviderError',
  'ExpiredToken',
  'ExpiredTokenException',
  'InvalidClientTokenId',
  'InvalidSignatureException',
  'SignatureDoesNotMatch',
  'UnauthorizedException',
  'UnrecognizedClientException',
]);

const RATE_LIMIT_NAMES = new Set([
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'SlowDown',
  'Throttling',
  'ThrottlingException',
  'TooManyRequestsException',
]);

const TRANSIENT_NAMES = new Set([
  'AbortError',
  'InternalFailure',
  'InternalServerError',
  'NetworkingError',
  'RequestTimeout',
  'RequestTimeoutException',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'TimeoutError',
  'TransactionConflictException',
  'TransactionInProgressException',
]);

const TRANSIENT_CODES = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ESOCKETTIMEDOUT',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
]);

// These failures make continued processing unsafe or impossible without an
// operator/code change. Provider request failures, mapping questions, transfer
// ambiguity, and conflicts remain isolated to the failing queue delivery.
const GLOBAL_PAUSE_CODES: ReadonlySet<ErrorCode> = new Set([
  'AUTHENTICATION',
  'SCHEMA_DRIFT',
  'INVARIANT',
]);

export function classifyRuntimeError(error: unknown): RuntimeErrorClassification {
  if (error instanceof SyncError) {
    return {
      code: error.code,
      retryable: error.retryable,
      operation: error.operation,
      errorType: safeErrorType(error),
    };
  }

  const chain = errorChain(error);
  if (
    chain.some((candidate) => candidate instanceof ZodError || candidate instanceof SyntaxError)
  ) {
    return classification('SCHEMA_DRIFT', false, 'handler.schema', error);
  }

  const statuses = chain.flatMap((candidate) => statusCodes(candidate));
  const names = chain.flatMap((candidate) => errorNames(candidate));
  const codes = chain.flatMap((candidate) => errorCodes(candidate));
  const messages = chain.flatMap((candidate) =>
    candidate instanceof Error ? [candidate.message] : [],
  );

  if (
    statuses.some((status) => status === 401 || status === 403) ||
    names.some((name) => AUTHENTICATION_NAMES.has(name)) ||
    codes.some((code) => AUTHENTICATION_NAMES.has(code)) ||
    messages.some((message) =>
      /unauthori[sz]ed|forbidden|authentication failed|invalid (?:access )?token|credentials? rejected/i.test(
        message,
      ),
    )
  ) {
    return classification('AUTHENTICATION', false, 'handler.authentication', error);
  }

  if (
    statuses.includes(429) ||
    names.some((name) => RATE_LIMIT_NAMES.has(name)) ||
    codes.some((code) => RATE_LIMIT_NAMES.has(code)) ||
    chain.some(hasThrottleRetryHint)
  ) {
    return classification('RATE_LIMITED', true, 'handler.remote', error);
  }

  if (
    statuses.some((status) => status === 408 || status >= 500) ||
    names.some((name) => TRANSIENT_NAMES.has(name)) ||
    codes.some((code) => TRANSIENT_CODES.has(code) || TRANSIENT_NAMES.has(code)) ||
    chain.some(hasRetryHint) ||
    messages.some((message) =>
      /fetch failed|network error|socket hang up|timed? ?out/i.test(message),
    )
  ) {
    return classification('REMOTE_TRANSIENT', true, 'handler.remote', error);
  }

  if (
    statuses.some((status) => status >= 400 && status < 500) ||
    chain.some((candidate) => record(candidate)?.$fault === 'client')
  ) {
    return classification('REMOTE_PERMANENT', false, 'handler.remote', error);
  }

  return classification('INVARIANT', false, 'handler', error);
}

export async function executeMessageWithPolicy(input: {
  readonly execute: () => Promise<unknown>;
  readonly pause: () => Promise<void>;
  readonly logger: Logger;
  readonly metrics: Metrics;
}): Promise<void> {
  try {
    await input.execute();
  } catch (error) {
    const classified = safelyClassifyRuntimeError(error);
    safeIncrement(input.metrics, 'RunFailed');
    if (classified.retryable) {
      safeLog(input.logger, 'warn', 'Worker delivery failed transiently; SQS will retry', {
        code: classified.code,
        operation: classified.operation,
        retryable: true,
        errorType: classified.errorType,
      });
      throw error;
    }

    if (!GLOBAL_PAUSE_CODES.has(classified.code)) {
      safeIncrement(input.metrics, 'FailureIsolated');
      safeLog(input.logger, 'warn', 'Worker delivery failed without pausing the runtime', {
        code: classified.code,
        operation: classified.operation,
        retryable: false,
        errorType: classified.errorType,
        runtimePaused: false,
      });
      // SQS isolates this delivery and moves it to the DLQ after five failed
      // receives. Later scheduled polls remain able to recover other records.
      throw error;
    }

    safeIncrement(input.metrics, 'FatalPaused');
    let pauseFailed = false;
    let pauseErrorType: string | undefined;
    try {
      await input.pause();
    } catch (pauseError) {
      pauseFailed = true;
      pauseErrorType = safeErrorType(pauseError);
      safeIncrement(input.metrics, 'PauseFailed');
    }
    safeLog(
      input.logger,
      'error',
      pauseFailed
        ? 'Permanent worker failure; runtime pause attempt also failed'
        : 'Paused runtime after permanent worker failure',
      {
        code: classified.code,
        operation: classified.operation,
        retryable: false,
        errorType: classified.errorType,
        pauseFailed,
        ...(pauseErrorType ? { pauseErrorType } : {}),
      },
    );
    // The triggering failure is the actionable cause. A secondary pause error
    // must never replace it or hide its original stack from SQS/Lambda logs.
    throw error;
  }
}

export async function isolateWeeklyReconciliation(input: {
  readonly execute: () => Promise<unknown>;
  readonly logger: Logger;
  readonly metrics: Metrics;
}): Promise<boolean> {
  try {
    await input.execute();
    return true;
  } catch (error) {
    const classified = safelyClassifyRuntimeError(error);
    safeIncrement(input.metrics, 'WeeklyReconciliationDeferred');
    safeLog(
      input.logger,
      'warn',
      'Weekly reconciliation deferred without affecting transaction import',
      {
        code: classified.code,
        operation: classified.operation,
        errorType: classified.errorType,
        sourceRetryable: classified.retryable,
        retryLater: true,
      },
    );
    return false;
  }
}

function safelyClassifyRuntimeError(error: unknown): RuntimeErrorClassification {
  try {
    return classifyRuntimeError(error);
  } catch {
    return {
      code: 'INVARIANT',
      retryable: false,
      operation: 'handler.errorClassification',
      errorType: 'unknown',
    };
  }
}

function classification(
  code: ErrorCode,
  retryable: boolean,
  operation: string,
  error: unknown,
): RuntimeErrorClassification {
  return { code, retryable, operation, errorType: safeErrorType(error) };
}

function errorChain(error: unknown): readonly unknown[] {
  const result: unknown[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && result.length < 8 && !seen.has(current)) {
    result.push(current);
    seen.add(current);
    current = record(current)?.cause;
  }
  return result;
}

function statusCodes(error: unknown): readonly number[] {
  const value = record(error);
  if (!value) return [];
  const metadata = record(value.$metadata);
  return [value.status, value.statusCode, metadata?.httpStatusCode].filter(
    (candidate): candidate is number => typeof candidate === 'number' && Number.isFinite(candidate),
  );
}

function errorNames(error: unknown): readonly string[] {
  const value = record(error);
  const explicit = value?.name;
  const constructorName =
    typeof error === 'object' && error !== null ? error.constructor?.name : undefined;
  return [explicit, constructorName].filter(
    (candidate): candidate is string => typeof candidate === 'string' && candidate.length > 0,
  );
}

function errorCodes(error: unknown): readonly string[] {
  const code = record(error)?.code;
  return typeof code === 'string' ? [code] : [];
}

function hasRetryHint(error: unknown): boolean {
  const value = record(error);
  return Boolean(value?.$retryable) || value?.$fault === 'server';
}

function hasThrottleRetryHint(error: unknown): boolean {
  const retryable = record(record(error)?.$retryable);
  return retryable?.throttling === true;
}

function safeErrorType(error: unknown): string {
  const type = errorNames(error)[0] ?? typeof error;
  return type.replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 64) || 'unknown';
}

function record(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function safeIncrement(metrics: Metrics, name: string): void {
  try {
    metrics.increment(name);
  } catch {
    // Observability must not change queue retry or pause behavior.
  }
}

function safeLog(
  logger: Logger,
  level: 'warn' | 'error',
  message: string,
  context: Readonly<Record<string, unknown>>,
): void {
  try {
    logger[level](message, context);
  } catch {
    // Preserve the source failure even if an observability adapter misbehaves.
  }
}
