import { AsyncLocalStorage } from 'node:async_hooks';
import type { TokenUsage } from '../shared/swarmTypes.js';
import { emptyTokenUsage, estimateCallCostUsd } from './tokenPricing.js';

export function emptyRunUsage() {
  return {tokens: emptyTokenUsage(), cost: 0, models: new Set<string>(), partial: false};
}

export const runUsage = new AsyncLocalStorage<ReturnType<typeof emptyRunUsage>>();

export function recordModelUsage(model: string, usage?: TokenUsage, providerCost?: number) {
  const run = runUsage.getStore();
  if (!run) return;
  run.models.add(model);
  if (!usage) { run.partial = true; return; }
  run.tokens.inputTokens += usage.inputTokens;
  run.tokens.cachedInputTokens += usage.cachedInputTokens;
  run.tokens.outputTokens += usage.outputTokens;
  run.cost += typeof providerCost === 'number' && Number.isFinite(providerCost) && providerCost >= 0
    ? providerCost : estimateCallCostUsd(model, usage);
}
