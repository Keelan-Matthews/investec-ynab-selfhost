import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchJson } from '../src/adapters/common/http.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('HTTP retry policy', () => {
  it('honors Retry-After and succeeds on a later attempt', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '1' } }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const sleep = vi.fn(async () => undefined);
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      fetchJson<{ ok: boolean }>('https://example.test', {}, { sleep }),
    ).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it('honors an HTTP-date Retry-After value', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-27T10:00:00Z'));
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response('{}', {
          status: 503,
          headers: { 'retry-after': 'Mon, 27 Jul 2026 10:00:02 GMT' },
        }),
      )
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const sleep = vi.fn(async () => undefined);
    vi.stubGlobal('fetch', fetchMock);
    await fetchJson('https://example.test', {}, { sleep });
    expect(sleep).toHaveBeenCalledWith(2_000);
  });

  it('caps a long Retry-After to the Lambda-safe in-handler delay budget', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status: 429, headers: { 'retry-after': '300' } }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const sleep = vi.fn(async () => undefined);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchJson<{ ok: boolean }>('https://example.test', {}, { sleep }),
    ).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(4_000);
  });

  it.each([408, 425])('retries transient HTTP %s with deterministic jitter', async (status) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}', { status }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    const sleep = vi.fn(async () => undefined);
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchJson<{ ok: boolean }>('https://example.test', { jitter: () => 0 }, { sleep }),
    ).resolves.toEqual({ ok: true });
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it('keeps exhausted 5xx responses retryable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 503 })),
    );
    await expect(
      fetchJson('https://example.test', { attempts: 1 }, { sleep: async () => undefined }),
    ).rejects.toMatchObject({ code: 'REMOTE_TRANSIENT', retryable: true });
  });

  it('does not retry authentication or arbitrary permanent errors', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(
      fetchJson('https://example.test', {}, { sleep: async () => undefined }),
    ).rejects.toMatchObject({ code: 'AUTHENTICATION', retryable: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('exposes the HTTP status without leaking the response body', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response('{"error":{"detail":"private provider detail"}}', { status: 400 }),
        ),
    );

    const error = await fetchJson(
      'https://example.test',
      { attempts: 1 },
      { sleep: async () => undefined },
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'REMOTE_PERMANENT',
      retryable: false,
      statusCode: 400,
    });
    expect(String(error)).not.toContain('private provider detail');
  });

  it('retains only a safe provider error code for an exhausted AI key', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn<typeof fetch>().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: 'credit_balance_exhausted',
              message: 'Private billing and transaction details must stay out of logs',
            },
          }),
          { status: 429 },
        ),
      ),
    );
    const error = await fetchJson(
      'https://example.test',
      { attempts: 1 },
      { sleep: async () => undefined },
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'RATE_LIMITED',
      statusCode: 429,
      providerCode: 'credit_balance_exhausted',
    });
    expect(JSON.stringify(error)).not.toContain('Private billing');
  });

  it('wraps network exhaustion as a retryable remote error', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue(new TypeError('network down')));
    await expect(
      fetchJson('https://example.test', { attempts: 1 }, { sleep: async () => undefined }),
    ).rejects.toMatchObject({ code: 'REMOTE_TRANSIENT', retryable: true });
  });
});
