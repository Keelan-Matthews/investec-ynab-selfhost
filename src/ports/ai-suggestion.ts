export interface SuggestionCandidate {
  readonly id: string;
  readonly name: string;
}

export interface MerchantSuggestion {
  readonly inputHash: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly merchantName: string;
  /** Branch/city text is retained for audit only and can never become a YNAB payee. */
  readonly branchOrLocation?: string;
  readonly payeeId?: string;
  readonly categoryId?: string;
  readonly confidence: number;
  readonly rationale: string;
  readonly sourceDomains: readonly string[];
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface MerchantSuggestionPort {
  suggest(input: {
    inputHash: string;
    merchantTokens: string;
    payees: readonly SuggestionCandidate[];
    categories: readonly SuggestionCandidate[];
    model: 'gpt-4o-mini-2024-07-18' | 'gpt-5.6-luna' | 'gpt-6-luna';
    webSearchEnabled: boolean;
    webSearchContext: 'low' | 'medium' | 'high';
    maxInputTokens: number;
    maxOutputTokens: number;
    /** Hard request budget supplied by the worker; optional enrichment must never delay core sync. */
    timeoutMs: number;
  }): Promise<MerchantSuggestion>;
}
