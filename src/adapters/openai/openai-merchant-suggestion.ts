import { z } from 'zod';

import { MERCHANT_SUGGESTION_PROMPT_VERSION, normalizeDescription } from '../../domain/merchant.js';
import type { MerchantSuggestionPort, SuggestionCandidate } from '../../ports/ai-suggestion.js';
import type { Sleeper } from '../../ports/runtime.js';
import { fetchJson } from '../common/http.js';

const responseSchema = z.object({
  status: z.enum(['completed', 'incomplete']),
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
  model: z.string(),
  output: z.array(
    z.object({
      type: z.string(),
      content: z
        .array(
          z.object({
            type: z.string(),
            text: z.string().optional(),
            annotations: z
              .array(z.object({ type: z.string(), url: z.string().url().optional() }))
              .optional(),
          }),
        )
        .optional(),
    }),
  ),
  usage: z.object({
    input_tokens: z.number().int().nonnegative(),
    output_tokens: z.number().int().nonnegative(),
  }),
});

const suggestionSchema = z.object({
  brandName: z.string().trim().min(1),
  branchOrLocation: z.string().trim().min(1).nullable(),
  categoryCandidate: z.string().nullable(),
  confidence: z.number().min(0).max(1),
  rationale: z.string().trim().min(1),
});

interface AliasedCandidate extends SuggestionCandidate {
  readonly alias: string;
}

export class OpenAiMerchantSuggestion implements MerchantSuggestionPort {
  constructor(
    private readonly input: { baseUrl: string; apiKey: string },
    private readonly sleeper: Sleeper,
  ) {}

  async suggest(input: Parameters<MerchantSuggestionPort['suggest']>[0]) {
    if (input.webSearchEnabled && input.model !== 'gpt-5.6-luna' && input.model !== 'gpt-6-luna') {
      throw new Error('Web search requires an approved Luna model');
    }
    const characterBudget = Math.max(400, input.maxInputTokens * 4 - 1_100);
    const categories = selectCandidates(
      input.merchantTokens,
      input.categories,
      'C',
      characterBudget,
    );
    const categoryByAlias = new Map(categories.map((candidate) => [candidate.alias, candidate.id]));
    const body = {
      model: input.model,
      store: false,
      // Web search can consume output tokens for hidden reasoning before the
      // structured answer is emitted. A 500-token floor plus low reasoning
      // keeps the inexpensive model reliable without increasing ordinary
      // non-search completions.
      max_output_tokens: input.webSearchEnabled
        ? Math.max(input.maxOutputTokens, 500)
        : input.maxOutputTokens,
      ...(input.webSearchEnabled ? { reasoning: { effort: 'low' } } : {}),
      ...(input.webSearchEnabled
        ? {
            max_tool_calls: 1,
            tools: [
              {
                type: 'web_search',
                search_context_size: input.webSearchContext,
                user_location: { type: 'approximate', country: 'ZA' },
              },
            ],
            tool_choice: 'required',
          }
        : {}),
      input: [
        {
          role: 'developer',
          content: [
            {
              type: 'input_text',
              text: 'You are a financial-transaction payee-normalization engine for South African bank data. Accuracy is more important than creativity. First strip city, suburb, province, country, mall, branch, store number, payment-channel marker, date, reference code, terminal ID, and processor noise from the supplied descriptor tokens. When web search is enabled, use it to cross-check official websites and reputable business or company listings, biased to South Africa; ignore results supported only by location or partial word overlap. Resolve a branch to the shortest unambiguous customer-facing parent brand shared by its locations. Prefer the commercial entity receiving the funds. brandName MUST contain only that canonical parent brand with natural capitalization—never a branch, mall, suburb, city, province, country, store number, generic legal suffix, or processor prefix. Put branch or location evidence only in branchOrLocation and use null when absent. If confidence is low, return the best cleaned literal merchant name rather than inventing an identity. Never infer a person, account, transfer destination, or account number. Select a category only when the provided candidates and evidence support it.',
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: JSON.stringify({
                merchantTokens: input.merchantTokens,
                categoryCandidates: categories.map(({ alias, name }) => ({ alias, name })),
              }),
            },
          ],
        },
      ],
      text: {
        format: {
          type: 'json_schema',
          name: 'merchant_suggestion',
          strict: true,
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              brandName: { type: 'string' },
              branchOrLocation: { type: ['string', 'null'] },
              categoryCandidate: {
                type: ['string', 'null'],
                enum: [null, ...categories.map((candidate) => candidate.alias)],
              },
              confidence: { type: 'number', minimum: 0, maximum: 1 },
              rationale: { type: 'string' },
            },
            required: [
              'brandName',
              'branchOrLocation',
              'categoryCandidate',
              'confidence',
              'rationale',
            ],
          },
        },
      },
    };
    const raw = await fetchJson<unknown>(
      `${this.input.baseUrl}/v1/responses`,
      {
        method: 'POST',
        attempts: 1,
        timeoutMs: input.timeoutMs,
        headers: {
          authorization: `Bearer ${this.input.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
      this.sleeper,
    );
    const response = responseSchema.parse(raw);
    if (response.status === 'incomplete') {
      throw new Error(
        `OpenAI response incomplete: ${response.incomplete_details?.reason ?? 'unknown reason'}`,
      );
    }
    const outputText = response.output
      .flatMap((item) => item.content ?? [])
      .find((content) => content.type === 'output_text' && content.text)?.text;
    if (!outputText) throw new Error('OpenAI response contained no structured output');
    const suggestion = suggestionSchema.parse(JSON.parse(outputText));
    const sourceDomains = [
      ...new Set(
        response.output
          .flatMap((item) => item.content ?? [])
          .flatMap((content) => content.annotations ?? [])
          .flatMap((annotation) => {
            if (!annotation.url) return [];
            try {
              return [new URL(annotation.url).hostname];
            } catch {
              return [];
            }
          }),
      ),
    ].slice(0, 5);
    return {
      inputHash: input.inputHash,
      model: response.model,
      promptVersion: MERCHANT_SUGGESTION_PROMPT_VERSION,
      merchantName: suggestion.brandName.slice(0, 100),
      ...(suggestion.branchOrLocation
        ? { branchOrLocation: suggestion.branchOrLocation.slice(0, 100) }
        : {}),
      ...(suggestion.categoryCandidate && categoryByAlias.has(suggestion.categoryCandidate)
        ? { categoryId: categoryByAlias.get(suggestion.categoryCandidate) }
        : {}),
      confidence: suggestion.confidence,
      rationale: suggestion.rationale.slice(0, 200),
      sourceDomains,
      inputTokens: response.usage.input_tokens,
      outputTokens: response.usage.output_tokens,
    };
  }
}

function selectCandidates(
  merchantTokens: string,
  candidates: readonly SuggestionCandidate[],
  prefix: string,
  characterBudget: number,
): readonly AliasedCandidate[] {
  const merchant = new Set(normalizeDescription(merchantTokens).split(' ').filter(Boolean));
  const ranked = candidates
    .map((candidate) => ({
      candidate,
      overlap: normalizeDescription(candidate.name)
        .split(' ')
        .filter((token) => merchant.has(token)).length,
    }))
    .sort(
      (left, right) =>
        right.overlap - left.overlap || left.candidate.name.localeCompare(right.candidate.name),
    );
  const selected: AliasedCandidate[] = [];
  let used = 0;
  for (const { candidate } of ranked) {
    const cost = candidate.name.length + 8;
    if (used + cost > characterBudget) continue;
    selected.push({ ...candidate, alias: `${prefix}${selected.length + 1}` });
    used += cost;
  }
  return selected;
}
