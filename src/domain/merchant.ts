import { createHash } from 'node:crypto';

export function normalizeDescription(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleUpperCase('en-ZA')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

/**
 * Matches an approved descriptor alias only when it is a meaningful prefix of
 * the observed descriptor. This handles variable city/country suffixes without
 * reintroducing n8n's broad token-containment false positives.
 */
export function merchantAliasMatches(alias: string, observed: string): boolean {
  const aliasTokens = normalizeDescription(alias).split(' ').filter(Boolean);
  const observedTokens = normalizeDescription(observed).split(' ').filter(Boolean);
  if (aliasTokens.length < 2 || aliasTokens.length >= observedTokens.length) return false;
  return aliasTokens.every((token, index) => token === observedTokens[index]);
}

/**
 * Returns the length of a repeated, distinctive descriptor prefix that matches
 * a new observation. Two independently approved aliases with different suffixes
 * are required, so short bank abbreviations can generalise across branches
 * without turning a single correction into a broad wildcard.
 */
export function merchantConsensusAliasSpecificity(
  aliases: readonly string[],
  observed: string,
): number {
  const distinctAliases = [
    ...new Map(
      aliases.map((alias) => {
        const normalized = normalizeDescription(alias);
        return [normalized, normalized.split(' ').filter(Boolean)] as const;
      }),
    ).values(),
  ];
  if (distinctAliases.length < 2) return 0;

  let prefixLength = 0;
  const shortest = Math.min(...distinctAliases.map((tokens) => tokens.length));
  while (
    prefixLength < shortest &&
    distinctAliases.every((tokens) => tokens[prefixLength] === distinctAliases[0]?.[prefixLength])
  ) {
    prefixLength += 1;
  }
  if (prefixLength === 0) return 0;

  const prefix = distinctAliases[0]!.slice(0, prefixLength);
  if (!prefix.some(isDistinctiveConsensusToken)) return 0;
  const suffixStarts = new Set(
    distinctAliases.map((tokens) => tokens[prefixLength]).filter(Boolean),
  );
  if (suffixStarts.size < 2) return 0;

  const observedTokens = normalizeDescription(observed).split(' ').filter(Boolean);
  if (prefixLength >= observedTokens.length) return 0;
  return prefix.every((token, index) => token === observedTokens[index]) ? prefixLength : 0;
}

/** Removes private financial identifiers before a bank description can become a YNAB payee. */
export function safePayeeName(description?: string): string | undefined {
  if (!description) return undefined;
  if (isPrivateTransferDescriptor(description)) return 'Bank transfer';
  return (
    redactSensitiveFinancialText(description).replace(/\s+/g, ' ').trim().slice(0, 100) || undefined
  );
}

const AI_NOISE = new Set([
  'CARD',
  'ACCOUNT',
  'ACCT',
  'CREDIT',
  'DEBIT',
  'PAYMENT',
  'PURCHASE',
  'POS',
  'REF',
  'REFERENCE',
  'TERMINAL',
  'TXN',
  'TRANSFER',
  'SOUTH',
  'AFRICA',
  'ZA',
]);

const GENERIC_MERCHANT_WORDS = new Set([
  ...AI_NOISE,
  'CAFE',
  'COFFEE',
  'DELIVERY',
  'FOOD',
  'GRILL',
  'HOTEL',
  'MARKET',
  'ONLINE',
  'RESTAURANT',
  'SHOP',
  'STORE',
]);

const NON_DISTINCTIVE_BRAND_WORDS = new Set(['THE', 'MY', 'OUR', 'YOUR', 'ME']);

const LEGAL_ENTITY_WORDS = new Set([
  'CO',
  'COMPANY',
  'CORPORATION',
  'INC',
  'LIMITED',
  'LLC',
  'LTD',
  'PTY',
]);

// Retail formats are frequently concatenated with the parent brand in card
// descriptors (`SUPERSPAR`, `HYPERBYTHESEA`, etc.). They may prove a known
// parent brand only as a complete prefix + brand token; arbitrary substring
// matching remains forbidden.
const RETAIL_FORMAT_PREFIXES = ['EXPRESS', 'HYPER', 'MEGA', 'MINI', 'SUPER'] as const;

// These tokens are useful search context but cannot, by themselves, prove a
// merchant identity. Keep the list deliberately conservative: a location-like
// word may remain part of a full brand (`City Lodge`), while overlap scoring
// must still find a non-location brand token such as `LODGE`.
const LOCATION_EVIDENCE_WORDS = new Set([
  'CAPE',
  'CENTURION',
  'CITY',
  'DURBAN',
  'GAUTENG',
  'HATFIELD',
  'JOHANNESBURG',
  'MENLYN',
  'MIDRAND',
  'PRETORIA',
  'RANDBURG',
  'ROSEBANK',
  'SANDTON',
  'TOWN',
]);

function isDistinctiveConsensusToken(token: string): boolean {
  return (
    token.length >= 2 &&
    !GENERIC_MERCHANT_WORDS.has(token) &&
    !NON_DISTINCTIVE_BRAND_WORDS.has(token) &&
    !LOCATION_EVIDENCE_WORDS.has(token)
  );
}

/** Keeps useful merchant words while removing numeric references and generic banking tokens. */
export function redactMerchantForAi(description?: string): string | undefined {
  if (!description || isPrivateTransferDescriptor(description)) return undefined;
  const value = normalizeMerchantMarks(redactSensitiveFinancialText(description))
    .split(' ')
    .filter(
      (token) =>
        isConnectedBrandMark(token) ||
        (token.length > 1 && !/^\d+$/.test(token) && !AI_NOISE.has(token)),
    )
    .join(' ')
    .slice(0, 100)
    .trim();
  return value || undefined;
}

/**
 * Resolves a merchant descriptor against active YNAB payees without a remote model.
 * Matching is intentionally exact at the compact root-brand boundary: generic and
 * location-only overlap never counts, while punctuation variants such as `MRD`,
 * `H&M`, and `3@1` remain usable evidence.
 */
export function resolveExistingMerchantPayee(
  description: string | undefined,
  payees: readonly MerchantCandidate[],
): MerchantCandidate | undefined {
  if (!description || isPrivateTransferDescriptor(description)) return undefined;
  const evidence = redactSensitiveFinancialText(description);
  const matched = payees.flatMap((payee) => {
    const key = deterministicBrandKey(payee.name);
    if (
      !key ||
      hasTrailingLocation(payee.name) ||
      !brandKeyAppears(evidence, key) ||
      (/^\d+$/.test(key) && !isConnectedBrandMark(normalizeMerchantMarks(payee.name)))
    ) {
      return [];
    }
    return [{ payee, key }];
  });
  if (matched.length === 0) return undefined;

  // Payees which differ only by punctuation/legal suffix represent the same
  // root brand. Prefer its one shortest customer-facing spelling; ties remain
  // ambiguous because choosing an opaque YNAB ID by list order is unsafe.
  const byRoot = new Map<string, { payee: MerchantCandidate; key: string }[]>();
  for (const candidate of matched) {
    const group = byRoot.get(candidate.key) ?? [];
    group.push(candidate);
    byRoot.set(candidate.key, group);
  }
  const roots = [...byRoot.values()].flatMap((group) => {
    const shortestLength = Math.min(...group.map(({ payee }) => normalizedNameLength(payee.name)));
    const shortest = group.filter(
      ({ payee }) => normalizedNameLength(payee.name) === shortestLength,
    );
    return shortest.length === 1 ? shortest : [];
  });
  roots.sort((left, right) => right.key.length - left.key.length);
  if (!roots[0] || roots[1]?.key.length === roots[0].key.length) return undefined;
  return roots[0].payee;
}

/** True when a payee name embeds a recognised branch/location after its brand. */
export function isLocationQualifiedPayeeName(value: string): boolean {
  return hasTrailingLocation(value);
}

/** Prevents a confident model from selecting an unrelated existing YNAB payee candidate. */
export function merchantCandidateMatches(
  merchantTokens: string,
  suggestedMerchantName: string,
  candidateName: string,
): boolean {
  const compactBrand = compactCanonicalBrandKey(suggestedMerchantName);
  if (
    compactBrand &&
    compactKeyAppears(merchantTokens, compactBrand) &&
    compactCanonicalBrandKey(candidateName) === compactBrand
  ) {
    return true;
  }
  const compactSuggestion = compactMerchantKey(suggestedMerchantName);
  if (
    compactSuggestion &&
    compactKeyAppears(merchantTokens, compactSuggestion) &&
    compactMerchantKey(candidateName) === compactSuggestion
  ) {
    return true;
  }
  const evidence = new Set(comparableMerchantTokens(merchantTokens));
  const suggested = comparableMerchantTokens(suggestedMerchantName);
  if (!suggested.some((token) => evidence.has(token))) return false;
  const suggestedTokens = new Set(suggested);
  return comparableMerchantTokens(candidateName).some((token) => suggestedTokens.has(token));
}

export interface MerchantCandidate {
  readonly id: string;
  readonly name: string;
}

export interface ResolvedMerchantSuggestion {
  readonly payeeId?: string;
  readonly payeeName?: string;
  readonly categoryId?: string;
}

/**
 * Converts an AI identification into write-safe YNAB fields. The model is never
 * trusted to select a payee ID: existing payees are matched locally by name, and
 * a validated canonical merchant name is retained when no unique match exists.
 */
export function resolveMerchantSuggestion(input: {
  readonly merchantTokens: string;
  readonly suggestion: {
    readonly merchantName: string;
    readonly branchOrLocation?: string;
    readonly categoryId?: string;
    readonly confidence: number;
  };
  readonly payees: readonly MerchantCandidate[];
  readonly categories: readonly MerchantCandidate[];
}): ResolvedMerchantSuggestion | undefined {
  if (input.suggestion.confidence < 0.9) return undefined;
  const merchantName = cleanSuggestedMerchantName(input.suggestion.merchantName);
  if (
    !merchantName ||
    containsDeclaredLocation(merchantName, input.suggestion.branchOrLocation) ||
    !merchantCandidateMatches(input.merchantTokens, merchantName, merchantName)
  ) {
    return undefined;
  }

  const payee = uniqueExistingPayee(merchantName, input.payees);
  const categoryId = input.categories.some(
    (category) => category.id === input.suggestion.categoryId,
  )
    ? input.suggestion.categoryId
    : undefined;
  return {
    ...(payee ? { payeeId: payee.id } : { payeeName: merchantName }),
    ...(categoryId ? { categoryId } : {}),
  };
}

export const MERCHANT_SUGGESTION_PROMPT_VERSION = 'merchant-v5';

export function merchantSuggestionInputHash(
  merchantTokens: string,
  model: string,
  searchContext: 'disabled' | 'low' | 'medium' | 'high' = 'disabled',
  classificationScope = 'global',
): string {
  return createHash('sha256')
    .update(
      `${MERCHANT_SUGGESTION_PROMPT_VERSION}\0${model}\0${searchContext}\0${classificationScope}\0${merchantTokens}`,
    )
    .digest('base64url');
}

function containsDeclaredLocation(merchantName: string, branchOrLocation?: string): boolean {
  if (!branchOrLocation) return false;
  const brandTokens = new Set(significantTokens(merchantName));
  return significantTokens(branchOrLocation).some((token) => brandTokens.has(token));
}

function significantTokens(value: string): readonly string[] {
  return normalizeDescription(value)
    .split(' ')
    .filter((token) => token.length >= 3 && !/^\d+$/.test(token));
}

function cleanSuggestedMerchantName(value: string): string | undefined {
  const cleaned = value.normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 100);
  if (
    !cleaned ||
    (!/[A-Za-z]/.test(cleaned) && !isConnectedBrandMark(normalizeMerchantMarks(cleaned)))
  ) {
    return undefined;
  }
  return cleaned;
}

