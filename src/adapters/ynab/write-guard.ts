import type { RuntimeMode } from '../../domain/types.js';
import { SyncError } from '../../ports/runtime.js';
import type { YnabPort, YnabReconciliationPort } from '../../ports/ynab.js';

/** Defense-in-depth: only a live-mode adapter is physically capable of mutating YNAB. */
export function writeGuardedYnab(delegate: YnabPort, mode: RuntimeMode): YnabPort {
  return {
    fetchDelta: (lastKnowledgeOfServer) => delegate.fetchDelta(lastKnowledgeOfServer),
    findByImportId: (accountId, importId, sinceDate) =>
      delegate.findByImportId(accountId, importId, sinceDate),
    settlePending: async (input) => {
      if (mode !== 'live') {
        throw new SyncError(
          'DISABLED',
          false,
          `YNAB mutations are disabled in ${mode} mode`,
          'ynab.writeGuard',
        );
      }
      return await delegate.settlePending(input);
    },
    create: async (intent) => {
      if (mode !== 'live') {
        throw new SyncError(
          'DISABLED',
          false,
          `YNAB mutations are disabled in ${mode} mode`,
          'ynab.writeGuard',
        );
      }
      return await delegate.create(intent);
    },
  };
}

export function writeGuardedReconciliation(
  delegate: YnabReconciliationPort,
  mode: RuntimeMode,
): YnabReconciliationPort {
  return {
    getAccountBalance: (accountId) => delegate.getAccountBalance(accountId),
    listAccountTransactions: (accountId, sinceDate) =>
      delegate.listAccountTransactions(accountId, sinceDate),
    reconcileTransactions: async (transactionIds) => {
      if (mode !== 'live') {
        throw new SyncError(
          'DISABLED',
          false,
          `YNAB mutations are disabled in ${mode} mode`,
          'ynab.writeGuard',
        );
      }
      return await delegate.reconcileTransactions(transactionIds);
    },
  };
}
