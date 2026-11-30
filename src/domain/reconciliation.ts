import type { Temporal } from '@js-temporal/polyfill';

export function reconciliationPeriod(
  now: Temporal.Instant,
  timezone: string,
  weekday: number,
  localHour: number,
): string | undefined {
  const local = now.toZonedDateTimeISO(timezone);
  // Do not consume the week's reconciliation before its scheduled local time.
  // Once that time has passed, a missed Sunday can still be caught up on the
  // following Monday through Saturday.
  if (local.dayOfWeek === weekday && local.hour < localHour) return undefined;
  let periodStart = local.toPlainDate().subtract({ days: local.dayOfWeek - 1 });
  if (local.dayOfWeek < weekday) {
    periodStart = periodStart.subtract({ days: 7 });
  }
  return periodStart.toString();
}

export function balancesMatchToCent(left: bigint, right: bigint): boolean {
  return left % 10n === 0n && right % 10n === 0n && left === right;
}

export function hasCentPrecision(value: bigint): boolean {
  return value % 10n === 0n;
}
