import { GoogleGenAI } from '@google/genai';
import type { AnnotationSection, GlobalMetadata } from '../shared/annotationParser.js';
import { GEMINI_EMBEDDING_MODEL } from '../shared/models.js';
import { adminGeminiKeyContext, geminiApiKeys, paidGeminiApiKey } from './apiKeys.js';
import { recordModelAttempt, recordModelUsage } from './runUsage.js';

export function buildEmbeddingSummary(parsed: {
  sections: AnnotationSection[];
  globalMetadata: GlobalMetadata;
}): string {
  const g = parsed.globalMetadata;
  const firstTwo = parsed.sections
    .slice(0, 2)
    .map(s => `[${s.type}] ${s.instruments}: ${s.description}`)
    .join(' | ');
  return [
    `Genre: ${g.genreEraSceneTags || g.genreEraScene || 'unknown'}`,
    `Tempo: ${g.tempoRhythmGrooveTags || g.tempoRhythmGroove || 'unknown'}`,
    `Instruments: ${g.instrumentationTags || g.instrumentation || 'unknown'}`,
    `Vibe: ${g.emotionVibeSettingTags || g.emotionVibeSetting || 'unknown'}`,
    `Vocal: ${g.vocalTags || g.vocal || 'unknown'}`,
    firstTwo ? `Sample sections: ${firstTwo}` : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 6000);
}

export type EmbedContentFn = (text: string, apiKey: string) => Promise<number[] | null>;

export async function defaultEmbedCall(text: string, apiKey: string): Promise<number[] | null> {
  const ai = new GoogleGenAI({ apiKey });
  recordModelAttempt();
  const response = await ai.models.embedContent({
    model: GEMINI_EMBEDDING_MODEL,
    contents: text.slice(0, 8000),
    config: { outputDimensionality: 768, httpOptions: { timeout: 10000 } },
  });
  // The present embed response does not report billed token usage.
  recordModelUsage(GEMINI_EMBEDDING_MODEL);
  const values = response.embeddings?.[0]?.values;
  if (!Array.isArray(values) || !values.length) return null;
  return values;
}

export async function embedText(
  text: string,
  apiKey?: string,
  embedImpl: EmbedContentFn = defaultEmbedCall,
): Promise<number[] | null> {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const key = adminGeminiKeyContext.getStore()?.key || apiKey || geminiApiKeys()[0] || paidGeminiApiKey();
  if (!key) return null;
  try {
    return await embedImpl(trimmed, key);
  } catch {
    return null;
  }
}
