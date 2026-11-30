import type { SyncState } from './types.js';

const ALLOWED: Readonly<Record<SyncState, readonly SyncState[]>> = {
  observed_pending: [
    'observed_posted',
    'held_debit',
    'held_credit',
    'adopted_legacy',
    'intent_persisted',
    'suppressed',
    'quarantined',
  ],
  observed_posted: [
    'eligible',
    'held_debit',
    'held_credit',
    'baselined',
    'adopted_legacy',
    'intent_persisted',
    'suppressed',
    'quarantined',
  ],
  baselined: [],
  adopted_legacy: ['user_deleted'],
  held_debit: ['classified', 'adopted_legacy', 'intent_persisted', 'quarantined'],
  held_credit: ['classified', 'adopted_legacy', 'intent_persisted', 'suppressed', 'quarantined'],
  eligible: [
    'classified',
    'held_debit',
    'held_credit',
    'adopted_legacy',
    'intent_persisted',
    'retry_wait',
    'suppressed',
    'quarantined',
  ],
  classified: [
    'held_debit',
    'held_credit',
    'adopted_legacy',
    'intent_persisted',
    'retry_wait',
    'suppressed',
    'quarantined',
  ],
  intent_persisted: ['remotely_confirmed', 'adopted_legacy', 'retry_wait', 'quarantined'],
  remotely_confirmed: ['user_deleted'],
  retry_wait: [
    'eligible',
    'classified',
    'held_debit',
    'held_credit',
    'adopted_legacy',
    'intent_persisted',
    'suppressed',
    'quarantined',
  ],
  // A retry is an explicit, guarded operator or migration action. It is the
  // only path out of quarantine and never happens merely because a poll repeats.
  quarantined: ['retry_wait'],
  suppressed: ['user_deleted'],
  user_deleted: [],
};

const AUTOMATIC_TERMINAL_STATES: ReadonlySet<SyncState> = new Set([
  'baselined',
  'adopted_legacy',
  'remotely_confirmed',
  'quarantined',
  'suppressed',
  'user_deleted',
]);

export function canTransition(from: SyncState, to: SyncState): boolean {
  return ALLOWED[from].includes(to);
}

export function assertTransition(from: SyncState, to: SyncState): void {
  if (!canTransition(from, to)) throw new Error(`Illegal sync transition ${from} -> ${to}`);
}

export function allowedPriorStates(to: SyncState): readonly SyncState[] {
  return (Object.keys(ALLOWED) as SyncState[]).filter((from) => canTransition(from, to));
}

export function isAutomaticProcessingTerminal(state: SyncState): boolean {
  return AUTOMATIC_TERMINAL_STATES.has(state);
}
