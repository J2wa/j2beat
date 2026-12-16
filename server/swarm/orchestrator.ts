import { describesVocalTag } from '../../shared/vocalParts.js';
import { GLOBAL_FIELDS, serializeAnnotation, type AnnotationSection, type GlobalMetadata } from '../../shared/annotationParser.js';
import { GLOBAL_MATRIX_FIELDS, globalTags, mentionsGlobalTag } from '../../shared/globalMatrix.js';
import { SECTION_NAMING_RULES } from '../../shared/annotationSections.js';
import { GOLDEN_GLOBAL_RULES, GOLDEN_NARRATIVE_RULES, LYRICS_UNAVAILABLE } from '../../shared/goldenAnnotation.js';
import { resolveLyricalEvocation } from '../lyricalEvocation.js';
import { INPUT_LANGUAGE_RULES } from '../../shared/inputLanguage.js';
import { displayTimestamp } from '../../shared/manualSegments.js';
import { MELODY_INSTRUCTION } from '../../shared/melody.js';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type ModelId, type SwarmMode } from '../../shared/models.js';
import { NATURAL_MUSIC_WRITING, segmentWritingHints } from '../../shared/naturalMusicWriting.js';
import type { ResearchReport } from '../../shared/research.js';
import type { AcousticFingerprint, ModelCallCost, SegmentConfidence } from '../../shared/swarmTypes.js';
import { geminiApiKeys, geminiKeysForModel, paidGeminiApiKey } from '../apiKeys.js';
import { reportProgress } from '../progress.js';
import { timelineIssues } from '../musicPipeline.js';
import { AnalysisError, generateWithFallback } from '../providers.js';
import { researchInstruction } from '../songResearch.js';
import { emptyTokenUsage, estimateCallCostUsd } from '../tokenPricing.js';
import type { SwarmListeningBundle } from './specialists.js';

const ORCHESTRATOR_PROMPT = `You are the Music Annotation Orchestrator.
You receive:
1. Structured observations from specialist audio listeners (Structure/Timing, Instruments/Vocals/Melody, Global Mix/Lyrics).
2. Deterministic client Web Audio DSP telemetry (stereo width, 4-band spectrum, noise floor/clipping, novelty peaks, ending behavior, BPM).
3. Grounded Google Search context (for global song facts ONLY, with inline citations).
4. Learned Studio Playbook rules + Gold human style exemplars (cadence references ONLY, never musical facts).
5. Optional user listening guidance (hypotheses aligned with specialist evidence).

YOUR JOB:
- Reconcile all specialist notes and DSP measurements into ONE cohesive, accurate, natural-sounding music annotation returned strictly as JSON.
- No raw audio is attached to your call: never invent instruments, keys, chords, lyrics, or other musical details absent from the specialist evidence or grounded research. In each applicable field, preserve clearly supported male and female vocal roles from the listening evidence. Never infer a singer's identity or actual gender.
- Preserve uncertainty honestly. If specialists conflict or express doubt, record lower segmentConfidence ("medium" or "low") and explain why.
- Follow every Golden Annotation & Natural Writing rule below:

${GOLDEN_NARRATIVE_RULES}

${GOLDEN_GLOBAL_RULES}

${NATURAL_MUSIC_WRITING}

${MELODY_INSTRUCTION}

${SECTION_NAMING_RULES}

${INPUT_LANGUAGE_RULES}

OUTPUT FORMAT (return valid JSON ONLY):
{
  "sections": [
    {
      "startTime": "0:00",
      "type": "intro",
      "description": "Standalone 1-2+ crisp natural sentences explaining each tagged part's role, playing technique, interactions, changes, and what creates the feel.",
      "instruments": "Acoustic guitar, Female lead vocals",
      "vibe": "Warm, Intimate",
      "melody": "One complete sentence about an eligible instrumental melody, or empty string."
    }
  ],
  "global": {
    "genreEraSceneTags": "comma-separated tags",
    "genreEraScene": "concise summary with concrete arrangement evidence (add inline citations from search if used)",
    "tempoRhythmGrooveTags": "include Tempo bucket (Very Slow/Slow/Mid-tempo/Upbeat/Fast/Very Fast), other groove tags",
    "tempoRhythmGroove": "explicit tempo class in words with no numeric BPM, then explain pulse, accents, subdivisions and interplay",
    "harmonyChordsKeyTags": "",
    "harmonyChordsKey": "",
    "instrumentationTags": "comma-separated part names, including each clearly audible male or female vocal role",
    "instrumentation": "",
    "playingStyleTags": "",
    "playingStyle": "",
    "wowFactorTags": "",
    "wowFactor": "",
    "emotionVibeSettingTags": "",
    "emotionVibeSetting": "",
    "mixTags": "",
    "mix": "",
    "fidelityTags": "",
    "fidelity": "",
    "vocalTags": "",
    "vocal": "",
    "lyricsTags": "",
    "lyrics": "English theme summary grounded in listening or verified search, N/A if instrumental, or ${LYRICS_UNAVAILABLE} when both sources lack evidence",
    "songTitle": "",
    "songBy": "",
    "performingArtists": "",
    "lyricsAndStructure": ""
  },
  "segmentConfidence": [
    { "startTime": "0:00", "level": "high", "reason": "" }
  ]
}
CRITICAL:
- Start first section at "0:00". Preserve every section interval from Structure Specialist in chronological order. No interval > 60s.
- No parentheses anywhere in descriptions or prose (except markdown citation links like [1](https://...)).
- Every tagged instrument in a section MUST be explained in its description, and every instrument named in the description MUST be in Instruments.
- Preserve each supported vocal label in both the timeline and Global Instrumentation tags and descriptions.
- Final section description MUST describe how the recording actually ends.
- Return EVERY key in "global" as a flat string (never omit a field and never return a nested {"tags","notes"} object). Provide an evidence-supported description and at least two matching tags for every applicable Global Matrix field.`;

