import {
  balancesMatchToCent,
  hasCentPrecision,
  reconciliationPeriod,
} from '../domain/reconciliation.js';
import type { SyncConfig } from '../domain/types.js';
import type { InvestecBalancePort } from '../ports/investec.js';
import type {
  ReconciliationLedgerPort,
  WeeklyReconciliationReport,
} from '../ports/reconciliation.js';
import type { Clock, Logger, Metrics } from '../ports/runtime.js';
import type { YnabReconciliationPort } from '../ports/ynab.js';
import { Temporal } from '../domain/date.js';

const MAX_RECONCILED_TRANSACTIONS_PER_ACCOUNT = 500;

export class WeeklyReconciler {
  constructor(
    private readonly dependencies: {
      readonly investec: InvestecBalancePort;
      readonly ynab: YnabReconciliationPort;
      readonly ledger: ReconciliationLedgerPort;
      readonly clock: Clock;
      readonly logger: Logger;
      readonly metrics: Metrics;
    },
  ) {}

  async runIfDue(
    config: SyncConfig,
    namespace: string,
  ): Promise<WeeklyReconciliationReport | undefined> {
    const policy = config.weeklyReconciliation;
    if (config.mode !== 'live' || !policy?.enabled) return undefined;
    const period = reconciliationPeriod(
      this.dependencies.clock.now(),
      config.sourceTimezone,
      policy.weekday,
      policy.localHour,
    );
    if (!period) return undefined;
    const previous = await this.dependencies.ledger.getWeeklyReconciliation(namespace, period);
    if (previous) {
      const retryableMismatch = previous.accounts.some(
        (account) =>
          account.outcome === 'balance_mismatch' || account.outcome === 'postflight_mismatch',
      );
      const attemptedToday =
        Temporal.Instant.from(previous.createdAt)
          .toZonedDateTimeISO(config.sourceTimezone)
          .toPlainDate()
          .toString() ===
        this.dependencies.clock
          .now()
          .toZonedDateTimeISO(config.sourceTimezone)
          .toPlainDate()
          .toString();
      if (!retryableMismatch || attemptedToday) return undefined;
    }

    const accounts = [];
    for (const mapping of config.accountMappings.filter((candidate) => candidate.enabled)) {
      const [investec, ynab] = await Promise.all([
        this.dependencies.investec.getBalance(mapping.investecAccountId),
        this.dependencies.ynab.getAccountBalance(mapping.ynabAccountId),
      ]);
      if (
        investec.accountId !== mapping.investecAccountId ||
        investec.currency !== mapping.currency ||
        ynab.accountId !== mapping.ynabAccountId ||
        ynab.currency !== mapping.currency ||
        ynab.closed ||
        ynab.deleted
      ) {
        throw new Error('Weekly reconciliation received an inconsistent account snapshot');
      }

      // Investec currentBalance is the posted ledger balance, not the
      // available balance after card authorisations. Compare it directly to
      // YNAB's cleared balance. Pending purchases belong only to YNAB's working
      // balance and must never be used to make two posted balances agree.
      const investecClearedBalance = investec.currentBalance;

      if (
        !hasCentPrecision(investec.currentBalance) ||
        !hasCentPrecision(ynab.unclearedBalance) ||
        !hasCentPrecision(ynab.clearedBalance)
      ) {
        accounts.push({
          investecAccountId: mapping.investecAccountId,
          ynabAccountId: mapping.ynabAccountId,
          investecClearedBalance,
          ynabClearedBalance: ynab.clearedBalance,
          outcome: 'unsupported_precision' as const,
          reconciledTransactions: 0,
        });
        continue;
      }
      if (!balancesMatchToCent(investecClearedBalance, ynab.clearedBalance)) {
        accounts.push({
          investecAccountId: mapping.investecAccountId,
          ynabAccountId: mapping.ynabAccountId,
          investecClearedBalance,
          ynabClearedBalance: ynab.clearedBalance,
          outcome: 'balance_mismatch' as const,
          reconciledTransactions: 0,
        });
        continue;
      }

      const transactions = await this.dependencies.ynab.listAccountTransactions(
        mapping.ynabAccountId,
        ynab.lastReconciledAt?.slice(0, 10),
      );
      const transactionIds = transactions
        .filter((transaction) => !transaction.deleted && transaction.cleared === 'cleared')
        .map((transaction) => transaction.id);
      if (transactionIds.length > MAX_RECONCILED_TRANSACTIONS_PER_ACCOUNT) {
        throw new Error('Weekly reconciliation transaction safety ceiling exceeded');
      }
      // Re-read both providers immediately before the mutation. A settlement,
      // user edit, or import on either side turns this into a safe no-op.
      const [investecPreflight, ynabPreflight] = await Promise.all([
        this.dependencies.investec.getBalance(mapping.investecAccountId),
        this.dependencies.ynab.getAccountBalance(mapping.ynabAccountId),
      ]);
      const investecPreflightClearedBalance = investecPreflight.currentBalance;
      if (
        investecPreflight.accountId !== mapping.investecAccountId ||
        investecPreflight.currency !== mapping.currency ||
        ynabPreflight.accountId !== mapping.ynabAccountId ||
        ynabPreflight.currency !== mapping.currency ||
        ynabPreflight.closed ||
        ynabPreflight.deleted ||
        !balancesMatchToCent(investecPreflightClearedBalance, ynabPreflight.clearedBalance)
      ) {
        accounts.push({
          investecAccountId: mapping.investecAccountId,
          ynabAccountId: mapping.ynabAccountId,
          investecClearedBalance: investecPreflightClearedBalance,
          ynabClearedBalance: ynabPreflight.clearedBalance,
          outcome: 'balance_mismatch' as const,
          reconciledTransactions: 0,
        });
        continue;
      }
      const reconciledTransactions =
        await this.dependencies.ynab.reconcileTransactions(transactionIds);
      const [investecPostflight, ynabPostflight] = await Promise.all([
        this.dependencies.investec.getBalance(mapping.investecAccountId),
        this.dependencies.ynab.getAccountBalance(mapping.ynabAccountId),
      ]);
      const investecPostflightClearedBalance = investecPostflight.currentBalance;
      const postflightMatches = balancesMatchToCent(
        investecPostflightClearedBalance,
        ynabPostflight.clearedBalance,
      );
      accounts.push({
        investecAccountId: mapping.investecAccountId,
        ynabAccountId: mapping.ynabAccountId,
        investecClearedBalance: investecPostflightClearedBalance,
        ynabClearedBalance: ynabPostflight.clearedBalance,
        outcome: !postflightMatches
          ? ('postflight_mismatch' as const)
          : transactionIds.length > 0
            ? ('reconciled' as const)
            : ('already_reconciled' as const),
        reconciledTransactions,
      });
    }

    const report: WeeklyReconciliationReport = {
      period,
      createdAt: this.dependencies.clock.now().toString(),
      accounts,
    };
    await this.dependencies.ledger.putWeeklyReconciliation(namespace, report);
    const reconciled = accounts.reduce((sum, account) => sum + account.reconciledTransactions, 0);
    const reconciledAccounts = accounts.filter(
      (account) => account.outcome === 'reconciled' || account.outcome === 'already_reconciled',
    ).length;
    const mismatches = accounts.filter(
      (account) =>
        account.outcome === 'balance_mismatch' || account.outcome === 'postflight_mismatch',
    ).length;
    this.dependencies.metrics.increment('AccountsReconciled', reconciledAccounts);
    if (mismatches > 0) this.dependencies.metrics.increment('ReconciliationMismatch', mismatches);
    this.dependencies.logger.info('Completed weekly reconciliation check', {
      period,
      accounts: accounts.length,
      reconciledTransactions: reconciled,
      mismatches,
    });
    return report;
  }
}