function uniqueExistingPayee(
  merchantName: string,
  payees: readonly MerchantCandidate[],
): MerchantCandidate | undefined {
  const target = comparableMerchantTokens(merchantName);
  const exact = payees.filter(
    (payee) => normalizeDescription(payee.name) === normalizeDescription(merchantName),
  );
  if (exact.length === 1) return exact[0];

  // Models and existing budgets may disagree about a generic industry suffix
  // (`Mr D Food` versus `Mr D`, for example). Compare the compact non-generic
  // brand before broad token scoring so short brands remain resolvable without
  // treating that suffix as identity evidence.
  const canonicalTarget = compactCanonicalBrandKey(merchantName);
  const canonical = canonicalTarget
    ? payees.filter((payee) => compactCanonicalBrandKey(payee.name) === canonicalTarget)
    : [];
  if (canonical.length === 1) return canonical[0];
  if (canonical.length > 1) return undefined;

  // Bank descriptors and models frequently disagree only about punctuation or
  // spacing in short brands (for example `MRD` versus `Mr D`). Resolve that
  // representation difference before fuzzy token matching, but only when the
  // compact spelling identifies one payee uniquely.
  const compactTarget = compactMerchantKey(merchantName);
  const compact = compactTarget
    ? payees.filter((payee) => compactMerchantKey(payee.name) === compactTarget)
    : [];
  if (compact.length === 1) return compact[0];
  if (compact.length > 1) return undefined;

  const ranked = payees
    .map((payee) => {
      const candidate = comparableMerchantTokens(payee.name);
      const overlap = candidate.filter((token) => target.includes(token)).length;
      const candidateCoverage = candidate.length ? overlap / candidate.length : 0;
      const targetCoverage = target.length ? overlap / target.length : 0;
      const isRootBrand =
        candidate.length >= 2 &&
        candidate.length < target.length &&
        candidate.every((token, index) => target[index] === token);
      const score =
        isRootBrand || (overlap > 0 && candidateCoverage >= 0.5 && targetCoverage >= 0.5)
          ? candidateCoverage + targetCoverage + (isRootBrand ? 1 : 0)
          : 0;
      return { payee, score };
    })
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) => right.score - left.score || left.payee.name.localeCompare(right.payee.name),
    );
  if (!ranked[0] || ranked[1]?.score === ranked[0].score) return undefined;
  return ranked[0].payee;
}

