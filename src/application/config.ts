import type { AccountMapping, SyncConfig } from '../domain/types.js';
import { Temporal } from '../domain/date.js';

export function accountMappingFor(
  config: SyncConfig,
  investecAccountId: string,
): AccountMapping | undefined {
  return config.accountMappings.find(
    (mapping) => mapping.investecAccountId === investecAccountId && mapping.enabled,
  );
}

export function assertConfiguration(config: SyncConfig): void {
  if (!config.tenantId || !config.planId || !config.deploymentEpoch) {
    throw new Error('tenantId, planId, and deploymentEpoch are required');
  }
  const bankIds = new Set<string>();
  const ynabIds = new Set<string>();
  for (const mapping of config.accountMappings) {
    if (!mapping.investecAccountId.trim() || !mapping.ynabAccountId.trim()) {
      throw new Error('Account mapping IDs must be non-blank');
    }
    if (!/^[A-Z]{3}$/.test(mapping.currency)) {
      throw new Error('Account mapping currency must be an uppercase ISO currency code');
    }
    if (bankIds.has(mapping.investecAccountId) || ynabIds.has(mapping.ynabAccountId)) {
      throw new Error('Account mappings must be one-to-one');
    }
    bankIds.add(mapping.investecAccountId);
    ynabIds.add(mapping.ynabAccountId);
  }
  const enabledMappings = new Map(
    config.accountMappings
      .filter((mapping) => mapping.enabled)
      .map((mapping) => [mapping.investecAccountId, mapping]),
  );
  if (config.mode !== 'paused' && enabledMappings.size === 0) {
    throw new Error('Shadow and live modes require at least one enabled account mapping');
  }
  if (
    new Set(
      config.accountMappings
        .filter((mapping) => mapping.enabled)
        .map((mapping) => mapping.currency),
    ).size > 1
  ) {
    throw new Error('A YNAB plan must use one configured account currency');
  }
  const routeKeys = new Set<string>();
  for (const route of config.transferRoutes) {
    const source = enabledMappings.get(route.sourceInvestecAccountId);
    const destination = enabledMappings.get(route.destinationInvestecAccountId);
    if (!source || !destination) throw new Error('Transfer routes must reference enabled mappings');
    if (source === destination || source.ynabAccountId === destination.ynabAccountId) {
      throw new Error('Transfer routes cannot be self-transfers');
    }
    if (route.currency !== source.currency || route.currency !== destination.currency) {
      throw new Error('Transfer route currency must match both account mappings');
    }
    if (
      !Number.isInteger(route.maximumPostingDays) ||
      route.maximumPostingDays < 0 ||
      route.maximumPostingDays > 14
    ) {
      throw new Error('Transfer route maximumPostingDays must be an integer from 0 to 14');
    }
    if (
      !route.evidenceAliases?.length ||
      route.evidenceAliases.some(
        (alias) => normalizeEvidenceAlias(alias).replaceAll(' ', '').length < 3,
      )
    ) {
      throw new Error(
        'Transfer routes require evidence aliases containing at least three letters or digits',
      );
    }
    const routeKey = `${route.sourceInvestecAccountId}\0${route.destinationInvestecAccountId}`;
    if (routeKeys.has(routeKey)) throw new Error('Transfer routes must be unique by direction');
    routeKeys.add(routeKey);
    if (source.onBudget !== destination.onBudget && !route.trackingCategoryId) {
      throw new Error('Budget-to-tracking routes require an explicit category');
    }
    if (source.onBudget === destination.onBudget && route.trackingCategoryId) {
      throw new Error('Same-budget transfer routes must not specify a category');
    }
  }
  const externalRouteKeys = new Set<string>();
  for (const route of config.externalTransferRoutes ?? []) {
    const source = enabledMappings.get(route.sourceInvestecAccountId);
    if (!source)
      throw new Error('External transfer routes must reference an enabled source mapping');
    if (route.destinationYnabAccountId === source.ynabAccountId) {
      throw new Error('External transfer routes cannot be self-transfers');
    }
    if (route.currency !== source.currency) {
      throw new Error('External transfer route currency must match its source mapping');
    }
    if (!route.trackingCategoryId.trim()) {
      throw new Error('External transfer routes require an explicit tracking category');
    }
    if (!route.evidenceAliases.some((alias) => alias.trim().length > 0)) {
      throw new Error('External transfer routes require non-empty evidence aliases');
    }
    const routeKey = `${route.sourceInvestecAccountId}\0${route.destinationYnabAccountId}`;
    if (externalRouteKeys.has(routeKey)) {
      throw new Error('External transfer routes must be unique by direction');
    }
    externalRouteKeys.add(routeKey);
  }
  if (config.defaultInflowPayeeName !== undefined && !config.defaultInflowPayeeName.trim()) {
    throw new Error('defaultInflowPayeeName cannot be blank');
  }
  const ai = config.aiSuggestions;
  if (ai.model !== 'gpt-4o-mini-2024-07-18' && ai.model !== 'gpt-6-luna') {
    throw new Error('Only the approved low-cost structured-output models are permitted');
  }
  if (
    ai.webSearchModel !== undefined &&
    ai.webSearchModel !== 'gpt-5.6-luna' &&
    ai.webSearchModel !== 'gpt-6-luna'
  ) {
    throw new Error('Only the approved Luna web-search models are permitted');
  }
  if (
    ai.maxSuggestionsPerRun < 0 ||
    ai.maxSuggestionsPerRun > 20 ||
    ai.maxMonthlyUsd < 0 ||
    ai.maxMonthlyUsd > 10 ||
    ai.maxInputTokens < 1 ||
    ai.maxInputTokens > 2_000 ||
    ai.maxOutputTokens < 1 ||
    ai.maxOutputTokens > 500
  ) {
    throw new Error('AI suggestion safety limits are outside the permitted bounds');
  }
  if (ai.webSearchEnabled && !ai.enabled) {
    throw new Error('AI web search cannot be enabled while AI suggestions are disabled');
  }
  if (!['low', 'medium', 'high'].includes(ai.webSearchContext)) {
    throw new Error('AI web-search context must be low, medium, or high');
  }
  if (ai.enabled && (ai.maxSuggestionsPerRun === 0 || ai.maxMonthlyUsd === 0)) {
    throw new Error('Enabled AI suggestions require positive per-run and monthly limits');
  }
  if (
    !Number.isInteger(config.maxMutationsPerRun) ||
    config.maxMutationsPerRun < 1 ||
    config.maxMutationsPerRun > 20 ||
    !Number.isInteger(config.overlapDays) ||
    config.overlapDays < 1 ||
    config.overlapDays > 31 ||
    config.maxTransactionMilliunits < 1n
  ) {
    throw new Error('Transaction safety limits are outside hard bounds');
  }
  if (config.maxTransactionMilliunits > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("Transaction limit must fit YNAB's JSON safe integer representation");
  }
  try {
    Temporal.Now.zonedDateTimeISO(config.sourceTimezone);
  } catch {
    throw new Error('sourceTimezone must be a valid IANA timezone');
  }
  const weekly = config.weeklyReconciliation;
  if (
    weekly &&
    (!Number.isInteger(weekly.weekday) ||
      weekly.weekday < 1 ||
      weekly.weekday > 7 ||
      !Number.isInteger(weekly.localHour) ||
      weekly.localHour < 0 ||
      weekly.localHour > 23)
  ) {
    throw new Error('Weekly reconciliation requires an ISO weekday and local hour');
  }
  if (config.mode === 'live' && !config.liveBaselineComplete) {
    throw new Error('Live writes are blocked until the final n8n baseline is complete');
  }
}

function normalizeEvidenceAlias(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleUpperCase('en-ZA')
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}
