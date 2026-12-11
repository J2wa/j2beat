import { lintAnnotation } from '../shared/annotationLint.js';
import { parseAnnotation } from '../shared/annotationParser.js';
import { runUsage, emptyRunUsage } from './runUsage.js';
import { saveInitialRun } from './supabase.js';
import { buildCacheReport, musicCacheContext } from './musicCache.js';

export async function recordAnnotation(
  user: string, filename: string, duration: number, mode: 'manual' | 'legacy', generate: () => Promise<string>,
) {
  const existing = runUsage.getStore();
  const usage = existing ?? emptyRunUsage();
  const text = existing ? await generate() : await runUsage.run(usage, generate);
  const cost = Number(usage.cost.toFixed(6));
  const cache = musicCacheContext.getStore();
  if (cache) cache.regenerated.add('Annotation');
  const runId = await saveInitialRun({
    createdBy: user, trackName: filename || parseAnnotation(text).globalMetadata.songTitle || 'Untitled annotation',
    audioDurationSec: duration, swarmMode: mode, initialAiOutput: text,
    initialLintReport: lintAnnotation(text, duration), segmentConfidence: [], playbookVersion: 1,
    modelsUsed: Object.fromEntries([...usage.models].map(model => [model, model])),
    tokenUsage: {...usage.tokens, partial:usage.partial || usage.unmetered > 0}, estimatedCostUsd: cost,
    specialistOutputs: cache?.evidence?.pipeline === 'legacy' && !cache.reused.has('Listening evidence')
      ? cache.evidence.observations : undefined,
    cacheReport: cache?.settings ? buildCacheReport(cache) : undefined,
  });
  return {text, runId};
}
