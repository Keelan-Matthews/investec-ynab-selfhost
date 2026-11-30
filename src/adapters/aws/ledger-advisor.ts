import type { BankTransaction } from '../../domain/types.js';
import {
  isLocationQualifiedPayeeName,
  normalizeDescription,
  resolveExistingMerchantPayee,
  safePayeeName,
} from '../../domain/merchant.js';
import type {
  ClassificationContext,
  PayeeCategoryAdvisorPort,
} from '../../ports/classification.js';
import type { LedgerPort } from '../../ports/ledger.js';

export class LedgerPayeeCategoryAdvisor implements PayeeCategoryAdvisorPort {
  private readonly payeeCache = new Map<
    string,
    { readonly expiresAt: number; readonly value: Promise<readonly { id: string; name: string }[]> }
  >();

  constructor(private readonly ledger: LedgerPort) {}

  async advise(transaction: BankTransaction, context: ClassificationContext) {
    const description = normalizeDescription(transaction.description ?? '');
    const mapping = description
      ? await this.ledger.findPayeeMapping(context.namespace, context.ynabAccountId, description)
      : undefined;
    if (mapping?.approved && mapping.origin === 'manual') {
      return mappingAdvice(mapping);
    }
    const activePayees = await this.activePayees(context.namespace);
    const existingPayee = transaction.description
      ? resolveExistingMerchantPayee(transaction.description, activePayees)
      : undefined;
    const mappedPayee = mapping?.payeeId
      ? activePayees.find((payee) => payee.id === mapping.payeeId)
      : undefined;
    const mappingNeedsRootRepair = Boolean(
      existingPayee &&
      mappedPayee &&
      mappedPayee.id !== existingPayee.id &&
      isLocationQualifiedPayeeName(mappedPayee.name),
    );
    if (
      mapping?.approved &&
      !mappingNeedsRootRepair &&
      (mapping.origin === 'legacy_import' || (!mapping.origin && mapping.payeeId))
    ) {
      return mappingAdvice(mapping);
    }
    const learned = description
      ? await this.ledger.findLearnedClassification(
          context.namespace,
          context.ynabAccountId,
          description,
          transaction.direction,
        )
      : undefined;
    const payeeConflicted =
      learned?.payeeConflicted ?? Boolean(learned?.conflicted && !learned.payeeId);
    const categoryConflicted =
      learned?.categoryConflicted ?? Boolean(learned?.conflicted && learned.payeeId);
    if (learned?.payeeId && !payeeConflicted) {
      const learnedPayee = activePayees.find((payee) => payee.id === learned.payeeId);
      const repairedPayee =
        existingPayee &&
        learnedPayee &&
        existingPayee.id !== learnedPayee.id &&
        isLocationQualifiedPayeeName(learnedPayee.name)
          ? existingPayee
          : undefined;
      const learnedCategoryId =
        learned.categoryId ??
        (mapping?.approved && mapping.origin === 'ai' ? learned.categoryCorrectionId : undefined);
      return {
        payeeId: repairedPayee?.id ?? learned.payeeId,
        ...(learnedCategoryId ? { categoryId: learnedCategoryId } : { categoryId: null }),
        ...(categoryConflicted
          ? {
              requiresAttention: true,
              attentionReason: 'Conflicting approved category history',
            }
          : {}),
      };
    }
    if (existingPayee) {
      const learnedCategory = await this.ledger.findLearnedPayeeCategory(
        context.namespace,
        context.ynabAccountId,
        existingPayee.id,
        transaction.direction,
      );
      if (learnedCategory?.categoryId) {
        return { payeeId: existingPayee.id, categoryId: learnedCategory.categoryId };
      }
      return {
        payeeId: existingPayee.id,
        categoryId: null,
        requiresAttention: true,
        attentionReason: learnedCategory?.conflicted
          ? 'Conflicting or uncategorized approved payee category history'
          : 'Existing payee matched deterministically; category requires review',
      };
    }
    // AI-origin and provenance-less name-only mappings are weaker than a
    // unique active YNAB payee. Older releases did not persist provenance, so
    // this also repairs their accepted raw/location-bearing AI names without
    // weakening an explicit curated payee ID.
    if (mapping?.approved) return mappingAdvice(mapping);
    const fallbackPayee =
      transaction.direction === 'CREDIT' && context.defaultInflowPayeeName
        ? context.defaultInflowPayeeName
        : safePayeeName(transaction.description);
    return {
      ...(fallbackPayee ? { payeeName: fallbackPayee } : {}),
      categoryId: null,
      requiresAttention: true,
      attentionReason: learned?.conflicted
        ? 'Conflicting approved classification history'
        : 'No approved deterministic classification',
    };
  }

  private activePayees(namespace: string) {
    const cached = this.payeeCache.get(namespace);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const value = this.ledger
      .getYnabSuggestionCandidates(namespace)
      .then((candidates) => candidates.payees)
      .catch((error: unknown) => {
        this.payeeCache.delete(namespace);
        throw error;
      });
    this.payeeCache.set(namespace, { expiresAt: Date.now() + 60_000, value });
    return value;
  }
}

function mappingAdvice(mapping: {
  readonly payeeId?: string;
  readonly payeeName?: string;
  readonly categoryId?: string;
}) {
  return {
    ...(mapping.payeeId ? { payeeId: mapping.payeeId } : {}),
    ...(mapping.payeeName ? { payeeName: mapping.payeeName } : {}),
    ...(mapping.categoryId ? { categoryId: mapping.categoryId } : { categoryId: null }),
  };
}
