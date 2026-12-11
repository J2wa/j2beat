import { lintAnnotation } from '../shared/annotationLint.js';
import { parseAnnotation } from '../shared/annotationParser.js';
import { runUsage, emptyRunUsage } from './runUsage.js';
import { saveInitialRun } from './supabase.js';

export async function recordAnnotation(
  user: string, filename: string, duration: number, mode: 'manual' | 'legacy', generate: () => Promise<string>,
) {
  const usage = emptyRunUsage();
  const text = await runUsage.run(usage, generate);
  const cost = Number(usage.cost.toFixed(6));
  const runId = await saveInitialRun({
    createdBy: user, trackName: filename || parseAnnotation(text).globalMetadata.songTitle || 'Untitled annotation',
    audioDurationSec: duration, swarmMode: mode, initialAiOutput: text,
    initialLintReport: lintAnnotation(text, duration), segmentConfidence: [], playbookVersion: 1,
    modelsUsed: Object.fromEntries([...usage.models].map(model => [model, model])),
    tokenUsage: {...usage.tokens, partial:usage.partial}, estimatedCostUsd: cost,
  });
  return {text, runId};
}
