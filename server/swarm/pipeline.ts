import { createHash } from 'node:crypto';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, type ModelId, type SwarmMode } from '../../shared/models.js';
import type { ResearchReport } from '../../shared/research.js';
import type { AcousticFingerprint, ModelCallCost, SwarmRunMeta } from '../../shared/swarmTypes.js';
import { geminiApiKeys, geminiKeysForModel } from '../apiKeys.js';
import { humanizeMusic } from '../musicHumanizer.js';
import { reportProgress } from '../progress.js';
import { GeminiAudioFiles, generateWithFallback } from '../providers.js';
import { researchSong, unavailableResearch } from '../songResearch.js';
import { getCachedSongResearch, saveInitialRun, setCachedSongResearch } from '../supabase.js';
import { emptyTokenUsage, estimateCallCostUsd, sumTokenUsage } from '../tokenPricing.js';
import { synthesizeWithOrchestrator } from './orchestrator.js';
import { runAudioPatchCritic } from './patchCritic.js';
import { retrieveSwarmContext } from './retriever.js';
import { runListeningSwarm } from './specialists.js';

function researchCacheKey(songHint: string, clues: string, guidance: string): string {
  const normalized = [songHint, clues, guidance]
    .join('|')
    .toLowerCase()
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!normalized || normalized.length < 4) return '';
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32);
}