function alignSpecialistBundle(bundle: SwarmListeningBundle) {
  return {
    overview: bundle.structure.overview || bundle.global.overview,
    endingDescription: bundle.structure.endingDescription,
    sections: bundle.structure.sections.map(sec => {
      const matching = bundle.instruments.filter(inst => inst.end > sec.start && inst.start < sec.end);
      return {
        startSec: sec.start,
        startTime: displayTimestamp(sec.start),
        endSec: sec.end,
        label: sec.label,
        structuralNotes: sec.observations,
        transitionCue: sec.transitionCue,
        energyShift: sec.energyShift,
        structureConfidence: sec.confidence,
        instrumentsEvidence: matching.map(m => ({
          instruments: m.instruments,
          roles: m.roles,
          playingTechniques: m.playingTechniques,
          vocals: m.vocals,
          melody: m.melody,
          vibe: m.vibe,
          uncertainties: m.uncertainties,
          confidence: m.confidence,
        })),
      };
    }),
    globalEvidence: bundle.global,
    uncertainties: [...bundle.structure.uncertainties, ...bundle.global.uncertainties],
  };
}

export function chooseOrchestratorModel(swarmMode: Exclude<SwarmMode, 'legacy'> = 'a1'): ModelId {
  if (swarmMode === 'a2') return GEMINI_FLASH_LITE_MODEL;
  return GEMINI_HYDROGEN_MODEL;
}

