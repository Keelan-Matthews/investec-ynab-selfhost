import { createHash } from 'node:crypto';

import type { Temporal } from '@js-temporal/polyfill';

import type { BankTransaction, SourceIdentity } from './types.js';

export class IdentityError extends Error {}

/**
 * INV1 + 31 base64url digest characters is exactly YNAB's 36-character import ID limit.
 * The source tuple is deliberately immutable: account ID, NUL separator, posted UUID.
 */
export function createSourceIdentity(accountId: string, uuid: string): SourceIdentity {
  if (!accountId.trim() || !uuid.trim()) throw new IdentityError('accountId and uuid are required');
  const source = `${accountId}\0${uuid}`;
  const digest = createHash('sha256').update(source, 'utf8').digest('base64url');
  const importId = `INV1:${digest.slice(0, 31)}`;
  if (importId.length !== 36) throw new IdentityError('Generated invalid import ID length');
  return { accountId, uuid, key: source, importId, scheme: 'provider_uuid' };
}

/**
 * Versioned identity for provider rows which do not expose a UUID/posting order.
 * The date remains part of the identity so two otherwise identical purchases on
 * different days survive. A separate date-free match signature links a pending
 * observation to a posted revision when Investec moves the date at settlement.
 */
export function createFallbackSourceIdentity(
  transaction: BankTransaction,
  date: Temporal.PlainDate = transaction.transactionDate,
): SourceIdentity {
  if (!transaction.accountId.trim()) throw new IdentityError('accountId is required');
  const tuple = [
    'fallback-v1',
    transaction.accountId,
    transaction.direction,
    transaction.amount.toString(),
    transaction.currency,
    date.toString(),
    canonicalProviderText(transaction.description),
    canonicalProviderText(transaction.reference),
  ].join('\0');
  const digest = createHash('sha256').update(tuple, 'utf8').digest('base64url');
  const uuid = `fallback-v1:${digest}`;
  const key = `${transaction.accountId}\0${uuid}`;
  const importId = `INV2:${digest.slice(0, 31)}`;
  if (importId.length !== 36) throw new IdentityError('Generated invalid fallback import ID');
  return {
    accountId: transaction.accountId,
    uuid,
    key,
    importId,
    scheme: 'fallback_v1',
  };
}

export function fallbackMatchSignature(transaction: BankTransaction): string {
  return [
    'pending-match-v1',
    transaction.accountId,
    transaction.direction,
    transaction.amount.toString(),
    transaction.currency,
    canonicalProviderText(transaction.description),
    canonicalProviderText(transaction.reference),
  ].join('\0');
}

/**
 * Pending card descriptions can gain or lose processor punctuation when they post
 * (for example `YOCO CHANCE` becoming `YOCO *CHANCE`). This secondary signature
 * deliberately ignores punctuation and provider references, while retaining the
 * account, direction, exact amount, and currency. Date distance and ambiguity are
 * still checked by the ledger before a pending row can be promoted.
 */
export function relaxedPendingMatchSignature(transaction: BankTransaction): string {
  return [
    'pending-match-v2',
    transaction.accountId,
    transaction.direction,
    transaction.amount.toString(),
    transaction.currency,
    canonicalPendingMerchant(transaction.description),
  ].join('\0');
}

/**
 * Coarse collision-detection key for providers that replace the entire display
 * description at settlement. This deliberately contains no merchant text and
 * therefore can never authorize a merge; finding any unmatched pending row in
 * this partition makes the posted revision ambiguous and fails closed.
 */
export function descriptionAgnosticPendingMatchSignature(transaction: BankTransaction): string {
  return [
    'pending-match-v3',
    transaction.accountId,
    transaction.direction,
    transaction.amount.toString(),
    transaction.currency,
  ].join('\0');
}

/**
 * Positive evidence that may link two provider revisions without relying on
 * amount alone. Each signature is deliberately independent: punctuation-only
 * merchant drift or an exact provider reference can prove correlation, while
 * generic banking/location text cannot.
 */
