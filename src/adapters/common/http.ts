import { SyncError } from '../../ports/runtime.js';
import type { ErrorCode } from '../../domain/types.js';
import type { Sleeper } from '../../ports/runtime.js';

const DEFAULT_MAX_RETRY_DELAY_MS = 4_000;

export class RemoteHttpError extends SyncError {
  constructor(
    code: ErrorCode,
    retryable: boolean,
    readonly statusCode: number,
    override readonly providerCode?: string,
  ) {
    super(code, retryable, `Remote HTTP ${statusCode}`, 'http', undefined, providerCode);
  }
}

export interface HttpOptions {
  readonly timeoutMs?: number;
  readonly attempts?: number;
  readonly headers?: RequestInit['headers'];
  readonly method?: string;
  readonly body?: string;
  readonly beforeAttempt?: () => void | Promise<void>;
  readonly maxRetryDelayMs?: number;
  /** Test seam; production uses Math.random. Values are clamped to [0, 1]. */
  readonly jitter?: () => number;
}

export async function fetchJson<T>(
  url: string,
  options: HttpOptions,
  sleeper: Sleeper,
): Promise<T> {
  const attempts = options.attempts ?? 3;
  const maximumRetryDelay = options.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
  if (!Number.isFinite(maximumRetryDelay) || maximumRetryDelay < 0) {
    throw new Error('maxRetryDelayMs must be a finite non-negative number');
  }
  const jitter = options.jitter ?? Math.random;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await options.beforeAttempt?.();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
    try {
      const response = await fetch(url, {
        method: options.method ?? 'GET',
        headers: { accept: 'application/json', ...options.headers },
        ...(options.body !== undefined ? { body: options.body } : {}),
        signal: controller.signal,
      });
      if (response.ok) return (await response.json()) as T;
      const retryAfter = parseRetryAfter(response.headers.get('retry-after'));
      // Only retain a short machine-readable code. Provider error bodies may
      // include financial data, so neither their message nor their body is logged.
      const providerCode = await readSafeProviderCode(response);
      if (response.status === 401)
        throw new RemoteHttpError('AUTHENTICATION', false, response.status, providerCode);
      if (isTransientStatus(response.status)) {
        lastError = new RemoteHttpError(
          response.status === 429 ? 'RATE_LIMITED' : 'REMOTE_TRANSIENT',
          true,
          response.status,
          providerCode,
        );
        if (attempt + 1 < attempts) {
          await sleeper.sleep(Math.min(maximumRetryDelay, retryAfter ?? backoff(attempt, jitter)));
          continue;
        }
        throw lastError;
      }
      throw new RemoteHttpError('REMOTE_PERMANENT', false, response.status, providerCode);
    } catch (error) {
      lastError = error;
      if (error instanceof SyncError && !error.retryable) throw error;
      if (attempt + 1 < attempts) {
        await sleeper.sleep(Math.min(maximumRetryDelay, backoff(attempt, jitter)));
      }
    } finally {
      clearTimeout(timeout);
    }
  }
  if (lastError instanceof SyncError) throw lastError;
  throw new SyncError(
    'REMOTE_TRANSIENT',
    true,
    'HTTP request exhausted retries',
    'http',
    lastError,
  );
}

async function readSafeProviderCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = await response.json();
    if (!body || typeof body !== 'object') return undefined;
    const error = (body as { error?: unknown }).error;
    if (!error || typeof error !== 'object') return undefined;
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function backoff(attempt: number, jitter: () => number): number {
  const sample = Math.min(1, Math.max(0, jitter()));
  return Math.min(10_000, 250 * 2 ** attempt) + Math.floor(sample * 150);
}
