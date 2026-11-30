import type { Temporal } from '@js-temporal/polyfill';

import type { ErrorCode } from '../domain/types.js';

export interface Clock {
  now(): Temporal.Instant;
}

export interface Sleeper {
  sleep(milliseconds: number): Promise<void>;
}

export interface Logger {
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, context?: Readonly<Record<string, unknown>>): void;
}

export interface Metrics {
  increment(name: string, value?: number): void;
  timing(name: string, milliseconds: number): void;
}

export interface SecretPort {
  get(): Promise<{
    investec: { clientId: string; clientSecret: string; apiKey: string };
    ynab: { personalAccessToken: string };
    openai?: { apiKey: string };
  }>;
}

export class SyncError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly retryable: boolean,
    message: string,
    readonly operation: string,
    override readonly cause?: unknown,
    readonly providerCode?: string,
  ) {
    super(message, { cause });
  }
}
