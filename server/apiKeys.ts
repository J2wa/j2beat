import { AsyncLocalStorage } from 'node:async_hooks';
import { GEMINI_KEY_HEADER, isGeminiKey } from '../shared/geminiKey.js';
import { GEMINI_NEON_MODEL } from '../shared/models.js';

export const geminiKeyContext = new AsyncLocalStorage<string | undefined>();
export const adminGeminiKeyContext = new AsyncLocalStorage<{ key: string; neon: boolean }>();

// Server-only; never return key values through API responses or progress events.
export function geminiApiKeys(): string[] {
  const selected = adminGeminiKeyContext.getStore();
  if (selected) return [selected.key];
  const numbered = Object.entries(process.env)
    .filter(([name]) => /^GEMINI_API_KEY_(?:[1-9]|10)$/.test(name))
    .sort(([a], [b]) => Number(a.split('_').at(-1)) - Number(b.split('_').at(-1)))
    .map(([, value]) => value);
  return [
    ...new Set(
      [
        process.env.GEMINI_API_KEY,
        ...numbered,
        ...(process.env.GEMINI_API_KEYS || '').split(/[\s,;]+/),
      ]
        .map(value => value?.trim())
        .filter((value): value is string => Boolean(value)),
    ),
  ];
}

// Optional server-side paid Gemini key dedicated exclusively to Gemini 4 Neon.
export function paidGeminiApiKey(): string | undefined {
  const selected = adminGeminiKeyContext.getStore();
  if (selected) return selected.neon ? selected.key : undefined;
  const value = (process.env.GEMINI_PAID_API_KEY || process.env.GEMINI_NEON_API_KEY || '').trim();
  return value || undefined;
}

export function requestPaidGeminiKey(req: any): string | undefined {
  if (adminGeminiKeyContext.getStore()) return paidGeminiApiKey();
  const key = req.headers?.[GEMINI_KEY_HEADER];
  return isGeminiKey(key) ? key : paidGeminiApiKey();
}

export function geminiKeysForModel(model: unknown): string[] {
  if (model !== GEMINI_NEON_MODEL) return geminiApiKeys();
  const neonKey = adminGeminiKeyContext.getStore() ? paidGeminiApiKey() : geminiKeyContext.getStore();
  return neonKey ? [neonKey] : [];
}