function comparableMerchantTokens(value: string): readonly string[] {
  return normalizeDescription(value)
    .split(' ')
    .flatMap((token) => {
      const withoutCountrySuffix =
        token.length >= 6 && token.endsWith('ZA') ? token.slice(0, -2) : token;
      return withoutCountrySuffix.length >= 4 &&
        !GENERIC_MERCHANT_WORDS.has(withoutCountrySuffix) &&
        !LOCATION_EVIDENCE_WORDS.has(withoutCountrySuffix)
        ? [withoutCountrySuffix]
        : [];
    });
}

function isPrivateTransferDescriptor(value: string): boolean {
  const normalized = normalizeDescription(value);
  return (
    /\bEFT\b/.test(normalized) ||
    /\bBENEFICIARY\b/.test(normalized) ||
    /\b(?:PAYMENT|TRANSFER) (?:TO|FROM)\b/.test(normalized) ||
    /\b(?:IMMEDIATE|INSTANT|RTC) PAYMENT\b/.test(normalized) ||
    /\b(?:INTERNET|MOBILE) BANKING\b/.test(normalized) ||
    /\b(?:BANK|ACCOUNT) TRANSFER\b/.test(normalized) ||
    /\b(?:CASH SEND|SEND MONEY)\b/.test(normalized)
  );
}