export function pendingPositiveEvidenceSignatures(transaction: BankTransaction): readonly string[] {
  const signatures = new Set<string>();
  const exactDescription = canonicalProviderText(transaction.description);
  const relaxedDescription = canonicalPendingMerchantEvidence(transaction.description);
  if (isMeaningfulMerchantEvidence(exactDescription, relaxedDescription)) {
    signatures.add(`description-exact\0${exactDescription}`);
    signatures.add(`description-relaxed\0${relaxedDescription}`);
  }
  const reference = canonicalProviderText(transaction.reference);
  if (isMeaningfulReferenceEvidence(reference)) {
    signatures.add(`reference-exact\0${reference}`);
  }
  return [...signatures];
}

export function hasPositivePendingMatchEvidence(
  left: BankTransaction,
  right: BankTransaction,
): boolean {
  const evidence = new Set(pendingPositiveEvidenceSignatures(left));
  return pendingPositiveEvidenceSignatures(right).some((signature) => evidence.has(signature));
}

/**
 * Investec can replace a card descriptor's branch/location suffix when a pending
 * row posts. It also occasionally truncates a word or changes apostrophe
 * encoding. This comparison ignores those unstable details while retaining a
 * distinctive merchant root. The ledger separately enforces exact account,
 * direction, amount, currency, and bounded date proximity.
 */
export function hasMerchantRootMatchEvidence(
  left: BankTransaction,
  right: BankTransaction,
): boolean {
  const leftTokens = merchantRootTokens(left.description);
  const rightTokens = merchantRootTokens(right.description);
  if (leftTokens.length === 0 || rightTokens.length === 0) return false;
  if (
    leftTokens.length === rightTokens.length &&
    leftTokens.every((token, index) => tokensEquivalent(token, rightTokens[index]))
  ) {
    return true;
  }
  // A stable two-token prefix can prove the same merchant when the card
  // processor appends or replaces a branch suffix at settlement. The ledger
  // separately requires exact account, direction, amount, currency, and a
  // unique nearest date before it permits a promotion.
  let sharedPrefix = 0;
  const shortest = Math.min(leftTokens.length, rightTokens.length);
  while (
    sharedPrefix < shortest &&
    tokensEquivalent(leftTokens[sharedPrefix]!, rightTokens[sharedPrefix])
  ) {
    sharedPrefix += 1;
  }
  return sharedPrefix >= 2;
}

/** Additional settlement evidence, never used to merge two pending observations. */
export function hasCardDescriptorFieldEvidence(
  pending: BankTransaction,
  posted: BankTransaction,
): boolean {
  if (
    pending.status !== 'PENDING' ||
    posted.status !== 'POSTED' ||
    !pending.transactionDate.equals(posted.transactionDate) ||
    descriptionAgnosticPendingMatchSignature(pending) !==
      descriptionAgnosticPendingMatchSignature(posted)
  )
    return false;
  const raw = pending.description?.trim() ?? '';
  const settled = canonicalPendingMerchant(posted.description);
  // Some terminals pad the merchant field before the location column. Do not
  // guess the field boundary from the first word of an ordinary descriptor.
  const merchant =
    raw.length > 25 && / {3}$/.test(raw.slice(0, 25)) && /\S/.test(raw[25]!)
      ? raw.slice(0, 25).trimEnd()
      : undefined;
  if (
    merchant &&
    merchantRootTokens(merchant).length &&
    settled.startsWith(canonicalPendingMerchant(merchant) + ' ')
  )
    return true;
  // A numbered store can retain its full terminal label even when its place
  // name is cut short. Keep the initial and store number as part of the key.
  const label = canonicalPendingMerchant(raw).match(/^([A-Z] [A-Z]{3,} \d{3,6}) /)?.[1];
  return Boolean(label && settled.startsWith(label + ' '));
}

const GENERIC_PENDING_TOKENS = new Set([
  'ACCOUNT',
  'CARD',
  'CREDIT',
  'DEBIT',
  'ECOMMERCE',
  'MERCHANT',
  'ONLINE',
  'PAYMENT',
  'PENDING',
  'POS',
  'PURCHASE',
  'SETTLED',
  'TRANSACTION',
  'TRANSFER',
  'VISA',
  'MASTERCARD',
  'ZA',
  'ZAF',
  'SOUTH',
  'AFRICA',
  'COM',
  'NET',
  'ORG',
  'US',
  'UK',
  'GB',
  'IE',
  'EU',
  'AU',
  'CA',
]);

