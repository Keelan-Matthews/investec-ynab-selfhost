import { overlappingDateChunks, type Temporal } from '../domain/date.js';

export interface BackfillPlan {
  readonly windowDays: number;
  readonly overlapDays: number;
  readonly chunks: readonly { from: Temporal.PlainDate; to: Temporal.PlainDate }[];
}

/**
 * Builds inclusive date windows that retain every valid transfer pair.
 * A maximum posting distance of N days spans N + 1 calendar dates.
 */
export function planBackfillChunks(
  from: Temporal.PlainDate,
  to: Temporal.PlainDate,
  maximumPostingDays: number,
): BackfillPlan {
  if (!Number.isInteger(maximumPostingDays) || maximumPostingDays < 0 || maximumPostingDays > 14) {
    throw new Error('maximumPostingDays must be an integer from 0 to 14');
  }
  const windowDays = Math.max(14, maximumPostingDays + 1);
  return {
    windowDays,
    overlapDays: maximumPostingDays,
    chunks: overlappingDateChunks(from, to, windowDays, maximumPostingDays),
  };
}