export async function runSwarmAnnotation(
  params: {
    audio: { data: string; type: string };
    duration: number;
    swarmMode?: Exclude<SwarmMode, 'legacy'>;
    requestedModel?: ModelId;
    isSimplified?: boolean;
    creativeGuidance?: string;
    songHint?: string;
    fingerprint?: AcousticFingerprint | null;
    createdBy?: string | null;
  },
  deps: {
    generate?: typeof generateWithFallback;
    research?: typeof researchSong;
  } = {},
): Promise<{ text: string; runId: string | null; swarmMeta: SwarmRunMeta }> {
  const generate = deps.generate ?? generateWithFallback;
  const researchFn = deps.research ?? researchSong;
  const duration = params.duration > 0 ? Math.floor(params.duration) : 0;
  const swarmMode = params.swarmMode ?? 'balanced';
  const deadline = Date.now() + 240000;
  const audioFiles = new GeminiAudioFiles();
  const audioPart = { inlineData: { data: params.audio.data, mimeType: params.audio.type } };

  const generateWithSharedFiles: typeof generateWithFallback = (req, opts) =>
    generate(req, { ...opts, audioFiles });

  try {
    // 1. Parallel specialist listening (3 focused listeners in Balanced, 1 in Budget).
    const bundle = await runListeningSwarm(
      {
        audioPart,
        duration,
        swarmMode,
        guidanceText: params.creativeGuidance,
        songHint: params.songHint,
        fingerprint: params.fingerprint,
        deadline: deadline - 90000,
        audioFiles,
      },
      generateWithSharedFiles,
    );

    const allCalls: ModelCallCost[] = [...bundle.calls];
    const modelsUsed: Record<string, string> = { ...bundle.modelsUsed };

    // 2. Song Research (Supabase cache first -> Flash-Lite + Google Search).
    let songResearch: ResearchReport = unavailableResearch();
    const cacheKey = researchCacheKey(
      params.songHint || '',
      bundle.global.songClues || '',
      params.creativeGuidance || '',
    );
    const cachedResearch = cacheKey ? await getCachedSongResearch(cacheKey) : null;
    if (cachedResearch) {
      songResearch = cachedResearch;
      modelsUsed.research = 'supabase-cache';
    } else if (Date.now() + 25000 < deadline) {
      reportProgress('Searching Google for song context');
      const searchStart = Date.now();
      const researchModel = geminiApiKeys().length > 0 ? GEMINI_FLASH_LITE_MODEL : params.requestedModel || GEMINI_FLASH_LITE_MODEL;
      try {
        songResearch = await researchFn(
          {
            model: researchModel,
            contents: [
              {
                parts: [
                  {
                    text: [
                      params.songHint ? `Filename clue: ${params.songHint}` : '',
                      params.creativeGuidance ? `Guidance: ${params.creativeGuidance}` : '',
                    ]
                      .filter(Boolean)
                      .join('\n'),
                  },
                ],
              },
            ],
          },
          {
            overview: bundle.global.overview,
            songClues: bundle.global.songClues,
            lyricalEvocation: bundle.global.lyricalEvocation,
          },
          Math.min(deadline - 65000, Date.now() + 25000),
        );
        modelsUsed.research = researchModel;
        allCalls.push({
          agent: 'song_researcher',
          model: researchModel,
          usage: { inputTokens: 2500, cachedInputTokens: 0, outputTokens: 600 },
          costUsd: estimateCallCostUsd(researchModel, { inputTokens: 2500, outputTokens: 600 }),
          durationMs: Date.now() - searchStart,
        });
        if (cacheKey && songResearch.status === 'grounded') {
          await setCachedSongResearch(cacheKey, songResearch);
        }
      } catch {
        songResearch = unavailableResearch();
      }
    }

    // 3. Retrieve Active Playbook & similar Gold human exemplars from Supabase pgvector.
    reportProgress('Retrieving learned studio guidance');
    const summaryHint = [
      bundle.global.genreEraScene.tags.join(', '),
      bundle.global.tempoRhythmGroove.tags.join(', '),
      bundle.global.instrumentation.tags.join(', '),
      bundle.global.overview,
    ]
      .filter(Boolean)
      .join('\n');

    const retrievedKey = geminiApiKeys()[0] || geminiKeysForModel(params.requestedModel)[0];
    const retrieved = await retrieveSwarmContext({
      summaryHint,
      genreTags: bundle.global.genreEraScene.tags,
      isVocal: !bundle.global.isInstrumental,
      apiKey: retrievedKey,
    });

    // 4. Neon Orchestrator & JSON Synthesizer.
    reportProgress('Orchestrating annotation with Gemini 4 Neon');
    const orch = await synthesizeWithOrchestrator(
      {
        bundle,
        duration,
        fingerprint: params.fingerprint,
        research: songResearch,
        retrievedPromptBlock: retrieved.promptBlock,
        guidanceText: params.creativeGuidance,
        songHint: params.songHint,
        isSimplified: params.isSimplified,
        requestedModel: params.requestedModel,
        deadline: deadline - 25000,
      },
      generateWithSharedFiles,
    );
    allCalls.push(orch.callCost);
    modelsUsed.orchestrator = orch.modelUsed;

    // 5. Deterministic Linter + Audio-Grounded Structured Patch Critic.
    const critic = await runAudioPatchCritic(
      {
        audioPart,
        duration,
        swarmMode,
        sections: orch.sections,
        globalMetadata: orch.globalMetadata,
        segmentConfidence: orch.segmentConfidence,
        research: songResearch,
        clicheBlocklist: retrieved.playbook.clicheBlocklist,
        criticModel: GEMINI_HYDROGEN_MODEL,
        deadline: deadline - 8000,
        audioFiles,
      },
      generateWithSharedFiles,
    );
    allCalls.push(...critic.calls);
    if (critic.calls[0]) modelsUsed.critic = critic.calls[0].model;

    // 6. Conditional Semantic Humanizer (only if stylometric/cliché flags triggered).
    let finalText = critic.markdown;
    let humanizedAutomatically = false;
    const needsStylePolish =
      critic.lintReport.stats.clicheCount > 0 ||
      critic.lintReport.stats.repeatedOpenings > 0 ||
      (critic.lintReport.stats.sectionCount >= 4 && critic.lintReport.stats.sentenceLengthStdDev < 2.0);

    if (needsStylePolish && Date.now() + 10000 < deadline) {
      reportProgress('Humanizing wording');
      const humStart = Date.now();
      try {
        const humModel = geminiApiKeys().length > 0 ? GEMINI_HYDROGEN_MODEL : orch.modelUsed as ModelId;
        const polished = await humanizeMusic(finalText, humModel, generateWithSharedFiles, {
          extraSystemRules: retrieved.promptBlock,
        });
        if (polished && polished !== finalText) {
          finalText = polished;
          humanizedAutomatically = true;
        }
        allCalls.push({
          agent: 'conditional_humanizer',
          model: humModel,
          usage: emptyTokenUsage(),
          costUsd: 0.006,
          durationMs: Date.now() - humStart,
        });
        modelsUsed.humanizer = humModel;
      } catch {
        /* Preserve validated critic output when optional humanizer fails. */
      }
    }

    const totals = sumTokenUsage(allCalls);

    // 7. Persist initial AI-only snapshot in Supabase for diff-based self-improvement.
    const runId = await saveInitialRun({
      createdBy: params.createdBy ?? null,
      trackName: params.songHint || 'Untitled track',
      audioDurationSec: duration,
      userGuidance: params.creativeGuidance,
      swarmMode,
      acousticFingerprint: params.fingerprint ?? null,
      specialistOutputs: {
        structure: bundle.structure,
        instruments: bundle.instruments,
        global: bundle.global,
      },
      initialAiOutput: finalText,
      initialLintReport: critic.lintReport,
      segmentConfidence: critic.segmentConfidence,
      playbookVersion: retrieved.playbook.version,
      modelsUsed,
      tokenUsage: totals.usage,
      estimatedCostUsd: totals.costUsd,
    });

    const swarmMeta: SwarmRunMeta = {
      runId,
      swarmMode,
      orchestratorModel: orch.modelUsed,
      playbookVersion: retrieved.playbook.version,
      goldExemplarIds: retrieved.goldExemplars.map(g => g.id),
      lintReport: critic.lintReport,
      segmentConfidence: critic.segmentConfidence,
      patchesApplied: critic.patchesApplied,
      calls: allCalls,
      totalTokens: totals.usage,
      estimatedCostUsd: totals.costUsd,
      supabaseSaved: Boolean(runId),
      humanizedAutomatically,
    };

    return { text: finalText, runId, swarmMeta };
  } finally {
    await audioFiles.dispose();
  }
}
