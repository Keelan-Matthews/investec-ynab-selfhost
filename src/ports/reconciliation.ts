export type ReconciliationAccountOutcome =
  | 'reconciled'
  | 'already_reconciled'
  | 'balance_mismatch'
  | 'postflight_mismatch'
  | 'unsupported_precision';

export interface ReconciliationAccountResult {
  readonly investecAccountId: string;
  readonly ynabAccountId: string;
  readonly investecClearedBalance: bigint;
  readonly ynabClearedBalance: bigint;
  readonly outcome: ReconciliationAccountOutcome;
  readonly reconciledTransactions: number;
}

export interface WeeklyReconciliationReport {
  readonly period: string;
  readonly createdAt: string;
  readonly accounts: readonly ReconciliationAccountResult[];
}

export interface ReconciliationLedgerPort {
  getWeeklyReconciliation(
    namespace: string,
    period: string,
  ): Promise<WeeklyReconciliationReport | undefined>;
  putWeeklyReconciliation(namespace: string, report: WeeklyReconciliationReport): Promise<void>;
}