function redactSensitiveFinancialText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, ' … ')
    .replace(/\b[A-Z]{2}\d{2}(?:\s?[A-Z0-9]{4}){3,7}(?:\s?[A-Z0-9]{1,2})?\b/gi, ' … ')
    .replace(/\b[A-Z]{4}ZA[A-Z0-9]{2}(?:[A-Z0-9]{3})?\b/gi, ' … ')
    .replace(/(?:\+27|0)(?:[\s()-]*\d){9}\b/g, ' … ')
    .replace(/\b\d{2,4}(?:[\s-]+\d{2,4}){2,}\b/g, ' … ')
    .replace(/\b(?=[A-Z0-9-]{7,}\b)(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)[A-Z0-9-]+\b/gi, ' … ')
    .replace(/\d{5,}/g, '…')
    .replace(/(?:\s*…\s*)+/g, ' … ')
    .trim();
}

function deterministicBrandKey(value: string): string | undefined {
  const tokens = normalizeDescription(value)
    .split(' ')
    .filter(
      (token) =>
        token &&
        !GENERIC_MERCHANT_WORDS.has(token) &&
        !LEGAL_ENTITY_WORDS.has(token) &&
        !LOCATION_EVIDENCE_WORDS.has(token),
    );
  if (!tokens.some((token) => !NON_DISTINCTIVE_BRAND_WORDS.has(token))) return undefined;
  const compact = tokens.join('');
  return compact.length >= 2 ? compact : undefined;
}

