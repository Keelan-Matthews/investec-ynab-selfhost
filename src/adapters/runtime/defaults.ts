import { Temporal } from '../../domain/date.js';
import type { PayeeCategoryAdvisorPort } from '../../ports/classification.js';
import type { Clock, Logger, Metrics, Sleeper } from '../../ports/runtime.js';

export const systemClock: Clock = { now: () => Temporal.Now.instant() };
export const timerSleeper: Sleeper = {
  sleep: async (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};
export const consoleLogger: Logger = {
  info: (message, context = {}) =>
    console.info(JSON.stringify({ level: 'INFO', message, ...context })),
  warn: (message, context = {}) =>
    console.warn(JSON.stringify({ level: 'WARN', message, ...context })),
  error: (message, context = {}) =>
    console.error(JSON.stringify({ level: 'ERROR', message, ...context })),
};
export const noopMetrics: Metrics = { increment: () => undefined, timing: () => undefined };
export const disabledAdvisor: PayeeCategoryAdvisorPort = {
  advise: async (transaction) => ({
    payeeName: safePayee(transaction.description),
    categoryId: null,
  }),
};

function safePayee(description?: string): string | undefined {
  if (!description) return undefined;
  return (
    description
      .replace(/[\d]{5,}/g, '…')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || undefined
  );
}