export async function synthesizeWithOrchestrator(
  params: {
    bundle: SwarmListeningBundle;
    duration: number;
    fingerprint?: AcousticFingerprint | null;
    research: ResearchReport;
    retrievedPromptBlock: string;
    guidanceText?: string;
    songHint?: string;
    isSimplified?: boolean;
    swarmMode?: Exclude<SwarmMode, 'legacy'>;
    requestedModel?: ModelId;
    deadline: number;
  },
  generate = generateWithFallback,
): Promise<{
  sections: AnnotationSection[];
  globalMetadata: GlobalMetadata;
  segmentConfidence: SegmentConfidence[];
  markdown: string;
  modelUsed: string;
  callCost: ModelCallCost;
}> {
  const { bundle, duration, fingerprint, research, retrievedPromptBlock, guidanceText, songHint, isSimplified, deadline } = params;
  const targetModel = chooseOrchestratorModel(params.swarmMode ?? 'a1');
  const aligned = alignSpecialistBundle(bundle);
  const fallbackKeys = [...new Set([...geminiKeysForModel(GEMINI_NEON_MODEL), paidGeminiApiKey()].filter((k): k is string => Boolean(k)))];

  const toneDirective = isSimplified
    ? '\nSIMPLE LANGUAGE MODE: Favor everyday words over specialist jargon when meaning stays exact.'
    : '';

  const systemInstruction =
    ORCHESTRATOR_PROMPT +
    toneDirective +
    researchInstruction(research) +
    segmentWritingHints(aligned.sections.length) +
    retrievedPromptBlock;

  const userPayload = {
    trackFilenameClue: songHint || '',
    totalDurationSec: duration,
    totalDurationFormatted: displayTimestamp(duration),
    userGuidance: guidanceText || null,
    acousticDspMeasurements: fingerprint
      ? {
          stereo: fingerprint.stereo,
          spectrum: fingerprint.spectrum,
          fidelity: fingerprint.fidelity,
          ending: fingerprint.ending,
          estimatedBpm: fingerprint.estimatedBpm,
        }
      : null,
    reconciledSpecialistEvidence: aligned,
  };

  let totalUsage = emptyTokenUsage();
  let totalCost = 0;
  let totalDuration = 0;
  let actualModel: string = targetModel;

  const runOnce = async (repairNotice = '') => {
    const started = Date.now();
    const res = await generate(
      {
        model: targetModel,
        contents: [
          {
            parts: [
              {
                text: JSON.stringify(userPayload) + (repairNotice ? `\n\nREPAIR REQUIRED: ${repairNotice}` : ''),
              },
            ],
          },
        ],
        config: { systemInstruction, responseMimeType: 'application/json' },
      },
      {
        stage: repairNotice ? 'Annotation repair' : 'Annotation writing',
        deadline: Math.min(deadline, Date.now() + 145000),
        metadataOnly: true,
        copyeditOnly: true,
        thinkingLevel: targetModel === GEMINI_FLASH_LITE_MODEL ? 'MINIMAL' : 'LOW',
        fallbackKeys: fallbackKeys.length ? fallbackKeys : undefined,
      },
    );
    const used = res.modelUsed || targetModel;
    actualModel = used;
    const u = res.usage ?? emptyTokenUsage();
    totalUsage = {
      inputTokens: totalUsage.inputTokens + u.inputTokens,
      cachedInputTokens: totalUsage.cachedInputTokens + u.cachedInputTokens,
      outputTokens: totalUsage.outputTokens + u.outputTokens,
    };
    totalCost += estimateCallCostUsd(used, u);
    totalDuration += Date.now() - started;

    const raw = JSON.parse(res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    if (!Array.isArray(raw?.sections) || !raw.sections.length) {
      throw new AnalysisError('AI_INCOMPLETE', 502, 'Orchestrator returned no sections.');
    }

    const sections: AnnotationSection[] = raw.sections.map((s: any) => {
      const desc = String(s?.description ?? '').trim();
      const inst = String(s?.instruments ?? '').trim();
      return {
        startTime: String(s?.startTime ?? '0:00').trim().replace(/^\[(.*)\]$/, '$1'),
        type: String(s?.type ?? 'section').trim().toLowerCase(),
        description: desc,
        instruments: inst,
        vibe: String(s?.vibe ?? '').trim(),
        melody: String(s?.melody ?? '').trim(),
        isUnsure: inst.includes('?') || /uncertain|possibly|likely/i.test(inst + ' ' + desc),
      };
    });

    const rawGlobal: Record<string, unknown> =
      (raw.global && typeof raw.global === 'object' ? raw.global : null) ??
      (raw.globalMetadata && typeof raw.globalMetadata === 'object' ? raw.globalMetadata : null) ??
      (raw.globalMusicalMatrix && typeof raw.globalMusicalMatrix === 'object' ? raw.globalMusicalMatrix : null) ??
      (raw.globalMatrix && typeof raw.globalMatrix === 'object' ? raw.globalMatrix : null) ??
      {};

    const globalMetadata: GlobalMetadata = Object.fromEntries(
      GLOBAL_FIELDS.map(([key]) => {
        const value = rawGlobal[key];
        if (key.endsWith('Tags') && Array.isArray(value)) {
          return [key, value.filter((tag): tag is string => typeof tag === 'string').map(t => t.trim()).filter(Boolean).join(', ')];
        }
        return [key, typeof value === 'string' ? value.trim() : ''];
      }),
    );

    for (const { descriptionKey, tagKey } of GLOBAL_MATRIX_FIELDS) {
      const entry = rawGlobal[descriptionKey];
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const obj = entry as Record<string, unknown>;
        const nestedDesc = typeof obj.notes === 'string'
          ? obj.notes.trim()
          : typeof obj.description === 'string'
            ? obj.description.trim()
            : typeof obj.text === 'string'
              ? obj.text.trim()
              : '';
        if (!globalMetadata[descriptionKey] && nestedDesc) {
          globalMetadata[descriptionKey] = nestedDesc;
        }
        const nestedTags = Array.isArray(obj.tags)
          ? obj.tags.filter((t): t is string => typeof t === 'string').map(t => t.trim()).filter(Boolean).join(', ')
          : typeof obj.tags === 'string'
            ? obj.tags.trim()
            : '';
        if (!globalMetadata[tagKey] && nestedTags) {
          globalMetadata[tagKey] = nestedTags;
        }
      }
    }

    Object.assign(globalMetadata, resolveLyricalEvocation(globalMetadata, {
      instrumental: bundle.global.isInstrumental,
      heard: { lyrics: bundle.global.lyricalEvocation, lyricsTags: bundle.global.lyricalTags.join(', ') },
      research,
    }));

    for (const { descriptionKey, tagKey } of GLOBAL_MATRIX_FIELDS) {
      if (descriptionKey !== 'lyrics' && !globalMetadata[descriptionKey]?.trim()) {
        const specialist = bundle.global[descriptionKey as keyof typeof bundle.global];
        if (specialist && typeof specialist === 'object' && 'notes' in specialist && typeof specialist.notes === 'string' && specialist.notes.trim()) {
          globalMetadata[descriptionKey] = specialist.notes.trim();
        }
      }
      const specialistTags = descriptionKey === 'lyrics'
        ? bundle.global.lyricalTags
        : bundle.global[descriptionKey as keyof typeof bundle.global];
      const candidates = Array.isArray(specialistTags)
        ? specialistTags
        : specialistTags && typeof specialistTags === 'object' && 'tags' in specialistTags ? specialistTags.tags : [];
      const description = globalMetadata[descriptionKey] ?? '';
      const supported = candidates.filter(tag => mentionsGlobalTag(description, tag) ||
        (descriptionKey === 'instrumentation' && describesVocalTag(description, tag)));
      globalMetadata[tagKey] = globalTags([...globalTags(globalMetadata[tagKey]), ...supported].join(', ')).join(', ');
    }

    const segmentConfidence: SegmentConfidence[] = Array.isArray(raw.segmentConfidence)
      ? raw.segmentConfidence.map((c: any) => ({
          startTime: String(c?.startTime ?? '0:00'),
          level: (['high', 'medium', 'low'].includes(c?.level) ? c.level : 'medium') as 'high' | 'medium' | 'low',
          reason: typeof c?.reason === 'string' ? c.reason : undefined,
        }))
      : sections.map((sec, idx) => ({
          startTime: sec.startTime,
          level: bundle.structure.sections[idx]?.confidence ?? 'medium',
        }));

    const markdown = serializeAnnotation(sections, globalMetadata, research, false);
    return { sections, globalMetadata, segmentConfidence, markdown };
  };

  const missingGlobalDescriptions = (draftMetadata: GlobalMetadata) =>
    GLOBAL_MATRIX_FIELDS.filter(({ descriptionKey }) => !draftMetadata[descriptionKey]?.trim()).map(({ label }) => label);

  let draft = await runOnce();
  const expectedStarts = bundle.structure.sections.map(s => s.start);
  const issues = timelineIssues(draft.markdown, duration, expectedStarts);
  const missingDescs = missingGlobalDescriptions(draft.globalMetadata);
  // Only stream structurally valid timelines. Keep QA marked unfinished
  // until the audio critic has had a chance to check this draft.
  const preview = () => serializeAnnotation(draft.sections, draft.globalMetadata, research, true);
  if ((issues.length || missingDescs.length) && Date.now() + 15000 < deadline) {
    reportProgress('Repairing annotation', issues.length ? undefined : preview());
    const notices = [
      ...issues,
      ...(missingDescs.length ? [`Provide non-empty descriptions for missing Global Matrix fields: ${missingDescs.join(', ')}`] : []),
    ];
    draft = await runOnce(notices.join('; '));
  }
  if (timelineIssues(draft.markdown, duration, expectedStarts).length) {
    throw new AnalysisError('AI_INCOMPLETE', 502, 'The AI could not verify segmentation across the full recording. Please retry or choose another model. An incomplete timeline has not been saved.');
  }
  reportProgress('Reviewing annotation draft', preview());

  return {
    ...draft,
    modelUsed: actualModel,
    callCost: {
      agent: targetModel === GEMINI_FLASH_LITE_MODEL ? 'flash_lite_orchestrator' : 'hydrogen_orchestrator',
      model: actualModel,
      usage: totalUsage,
      costUsd: Number(totalCost.toFixed(6)),
      durationMs: totalDuration,
    },
  };
}