function hasTrailingLocation(value: string): boolean {
  const tokens = normalizeDescription(value).split(' ').filter(Boolean);
  return tokens.some((token, index) => index > 0 && LOCATION_EVIDENCE_WORDS.has(token));
}

function normalizedNameLength(value: string): number {
  return normalizeDescription(value).replace(/ /g, '').length;
}

/**
 * Keeps punctuation that is part of a compact brand mark while still applying
 * the same uppercase/redaction boundary as `normalizeDescription`. This makes
 * marks such as H&M and 3@1 useful AI evidence instead of reducing them to
 * empty one-character tokens.
 */
function normalizeMerchantMarks(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleUpperCase('en-ZA')
    .replace(/([A-Z0-9])\s*([@&+])\s*(?=[A-Z0-9])/g, '$1$2')
    .replace(/[^A-Z0-9@&+]+/g, ' ')
    .trim();
}

function isConnectedBrandMark(value: string): boolean {
  if (!/^[A-Z0-9]+(?:[@&+][A-Z0-9]+)+$/.test(value)) return false;
  if (/[A-Z]/.test(value)) return true;
  const digits = value.replace(/\D/g, '');
  return value.includes('@') && digits.length <= 4;
}

function compactMerchantKey(value: string): string | undefined {
  const compact = normalizeDescription(value).replace(/ /g, '');
  return compact.length >= 2 ? compact : undefined;
}

function compactCanonicalBrandKey(value: string): string | undefined {
  const tokens = normalizeDescription(value)
    .split(' ')
    .filter((token) => !GENERIC_MERCHANT_WORDS.has(token))
    .filter(Boolean);
  if (
    !tokens.some(
      (token) => !NON_DISTINCTIVE_BRAND_WORDS.has(token) && !LOCATION_EVIDENCE_WORDS.has(token),
    )
  ) {
    return undefined;
  }
  const compact = tokens.join('');
  return compact.length >= 2 ? compact : undefined;
}

function compactKeyAppears(value: string, key: string): boolean {
  const tokens = normalizeDescription(value).split(' ').filter(Boolean);
  for (let start = 0; start < tokens.length; start += 1) {
    let compact = '';
    for (let index = start; index < tokens.length && compact.length <= key.length; index += 1) {
      compact += tokens[index];
      if (compact === key) return true;
    }
  }
  return false;
}

function brandKeyAppears(value: string, key: string): boolean {
  if (compactKeyAppears(value, key)) return true;
  if (key.length < 4) return false;
  const tokens = normalizeDescription(value).split(' ').filter(Boolean);
  return tokens.some((token) =>
    RETAIL_FORMAT_PREFIXES.some((prefix) => token === `${prefix}${key}`),
  );
}
