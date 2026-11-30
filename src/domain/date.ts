import { Temporal } from '@js-temporal/polyfill';

export { Temporal };

export function parsePlainDate(input: string): Temporal.PlainDate {
  return Temporal.PlainDate.from(input);
}

export function withinCalendarDays(
  left: Temporal.PlainDate,
  right: Temporal.PlainDate,
  days: number,
): boolean {
  return Math.abs(left.until(right, { largestUnit: 'day' }).days) <= days;
}

export function overlappingDateChunks(
  from: Temporal.PlainDate,
  to: Temporal.PlainDate,
  windowDays: number,
  overlapDays: number,
): readonly { from: Temporal.PlainDate; to: Temporal.PlainDate }[] {
  if (!Number.isInteger(windowDays) || windowDays < 1) {
    throw new Error('windowDays must be a positive integer');
  }
  if (!Number.isInteger(overlapDays) || overlapDays < 0 || overlapDays >= windowDays) {
    throw new Error('overlapDays must be an integer smaller than windowDays');
  }
  if (Temporal.PlainDate.compare(from, to) > 0) return [];
  const chunks: Array<{ from: Temporal.PlainDate; to: Temporal.PlainDate }> = [];
  let cursor = from;
  while (Temporal.PlainDate.compare(cursor, to) <= 0) {
    const candidate = cursor.add({ days: windowDays - 1 });
    const end = Temporal.PlainDate.compare(candidate, to) > 0 ? to : candidate;
    chunks.push({ from: cursor, to: end });
    if (Temporal.PlainDate.compare(end, to) === 0) break;
    cursor = cursor.add({ days: windowDays - overlapDays });
  }
  return chunks;
}
