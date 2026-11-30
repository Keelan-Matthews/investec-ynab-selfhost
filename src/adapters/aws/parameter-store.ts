import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { z } from 'zod';

import type { SecretPort } from '../../ports/runtime.js';

const schema = z.object({
  investec: z.object({
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    apiKey: z.string().min(1),
  }),
  ynab: z.object({ personalAccessToken: z.string().min(1) }),
  openai: z.object({ apiKey: z.string().min(1) }).optional(),
});

const WARM_CREDENTIAL_CACHE_MS = 60 * 60 * 1_000;

/**
 * Retrieves one encrypted Standard Parameter Store JSON value. The warm-process cache prevents a
 * parameter/KMS call per minute while still allowing deliberate credential rotation to take effect
 * within an hour. A Lambda deployment starts a fresh process and therefore refreshes immediately.
 */
export class SsmParameterSecretPort implements SecretPort {
  private static readonly cache = new Map<
    string,
    { value: z.infer<typeof schema>; expiresAt: number }
  >();

  constructor(
    private readonly parameterName: string,
    private readonly client = new SSMClient({}),
  ) {}

  async get(): Promise<z.infer<typeof schema>> {
    const cached = SsmParameterSecretPort.cache.get(this.parameterName);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const response = await this.client.send(
      new GetParameterCommand({ Name: this.parameterName, WithDecryption: true }),
    );
    if (!response.Parameter?.Value) throw new Error('Credential parameter has no value');

    const value = schema.parse(JSON.parse(response.Parameter.Value));
    SsmParameterSecretPort.cache.set(this.parameterName, {
      value,
      expiresAt: Date.now() + WARM_CREDENTIAL_CACHE_MS,
    });
    return value;
  }
}