const LOCATION_ONLY_TOKENS = new Set([
  'CAPE',
  'CENTURION',
  'CITY',
  'DURBAN',
  'FOURWAY',
  'FOURWAYS',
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
  'WATERKLOOF',
]);

const MERCHANT_ROOT_NOISE = new Set([
  ...GENERIC_PENDING_TOKENS,
  ...LOCATION_ONLY_TOKENS,
  'CAFE',
  'COFFEE',
  'MARKET',
  'MY',
  'OUR',
  'RESTAURANT',
  'SHOP',
  'STORE',
  'THE',
  'YOUR',
]);

function isMeaningfulMerchantEvidence(exact: string, relaxed: string): boolean {
  if (/\b(?:H\s*&\s*M|3\s*@\s*1)\b/.test(exact)) return true;
  const distinctive = relaxed
    .split(' ')
    .filter(
      (token) =>
        token &&
        !/^\d+$/.test(token) &&
        !GENERIC_PENDING_TOKENS.has(token) &&
        !LOCATION_ONLY_TOKENS.has(token),
    );
  return distinctive.join('').length >= 3 && distinctive.some((token) => /[A-Z]/.test(token));
}

function isMeaningfulReferenceEvidence(reference: string): boolean {
  const compact = reference.replace(/[^A-Z0-9]/g, '');
  return (
    compact.length >= 6 &&
    !/^0+$/.test(compact) &&
    !['UNKNOWN', 'NOTPROVIDED', 'REFERENCE', 'PENDING'].includes(compact)
  );
}

function canonicalPendingMerchantEvidence(value: string | undefined): string {
  return canonicalPendingMerchant(value)
    .split(' ')
    .filter((token) => token && !GENERIC_PENDING_TOKENS.has(token))
    .join(' ');
}

function canonicalProviderText(value: string | undefined): string {
  return decodeProviderEntities(value ?? '')
    .normalize('NFKC')
    .trim()
    .replace(/\s+/g, ' ')
    .toLocaleUpperCase('en-ZA');
}

function canonicalPendingMerchant(value: string | undefined): string {
  return canonicalProviderText(value)
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function merchantRootTokens(value: string | undefined): readonly string[] {
  const tokens = canonicalPendingMerchant(value).split(' ').filter(Boolean);
  const possessiveNormalized: string[] = [];
  for (const token of tokens) {
    if (token === 'S' && possessiveNormalized.length > 0) {
      possessiveNormalized[possessiveNormalized.length - 1] += 'S';
    } else {
      possessiveNormalized.push(token);
    }
  }
  const meaningful = possessiveNormalized.filter(
    (token) => token.length >= 3 && !/^\d+$/.test(token) && !MERCHANT_ROOT_NOISE.has(token),
  );
  // Providers often repeat the merchant in a domain suffix, such as
  // `OPENAI OPENAI COM`. Repetition is not separate merchant evidence.
  return meaningful.filter((token, index) => index === 0 || token !== meaningful[index - 1]);
}

function tokensEquivalent(left: string, right: string | undefined): boolean {
  if (!right) return false;
  if (left === right) return true;
  const shortest = Math.min(left.length, right.length);
  return (
    shortest >= 3 &&
    (left.startsWith(right) ||
      right.startsWith(left) ||
      (shortest >= 6 && boundedEditDistance(left, right, 1) <= 1))
  );
}

function boundedEditDistance(left: string, right: string, maximum: number): number {
  if (Math.abs(left.length - right.length) > maximum) return maximum + 1;
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let row = 1; row <= left.length; row += 1) {
    const current = [row];
    let rowMinimum = current[0]!;
    for (let column = 1; column <= right.length; column += 1) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1;
      const value = Math.min(
        previous[column]! + 1,
        current[column - 1]! + 1,
        previous[column - 1]! + cost,
      );
      current.push(value);
      rowMinimum = Math.min(rowMinimum, value);
    }
    if (rowMinimum > maximum) return maximum + 1;
    previous = current;
  }
  return previous[right.length]!;
}

function decodeProviderEntities(value: string): string {
  return value.replace(/&apos;|&#0*39;|&#x0*27;/gi, "'").replace(/&amp;/gi, '&');
}
