import type { BankTransaction, MutationIntent } from '../domain/types.js';

export interface ClassificationContext {
  readonly namespace: string;
  readonly ynabAccountId: string;
  readonly importId: string;
  readonly defaultInflowPayeeName?: string;
}

export interface PayeeCategoryAdvisorPort {
  advise(
    transaction: BankTransaction,
    context: ClassificationContext,
  ): Promise<
    Pick<MutationIntent, 'payeeId' | 'payeeName' | 'categoryId'> & {
      readonly requiresAttention?: boolean;
      readonly attentionReason?: string;
    }
  >;
}
