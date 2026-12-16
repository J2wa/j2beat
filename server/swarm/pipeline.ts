import { completeGlobalMatrix } from '../completeGlobalMatrix.js';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type ModelId, type SwarmMode } from '../../shared/models.js';
import { musicProseFields } from '../../shared/musicHumanizer.js';
import { parseAnnotation } from '../../shared/annotationParser.js';
import { GLOBAL_MATRIX_FIELDS, finishGeneratedAnnotation } from '../../shared/globalMatrix.js';
import { lintAnnotation } from '../../shared/annotationLint.js';
import { humanizeMusicWithMeta } from '../musicHumanizer.js';
import type { ResearchReport } from '../../shared/research.js';
import type { AcousticFingerprint, ModelCallCost, SwarmRunMeta } from '../../shared/swarmTypes.js';
import { geminiApiKeys, geminiKeysForModel, paidGeminiApiKey } from '../apiKeys.js';
import { analysisDeadline, reportProgress } from '../progress.js';
import { GeminiAudioFiles, generateWithFallback } from '../providers.js';
import { researchSong, researchSongWithUsage, unavailableResearch } from '../songResearch.js';
import { DEFAULT_PLAYBOOK, saveInitialRun } from '../supabase.js';
import { emptyTokenUsage, estimateCallCostUsd, sumTokenUsage } from '../tokenPricing.js';
import { synthesizeWithOrchestrator } from './orchestrator.js';
import { runAudioPatchCritic } from './patchCritic.js';
import { retrieveSwarmContext } from './retriever.js';
import { runListeningSwarm } from './specialists.js';
import type { SwarmListeningBundle } from './specialists.js';
import { buildCacheReport, musicCacheContext } from '../musicCache.js';
import { runUsage } from '../runUsage.js';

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
  let researchUsage = emptyTokenUsage();
  let researchModelUsed: string | undefined;
  const researchFn =
    deps.research ??
    (async (req: any, evidence: unknown, dl: number) => {
      const res = await researchSongWithUsage(req, evidence, dl);
      researchUsage = res.usage;
      researchModelUsed = res.modelUsed;
      return res.report;
    });
  const duration = params.duration > 0 ? Math.floor(params.duration) : 0;
  const swarmMode = params.swarmMode ?? 'a1';
  const deadline = analysisDeadline.getStore() ?? Date.now() + 280000;
  // All cuts are measured from the same clock. Slow uploads and listeners
  // cannot consume the writer's reserved time, even on a coverage recheck.
  const listeningEnd = deadline - 125000;
  const researchEnd = deadline - 105000;
  const writingEnd = deadline - 25000;
  const polishEnd = deadline - 15000;
  const audioFiles = new GeminiAudioFiles();
  const audioPart = { inlineData: { data: params.audio.data, mimeType: params.audio.type } };

  const generateWithSharedFiles: typeof generateWithFallback = (req, opts) =>
    generate(req, { ...opts, audioFiles, deadline: Math.min(deadline, opts?.deadline ?? deadline) });

  try {
    const cache = musicCacheContext.getStore();
    const saved = cache?.evidence?.pipeline === 'swarm' ? cache.evidence.observations as unknown as SwarmListeningBundle : null;
    if (saved) {
      cache.reused.add('Listening evidence');
      reportProgress('Reusing previous listening evidence');
    } else cache?.regenerated.add('Listening evidence');
    // 1. Parallel specialist listening (3 focused listeners in Balanced, 1 in Budget).
    const bundle = saved ? {...saved,calls:[],modelsUsed:{}} : await runListeningSwarm(
      {
        audioPart,
        duration,
        swarmMode,
        guidanceText: params.creativeGuidance,
        songHint: params.songHint,
        fingerprint: params.fingerprint,
        deadline: listeningEnd,
        audioFiles,
      },
      generateWithSharedFiles,
    );
    if (cache && !saved) {
      cache.evidence = {pipeline:'swarm', observations:{structure:bundle.structure,instruments:bundle.instruments,global:bundle.global}};
    }

    const allCalls: ModelCallCost[] = [...bundle.calls];
    const modelsUsed: Record<string, string> = { ...bundle.modelsUsed };

    // 2. Fresh version-specific Google Search for every annotation.
    let songResearch: ResearchReport = unavailableResearch();
    {
      reportProgress('Searching Google for song context');
      const searchStart = Date.now();
      const researchModel = geminiApiKeys().length === 0 && geminiKeysForModel(GEMINI_NEON_MODEL).length > 0
        ? GEMINI_NEON_MODEL
        : GEMINI_FLASH_LITE_MODEL;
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
            isInstrumental: bundle.global.isInstrumental,
          },
          Math.min(researchEnd, Date.now() + 45000),
        );
        const actualResearchModel = researchModelUsed || researchModel;
        modelsUsed.research = actualResearchModel;
        if (!songResearch.fromCache) allCalls.push({
          agent: 'song_researcher',
          model: actualResearchModel,
          usage: researchUsage,
          costUsd: estimateCallCostUsd(actualResearchModel, researchUsage),
          durationMs: Date.now() - searchStart,
        });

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
    const fallback = { playbook: DEFAULT_PLAYBOOK, goldExemplars: [], promptBlock: '' };
    const lookupMs = Math.min(10000, writingEnd - Date.now() - 70000);
    let retrieved: Awaited<ReturnType<typeof retrieveSwarmContext>> = fallback;
    if (lookupMs > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        retrieved = await Promise.race([
          retrieveSwarmContext({
            summaryHint, genreTags: bundle.global.genreEraScene.tags,
            isVocal: !bundle.global.isInstrumental, apiKey: retrievedKey,
          }),
          new Promise<typeof fallback>(resolve => { timer = setTimeout(() => resolve(fallback), lookupMs); }),
        ]);
      } catch {
        // Optional style guidance must not prevent writing from listening evidence.
      } finally { clearTimeout(timer); }
    }

    // 4. Hydrogen / Flash-Lite Orchestrator & JSON Synthesizer.
    reportProgress(
      swarmMode === 'a2'
        ? 'Orchestrating annotation with Gemini 3.5 Flash-Lite'
        : 'Orchestrating annotation with Gemini 4 Hydrogen',
    );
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
        swarmMode,
        requestedModel: params.requestedModel,
        deadline: writingEnd,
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
        deadline: polishEnd,
        audioFiles,
      },
      generateWithSharedFiles,
    );
    allCalls.push(...critic.calls);
    if (critic.calls[0]) modelsUsed.critic = critic.calls[0].model;

    // 6. Conditional Semantic Humanizer (only if stylometric/cliché flags triggered).
    let finalText = critic.markdown;
    reportProgress('Reviewing wording', finalText);
    let humanizedAutomatically = false;
    const needsStylePolish =
      critic.lintReport.stats.clicheCount > 0 ||
      critic.lintReport.stats.repeatedOpenings > 0 ||
      (critic.lintReport.stats.sectionCount >= 4 && critic.lintReport.stats.sentenceLengthStdDev < 2.0);

    if (needsStylePolish && Date.now() + 10000 < polishEnd) {
      const proseFields = musicProseFields(finalText);
      const flaggedIds = new Set<string>();
      for (const issue of critic.lintReport.issues) {
        if (issue.code === 'FEW_GLOBAL_TAGS') continue;
        if (typeof issue.segmentIndex === 'number') {
          const prefix = `Section ${issue.segmentIndex + 1}:`;
          const match = proseFields.find(field => field.label.startsWith(prefix));
          if (match) flaggedIds.add(match.id);
        } else {
          const match = proseFields.find(field => field.label === issue.field);
          if (match) flaggedIds.add(match.id);
        }
      }
      const fieldIds = flaggedIds.size > 0 ? [...flaggedIds] : undefined;
      reportProgress('Humanizing wording');
      const humStart = Date.now();
      try {
        const humResult = proseFields.length
          ? await humanizeMusicWithMeta(finalText, GEMINI_FLASH_LITE_MODEL,
            (req, opts) => generateWithSharedFiles(req, {
              ...opts, deadline: Math.min(polishEnd, Date.now() + 35000, opts?.deadline ?? polishEnd),
            }), {
              fieldIds,
              extraSystemRules: retrieved.promptBlock,
            })
          : null;
        if (humResult) {
          if (humResult.text && humResult.text !== finalText) {
            finalText = humResult.text;
            humanizedAutomatically = true;
          }
          const humModel = (humResult.modelUsed || GEMINI_FLASH_LITE_MODEL) as ModelId;
          const humUsage = humResult.usage ?? emptyTokenUsage();
          allCalls.push({
            agent: 'conditional_humanizer',
            model: humModel,
            usage: humUsage,
            costUsd: estimateCallCostUsd(humModel, humUsage),
            durationMs: Date.now() - humStart,
          });
          modelsUsed.humanizer = humModel;
        }
      } catch {
        /* Preserve validated critic output when optional humanizer fails. */
      }
    }

    const estimate = params.fingerprint?.estimatedBpm;
    finalText = finishGeneratedAnnotation(finalText, estimate?.confidence === 'high' ? estimate.bpm : undefined);
    const { globalMetadata: currentGlobal } = parseAnnotation(finalText);
    const missingDescriptions = GLOBAL_MATRIX_FIELDS.some(({ descriptionKey }) => !currentGlobal[descriptionKey]?.trim());
    const reviewFallbackKeys = [...new Set([...geminiKeysForModel(GEMINI_NEON_MODEL), paidGeminiApiKey()].filter((k): k is string => Boolean(k)))];
    finalText = await completeGlobalMatrix(finalText, {
      model: orch.modelUsed as ModelId,
      evidence: { global: bundle.global, intervals: bundle.instruments },
      audio: missingDescriptions ? { data: params.audio.data, mimeType: params.audio.type } : undefined,
      research: songResearch,
      deadline,
    }, async (request, options) => {
      const started = Date.now();
      const result = await generateWithSharedFiles(request, {
        ...options,
        fallbackKeys: reviewFallbackKeys.length ? reviewFallbackKeys : undefined,
      });
      const usage = result.usage ?? emptyTokenUsage();
      const model = result.modelUsed ?? request.model;
      allCalls.push({agent: 'global_tag_review', model, usage, costUsd: estimateCallCostUsd(model, usage), durationMs: Date.now() - started});
      return result;
    });
    reportProgress('Saving annotation', finalText);
    const finalLintReport = lintAnnotation(finalText, duration, retrieved.playbook.clicheBlocklist);
    const totals = sumTokenUsage(allCalls);
    const measured = runUsage.getStore();
    cache?.regenerated.add('Annotation');

    // 7. Persist initial AI-only snapshot in Supabase for diff-based self-improvement.
    const runId = await saveInitialRun({
      createdBy: params.createdBy ?? null,
      trackName: params.songHint || 'Untitled track',
      audioDurationSec: duration,
      userGuidance: params.creativeGuidance,
      swarmMode,
      acousticFingerprint: params.fingerprint ?? null,
      specialistOutputs: saved ? null : {
        structure: bundle.structure,
        instruments: bundle.instruments,
        global: bundle.global,
      },
      initialAiOutput: finalText,
      initialLintReport: finalLintReport,
      segmentConfidence: critic.segmentConfidence,
      playbookVersion: retrieved.playbook.version,
      modelsUsed,
      tokenUsage: measured ? {...measured.tokens,partial:measured.partial || measured.unmetered > 0} : totals.usage,
      estimatedCostUsd: measured?.cost ?? totals.costUsd,
      cacheReport: cache?.settings ? buildCacheReport(cache) : undefined,
    });

    const swarmMeta: SwarmRunMeta = {
      runId,
      swarmMode,
      orchestratorModel: orch.modelUsed,
      playbookVersion: retrieved.playbook.version,
      goldExemplarIds: retrieved.goldExemplars.map(g => g.id),
      lintReport: finalLintReport,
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
