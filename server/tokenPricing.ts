import {
  GEMINI_EMBEDDING_MODEL,
  GEMINI_FLASH_LITE_MODEL,
  GEMINI_HYDROGEN_MODEL,
  GEMINI_NEON_MODEL,
} from '../shared/models.js';
import type { ModelCallCost, TokenUsage } from '../shared/swarmTypes.js';

export interface ModelRatePerMillion {
  input: number;
  output: number;
  cachedInput: number;
}

// December 2026 Gemini API Standard Tier pricing (USD per 1M tokens).
export const MODEL_RATES_PER_MILLION: Record<string, ModelRatePerMillion> = {
  [GEMINI_NEON_MODEL]: { input: 3.0, output: 15.0, cachedInput: 0.15 },
  [GEMINI_HYDROGEN_MODEL]: { input: 1.5, output: 7.5, cachedInput: 0.075 },
  'gemini-3.5-flash': { input: 1.5, output: 9.0, cachedInput: 0.15 },
  [GEMINI_FLASH_LITE_MODEL]: { input: 0.3, output: 2.5, cachedInput: 0.03 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cachedInput: 0.025 },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.03 },
  [GEMINI_EMBEDDING_MODEL]: { input: 0.15, output: 0, cachedInput: 0 },
};

export function emptyTokenUsage(): TokenUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

export function estimateCallCostUsd(model: string, usage: Partial<TokenUsage>): number {
  const rate = MODEL_RATES_PER_MILLION[model] ?? MODEL_RATES_PER_MILLION['gemini-3.5-flash'];
  const totalIn = Math.max(0, Number(usage.inputTokens ?? 0));
  const cachedIn = Math.min(totalIn, Math.max(0, Number(usage.cachedInputTokens ?? 0)));
  const uncachedIn = Math.max(0, totalIn - cachedIn);
  const out = Math.max(0, Number(usage.outputTokens ?? 0));
  const cost =
    (uncachedIn / 1_000_000) * rate.input +
    (cachedIn / 1_000_000) * rate.cachedInput +
    (out / 1_000_000) * rate.output;
  return Number(cost.toFixed(6));
}

export function sumTokenUsage(calls: readonly Pick<ModelCallCost, 'usage' | 'costUsd'>[]): {
  usage: TokenUsage;
  costUsd: number;
} {
  const usage = emptyTokenUsage();
  let costUsd = 0;
  for (const call of calls) {
    usage.inputTokens += call.usage.inputTokens;
    usage.cachedInputTokens += call.usage.cachedInputTokens;
    usage.outputTokens += call.usage.outputTokens;
    costUsd += call.costUsd;
  }
  return { usage, costUsd: Number(costUsd.toFixed(6)) };
}
