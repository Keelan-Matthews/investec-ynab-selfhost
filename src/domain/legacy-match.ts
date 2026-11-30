import { Temporal } from './date.js';

export interface LegacyCandidate {
  readonly id: string;
  readonly date: string;
  readonly importId?: string;
  readonly payeeId?: string | null;
  readonly transferTransactionId?: string;
}

export interface LegacyIntentShape {
  readonly date: Temporal.PlainDate;
  readonly kind: 'transaction' | 'transfer';
  readonly importId: string;
  readonly transferPayeeId?: string;
}

export type LegacyMatch<T extends LegacyCandidate = LegacyCandidate> =
  | { readonly kind: 'none' }
  | { readonly kind: 'unique'; readonly candidate: T }
  | { readonly kind: 'ambiguous'; readonly candidateIds: readonly string[] };

/** Selects one closest compatible YNAB row without using user-owned payee/category fields. */
export function selectLegacyMatch<T extends LegacyCandidate>(
  intent: LegacyIntentShape,
  candidates: readonly T[],
): LegacyMatch<T> {
  const compatible = candidates
    .filter(
      (candidate) =>
        Boolean(candidate.transferTransactionId) === (intent.kind === 'transfer') &&
        (intent.kind !== 'transfer' || candidate.payeeId === intent.transferPayeeId),
    )
    .map((candidate) => ({
      candidate,
      distance: Math.abs(
        intent.date.until(Temporal.PlainDate.from(candidate.date), { largestUnit: 'day' }).days,
      ),
    }));
  if (compatible.length === 0) return { kind: 'none' };
  const exactImport = compatible.filter(({ candidate }) => candidate.importId === intent.importId);
  if (exactImport.length === 1) return { kind: 'unique', candidate: exactImport[0]!.candidate };
  if (exactImport.length > 1) {
    return {
      kind: 'ambiguous',
      candidateIds: exactImport.map(({ candidate }) => candidate.id).sort(),
    };
  }
  const closestDistance = Math.min(...compatible.map((candidate) => candidate.distance));
  const closest = compatible.filter((candidate) => candidate.distance === closestDistance);
  if (closest.length === 1) return { kind: 'unique', candidate: closest[0]!.candidate };
  return {
    kind: 'ambiguous',
    candidateIds: closest.map((candidate) => candidate.candidate.id).sort(),
  };
}
