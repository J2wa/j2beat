import { SECTION_NAMING_RULES } from '../../shared/annotationSections.js';
import { GOLDEN_GLOBAL_RULES, VOCAL_PARTS_RULE, LYRICS_UNAVAILABLE, LYRICAL_LISTENING_RULE } from '../../shared/goldenAnnotation.js';
import { displayTimestamp } from '../../shared/manualSegments.js';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type ModelId, type SwarmMode } from '../../shared/models.js';
import type { AcousticFingerprint, ModelCallCost } from '../../shared/swarmTypes.js';
import { geminiKeyContext, geminiKeysForModel, paidGeminiApiKey } from '../apiKeys.js';
import { cleanEvidence, coverageIssues } from '../musicPipeline.js';
import { reportProgress } from '../progress.js';
import { AnalysisError, GeminiAudioFiles, generateWithFallback } from '../providers.js';
import { emptyTokenUsage, estimateCallCostUsd } from '../tokenPricing.js';

export interface StructureSectionNote {
  start: number;
  end: number;
  label: string;
  observations: string;
  transitionCue?: string;
  energyShift?: string;
  uncertainties?: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface InstrumentIntervalNote {
  start: number;
  end: number;
  instruments: string[];
  roles: string;
  playingTechniques: string;
  vocals: string;
  melody: string;
  vibe: string[];
  uncertainties: string;
  confidence: 'high' | 'medium' | 'low';
}

export interface GlobalRawObservations {
  overview: string;
  isInstrumental: boolean;
  genreEraScene: { tags: string[]; notes: string };
  tempoRhythmGroove: { tags: string[]; notes: string };
  harmonyChordsKey: { tags: string[]; notes: string };
  instrumentation: { tags: string[]; notes: string };
  playingStyle: { tags: string[]; notes: string };
  wowFactor: { tags: string[]; notes: string };
  emotionVibeSetting: { tags: string[]; notes: string };
  mix: { tags: string[]; notes: string };
  fidelity: { tags: string[]; notes: string };
  vocal: { tags: string[]; notes: string };
  lyricalEvocation: string;
  lyricalTags: string[];
  songClues: string;
  uncertainties: string[];
}

export interface SwarmListeningBundle {
  structure: {
    overview: string;
    sections: StructureSectionNote[];
    endingDescription: string;
    uncertainties: string[];
  };
  instruments: InstrumentIntervalNote[];
  global: GlobalRawObservations;
  calls: ModelCallCost[];
  modelsUsed: Record<string, string>;
}

const SHARED_AUDIO_CACHE_SYSTEM = `You are a music annotation listening specialist. Listen closely to the supplied audio from start to finish and return ONLY valid JSON grounded in audible evidence. Never infer instruments, recording era, or vocal gender from genre stereotypes.
${SECTION_NAMING_RULES}`;

const STRUCTURE_PROMPT = `You are the Structure & Timing Listener in a music annotation team.
Listen to the full recording from 0 seconds to the exact supplied duration and return ONLY valid JSON:
{"overview":"short structural summary","sections":[{"start":0,"end":18,"label":"approved section label","observations":"what enters, changes, or settles structurally","transitionCue":"audible boundary trigger","energyShift":"rising|steady|dropping|climax|sparse","uncertainties":"","confidence":"high|medium|low"}],"endingDescription":"exact ending behavior (fade, cut, held chord, decay)","uncertainties":[]}
Rules:
- Cover 0 to the exact duration with whole-second integers, no gaps, no overlaps, and NO section longer than 60 seconds.
- Use measured DSP novelty/energy peaks provided in the prompt as cross-check hints, verifying every timestamp by listening.
- Never mistake an early pause for the end. Cover all music after 2:00 through the end.
- Do not invent transitions inside sustained sections; reuse the supported label if splitting near 50-60s.
${SECTION_NAMING_RULES}`;

const INSTRUMENTS_PROMPT = `You are the Instruments, Vocals & Melody Listener in a music annotation team.
Listen closely to the audio and return ONLY valid JSON:
{"intervals":[{"start":0,"end":18,"instruments":["Acoustic guitar","Female lead vocals"],"roles":"concrete role of each instrument/voice","playingTechniques":"strumming, fingerpicking, palm-muting, slap bass, legato, etc.","vocals":"register, pitch range, timbre, delivery, layering without guessing gender/identity","melody":"one complete sentence about a clear instrumental melody (or vocal melody ONLY for a cappella/aria/choral), else empty string","vibe":["Warm","Restrained"],"uncertainties":"","confidence":"high|medium|low"}]}
Rules:
- Describe ONLY audible parts in each interval. Do not infer instruments or gender from genre.
- ${VOCAL_PARTS_RULE}
- Match instrument names to roles clearly. Mark uncertain sources explicitly in uncertainties and confidence.`;

const GLOBAL_PROMPT = `You are the Global Mix, Harmony & Lyrics Listener in a music annotation team.
Listen across the whole recording and use the supplied DSP measurements (stereo width, 4-band spectrum, clipping/noise floor, BPM) to return ONLY valid JSON:
{"overview":"whole-track summary","isInstrumental":false,"genreEraScene":{"tags":["Indie folk"],"notes":"audible genre cues"},"tempoRhythmGroove":{"tags":["Mid-tempo","Steady"],"notes":"pulse, subdivisions, kick/snare/bass relationship"},"harmonyChordsKey":{"tags":["Minor","Repeating chords"],"notes":"chord movement, tension/release; omit exact key unless certain"},"instrumentation":{"tags":["Acoustic guitar","Male lead vocals","Female backing vocals"],"notes":"overall roles and how the audible vocal parts interact"},"playingStyle":{"tags":["Fingerpicking"],"notes":"overall techniques"},"wowFactor":{"tags":[],"notes":"specific standout moment or plainly state if none"},"emotionVibeSetting":{"tags":["Reflective"],"notes":"what sounds create the feel + plausible listening setting"},"mix":{"tags":["Vocals up front"],"notes":"foreground/background, stereo width from DSP + audio, reverb/delay"},"fidelity":{"tags":["Clear"],"notes":"clarity, noise floor, distortion/clipping without assuming studio gear"},"vocal":{"tags":["Soft","Breathy"],"notes":"register, timbre, delivery, effects, changes; N/A if instrumental"},"lyricalEvocation":"${LYRICS_UNAVAILABLE}","lyricalTags":[],"songClues":"up to 10 clearly audible words in the original language or blank","uncertainties":[]}
Rules:
- For lyricalEvocation: ${LYRICAL_LISTENING_RULE} For songClues, preserve the original language.
- Collect several concrete listening observations per applicable whole-song field, including how each tagged trait manifests and any audible changes. Use the whole-song checklist for what to listen for. ${GOLDEN_GLOBAL_RULES}
- Never guess artist/gender/studio equipment.`;

const BUDGET_COMBINED_PROMPT = `Listen to the full recording and return ONLY valid JSON combining structure, per-section instrumentation, and whole-track analysis:
{"overview":"whole-track overview","isInstrumental":false,"endingDescription":"how the recording ends","sections":[{"start":0,"end":18,"label":"approved section label","observations":"what happens musically","transitionCue":"audible change","energyShift":"steady","instruments":["Piano"],"roles":"each part role","playingTechniques":"audible techniques","vocals":"audible vocal roles, register and delivery","melody":"","vibe":["Calm"],"uncertainties":"","confidence":"high"}],"global":{"genreEraScene":{"tags":[],"notes":""},"tempoRhythmGroove":{"tags":[],"notes":""},"harmonyChordsKey":{"tags":[],"notes":""},"instrumentation":{"tags":[],"notes":""},"playingStyle":{"tags":[],"notes":""},"wowFactor":{"tags":[],"notes":""},"emotionVibeSetting":{"tags":[],"notes":""},"mix":{"tags":[],"notes":""},"fidelity":{"tags":[],"notes":""},"vocal":{"tags":[],"notes":""}},"lyricalEvocation":"${LYRICS_UNAVAILABLE}","lyricalTags":[],"songClues":"","uncertainties":[]}
Cover 0 to exact duration with intervals <= 60s, no gaps/overlaps. Never guess gender. ${LYRICAL_LISTENING_RULE}
For songClues, use up to ten clearly audible words in the original language, or leave the field empty.
For the global fields, give concrete evidence for every proposed tag. State the tempo class in tempoRhythmGroove notes and explain the main parts and how they interact. ${VOCAL_PARTS_RULE}
${SECTION_NAMING_RULES}`;

function parseJsonSafe(raw: string): any {
  return JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
}

function dspTimingSummary(fp?: AcousticFingerprint | null): string {
  if (!fp) return 'No client DSP timing hints available.';
  return JSON.stringify({
    durationSec: fp.durationSec,
    candidateNoveltyPeaksSec: fp.noveltyPeaks.map(s => `${s}s (${displayTimestamp(s)})`),
    energyDropsSec: fp.energyDrops,
    energyRisesSec: fp.energyRises,
    endingDetected: fp.ending,
    estimatedBpm: fp.estimatedBpm,
  });
}

function dspMixSummary(fp?: AcousticFingerprint | null): string {
  if (!fp) return 'No client DSP stereo/spectral metrics available.';
  return JSON.stringify({
    stereo: fp.stereo,
    spectrum: fp.spectrum,
    fidelity: fp.fidelity,
    ending: fp.ending,
    estimatedBpm: fp.estimatedBpm,
  });
}

function pickListenerFallbackKeys(): string[] | undefined {
  const ctxKey = geminiKeyContext.getStore();
  const paid = paidGeminiApiKey();
  const keys = [...new Set([ctxKey, paid].filter((k): k is string => Boolean(k)))];
  return keys.length ? keys : undefined;
}

function normalizePair(tagsNotes: any): { tags: string[]; notes: string } {
  if (!tagsNotes || typeof tagsNotes !== 'object') return { tags: [], notes: '' };
  const tags = Array.isArray(tagsNotes.tags)
    ? tagsNotes.tags.map((v: unknown) => String(v || '').trim()).filter(Boolean).slice(0, 10)
    : typeof tagsNotes.tags === 'string'
      ? tagsNotes.tags.split(',').map((v: string) => v.trim()).filter(Boolean).slice(0, 10)
      : [];
  const rawNotes = typeof tagsNotes.notes === 'string'
    ? tagsNotes.notes
    : typeof tagsNotes.description === 'string'
      ? tagsNotes.description
      : '';
  const notes = rawNotes.trim().slice(0, 1500);
  return { tags, notes };
}

function normalizeGlobalObject(raw: any): GlobalRawObservations {
  const g = raw?.global ?? raw ?? {};
  return {
    overview: typeof raw?.overview === 'string' ? raw.overview.trim().slice(0, 2000) : '',
    isInstrumental: raw?.isInstrumental === true,
    genreEraScene: normalizePair(g.genreEraScene),
    tempoRhythmGroove: normalizePair(g.tempoRhythmGroove),
    harmonyChordsKey: normalizePair(g.harmonyChordsKey),
    instrumentation: normalizePair(g.instrumentation),
    playingStyle: normalizePair(g.playingStyle),
    wowFactor: normalizePair(g.wowFactor),
    emotionVibeSetting: normalizePair(g.emotionVibeSetting),
    mix: normalizePair(g.mix),
    fidelity: normalizePair(g.fidelity),
    vocal: normalizePair(g.vocal),
    lyricalEvocation: typeof raw?.lyricalEvocation === 'string' ? raw.lyricalEvocation.trim().slice(0, 1200) : LYRICS_UNAVAILABLE,
    lyricalTags: Array.isArray(raw?.lyricalTags) ? raw.lyricalTags.map((v: unknown) => String(v || '').trim()).filter(Boolean).slice(0, 8) : [],
    songClues: typeof raw?.songClues === 'string' ? raw.songClues.trim().split(/\s+/).slice(0, 10).join(' ') : '',
    uncertainties: Array.isArray(raw?.uncertainties) ? raw.uncertainties.map((v: unknown) => String(v || '').trim()).filter(Boolean).slice(0, 15) : [],
  };
}

export async function runListeningSwarm(
  params: {
    audioPart: any;
    duration: number;
    swarmMode: Exclude<SwarmMode, 'legacy'>;
    listenerModel?: ModelId;
    guidanceText?: string;
    songHint?: string;
    fingerprint?: AcousticFingerprint | null;
    deadline: number;
    audioFiles: GeminiAudioFiles;
  },
  generate = generateWithFallback,
): Promise<SwarmListeningBundle> {
  const { audioPart, duration, swarmMode, guidanceText, songHint, fingerprint, deadline, audioFiles } = params;
  const fallbackKeys = pickListenerFallbackKeys();
  const structureModel: ModelId = params.listenerModel ?? GEMINI_HYDROGEN_MODEL;
  const instrumentsModel: ModelId = params.listenerModel ?? GEMINI_HYDROGEN_MODEL;
  const globalModel: ModelId = GEMINI_FLASH_LITE_MODEL;
  const calls: ModelCallCost[] = [];
  const modelsUsed: Record<string, string> = {};

  const trackHint = `Track duration: ${duration > 0 ? `${Math.floor(duration)} seconds (${displayTimestamp(duration)})` : 'unknown'}. Filename clue (unverified): ${JSON.stringify(songHint || '')}.${guidanceText ? `\nUser listening guidance (hypotheses to verify):\n${guidanceText}` : ''}`;

  if (swarmMode === 'b1') {
    const hasNeon = geminiKeysForModel(GEMINI_NEON_MODEL).length > 0;
    const combinedModel: ModelId = hasNeon ? GEMINI_NEON_MODEL : structureModel;
    const agentName = hasNeon ? 'neon_combined_listener' : 'combined_listener';
    reportProgress(hasNeon ? 'Listening with Gemini 4 Neon specialist' : 'Listening with Gemini 4 Hydrogen specialist');
    const runCombinedCall = async (extraPrompt = '') => {
      const started = Date.now();
      const res = await generate(
        {
          model: combinedModel,
          contents: [
            {
              parts: [
                { text: `${trackHint}\nDSP acoustic profile:\n${dspTimingSummary(fingerprint)}\n${dspMixSummary(fingerprint)}${extraPrompt}` },
                audioPart,
              ],
            },
          ],
          config: { systemInstruction: BUDGET_COMBINED_PROMPT, responseMimeType: 'application/json' },
        },
        {
          stage: extraPrompt ? 'Full-track coverage check' : 'Full-track listening',
          deadline: Math.min(deadline, Date.now() + 150000),
          maxAttempts: hasNeon ? 1 : 2,
          audioFiles,
          thinkingLevel: 'LOW',
          fallbackKeys: hasNeon ? undefined : fallbackKeys,
        },
      );
      const modelUsed = res.modelUsed || combinedModel;
      const usage = res.usage ?? emptyTokenUsage();
      calls.push({ agent: agentName, model: modelUsed, usage, costUsd: estimateCallCostUsd(modelUsed, usage), durationMs: Date.now() - started });
      modelsUsed.structure = modelUsed;
      modelsUsed.instruments = modelUsed;
      modelsUsed.global = modelUsed;
      return parseJsonSafe(res.text);
    };

    let parsed = await runCombinedCall();
    let cleaned = cleanEvidence(
      JSON.stringify({
        overview: parsed.overview || 'Track analysis',
        sections: (parsed.sections || []).map((s: any) => ({
          start: s.start,
          end: s.end,
          label: s.label,
          observations: s.observations || s.roles || 'Musical passage',
          uncertainties: s.uncertainties || '',
        })),
        uncertainties: parsed.uncertainties || [],
      }),
      duration,
    );
    const missing = coverageIssues(cleaned.sections, duration);
    if (missing.length && Date.now() + 20000 < deadline) {
      reportProgress('Rechecking full-track coverage');
      parsed = await runCombinedCall(`\nYour previous timeline had coverage errors (${missing.join('; ')}). Cover 0 to ${Math.floor(duration)}s completely with every interval <= 60s.`);
      cleaned = cleanEvidence(
        JSON.stringify({
          overview: parsed.overview || 'Track analysis',
          sections: (parsed.sections || []).map((s: any) => ({
            start: s.start,
            end: s.end,
            label: s.label,
            observations: s.observations || s.roles || 'Musical passage',
            uncertainties: s.uncertainties || '',
          })),
          uncertainties: parsed.uncertainties || [],
        }),
        duration,
      );
    }

    const rawSections = Array.isArray(parsed.sections) ? parsed.sections : [];
    const sections: StructureSectionNote[] = cleaned.sections.map((sec, idx) => {
      const match = rawSections.find((r: any) => Math.round(Number(r?.start)) === sec.start) ?? rawSections[idx];
      return {
        start: sec.start,
        end: sec.end,
        label: sec.label || 'section',
        observations: sec.observations,
        transitionCue: typeof match?.transitionCue === 'string' ? match.transitionCue : '',
        energyShift: typeof match?.energyShift === 'string' ? match.energyShift : 'steady',
        uncertainties: sec.uncertainties,
        confidence: (['high', 'medium', 'low'].includes(match?.confidence) ? match.confidence : 'medium') as 'high' | 'medium' | 'low',
      };
    });

    const instruments: InstrumentIntervalNote[] = cleaned.sections.map((sec, idx) => {
      const match = rawSections.find((r: any) => Math.round(Number(r?.start)) === sec.start) ?? rawSections[idx];
      return {
        start: sec.start,
        end: sec.end,
        instruments: Array.isArray(match?.instruments) ? match.instruments.map(String) : [],
        roles: typeof match?.roles === 'string' ? match.roles : sec.observations,
        playingTechniques: typeof match?.playingTechniques === 'string' ? match.playingTechniques : '',
        vocals: typeof match?.vocals === 'string' ? match.vocals : '',
        melody: typeof match?.melody === 'string' ? match.melody : '',
        vibe: Array.isArray(match?.vibe) ? match.vibe.map(String) : [],
        uncertainties: sec.uncertainties,
        confidence: (['high', 'medium', 'low'].includes(match?.confidence) ? match.confidence : 'medium') as 'high' | 'medium' | 'low',
      };
    });

    return {
      structure: {
        overview: cleaned.overview,
        sections,
        endingDescription: typeof parsed.endingDescription === 'string' ? parsed.endingDescription : '',
        uncertainties: cleaned.uncertainties,
      },
      instruments,
      global: normalizeGlobalObject(parsed),
      calls,
      modelsUsed,
    };
  }

  // A1/A2 MODE: parallel focused listeners sharing one uploaded Gemini file & context cache.
  reportProgress('Listening with parallel Hydrogen specialists');

  const runStructure = async (): Promise<SwarmListeningBundle['structure']> => {
    const attemptPass = async (repairNote = '') => {
      const started = Date.now();
      const res = await generate(
        {
          model: structureModel,
          contents: [{ parts: [{ text: `${trackHint}\nDSP Timing Anchors:\n${dspTimingSummary(fingerprint)}${repairNote}` }, audioPart] }],
          config: { systemInstruction: STRUCTURE_PROMPT, responseMimeType: 'application/json' },
        },
        {
          stage: repairNote ? 'Full-track coverage check' : 'Structure and timing analysis',
          deadline: Math.min(deadline, Date.now() + 125000),
          maxAttempts: 2,
          audioFiles,
          thinkingLevel: 'LOW',
          fallbackKeys,
          cacheSharedSystem: SHARED_AUDIO_CACHE_SYSTEM,
        },
      );
      const modelUsed = res.modelUsed || structureModel;
      const usage = res.usage ?? emptyTokenUsage();
      calls.push({ agent: 'structure_listener', model: modelUsed, usage, costUsd: estimateCallCostUsd(modelUsed, usage), durationMs: Date.now() - started });
      modelsUsed.structure = modelUsed;
      return parseJsonSafe(res.text);
    };

    let data = await attemptPass();
    let cleaned = cleanEvidence(
      JSON.stringify({
        overview: data.overview || 'Structural listening overview',
        sections: (data.sections || []).map((s: any) => ({
          start: s.start,
          end: s.end,
          label: s.label,
          observations: s.observations || s.transitionCue || 'Musical passage',
          uncertainties: s.uncertainties || '',
        })),
        uncertainties: data.uncertainties || [],
      }),
      duration,
    );

    const issues = coverageIssues(cleaned.sections, duration);
    if (issues.length && Date.now() + 18000 < deadline) {
      reportProgress('Rechecking full-track coverage');
      data = await attemptPass(`\nPrevious timeline failed validation: ${issues.join('; ')}. Listen again and return 0 to ${Math.floor(duration)}s with no gaps or >60s intervals.`);
      cleaned = cleanEvidence(
        JSON.stringify({
          overview: data.overview || 'Structural listening overview',
          sections: (data.sections || []).map((s: any) => ({
            start: s.start,
            end: s.end,
            label: s.label,
            observations: s.observations || s.transitionCue || 'Musical passage',
            uncertainties: s.uncertainties || '',
          })),
          uncertainties: data.uncertainties || [],
        }),
        duration,
      );
    }

    const rawSecs = Array.isArray(data.sections) ? data.sections : [];
    const sections: StructureSectionNote[] = cleaned.sections.map((sec, idx) => {
      const orig = rawSecs.find((r: any) => Math.round(Number(r?.start)) === sec.start) ?? rawSecs[idx];
      return {
        start: sec.start,
        end: sec.end,
        label: sec.label || 'section',
        observations: sec.observations,
        transitionCue: typeof orig?.transitionCue === 'string' ? orig.transitionCue : '',
        energyShift: typeof orig?.energyShift === 'string' ? orig.energyShift : 'steady',
        uncertainties: sec.uncertainties,
        confidence: (['high', 'medium', 'low'].includes(orig?.confidence) ? orig.confidence : 'medium') as 'high' | 'medium' | 'low',
      };
    });

    return {
      overview: cleaned.overview,
      sections,
      endingDescription: typeof data.endingDescription === 'string' ? data.endingDescription : '',
      uncertainties: cleaned.uncertainties,
    };
  };

  const runInstruments = async (): Promise<InstrumentIntervalNote[]> => {
    const started = Date.now();
    const res = await generate(
      {
        model: instrumentsModel,
        contents: [{ parts: [{ text: `${trackHint}\nCandidate transition times from DSP: ${JSON.stringify(fingerprint?.noveltyPeaks ?? [])}` }, audioPart] }],
        config: { systemInstruction: INSTRUMENTS_PROMPT, responseMimeType: 'application/json' },
      },
      {
        stage: 'Instrument and vocal analysis',
        deadline: Math.min(deadline, Date.now() + 115000),
        maxAttempts: 2,
        audioFiles,
        thinkingLevel: 'LOW',
        fallbackKeys,
        cacheSharedSystem: SHARED_AUDIO_CACHE_SYSTEM,
      },
    );
    const modelUsed = res.modelUsed || instrumentsModel;
    const usage = res.usage ?? emptyTokenUsage();
    calls.push({ agent: 'instruments_listener', model: modelUsed, usage, costUsd: estimateCallCostUsd(modelUsed, usage), durationMs: Date.now() - started });
    modelsUsed.instruments = modelUsed;
    const data = parseJsonSafe(res.text);
    const list = Array.isArray(data?.intervals) ? data.intervals : [];
    return list.map((item: any) => ({
      start: Math.max(0, Math.round(Number(item?.start ?? 0))),
      end: Math.max(1, Math.round(Number(item?.end ?? duration))),
      instruments: Array.isArray(item?.instruments) ? item.instruments.map(String).filter(Boolean) : [],
      roles: typeof item?.roles === 'string' ? item.roles.trim() : '',
      playingTechniques: typeof item?.playingTechniques === 'string' ? item.playingTechniques.trim() : '',
      vocals: typeof item?.vocals === 'string' ? item.vocals.trim() : '',
      melody: typeof item?.melody === 'string' ? item.melody.trim() : '',
      vibe: Array.isArray(item?.vibe) ? item.vibe.map(String).filter(Boolean) : [],
      uncertainties: typeof item?.uncertainties === 'string' ? item.uncertainties.trim() : '',
      confidence: (['high', 'medium', 'low'].includes(item?.confidence) ? item.confidence : 'medium') as 'high' | 'medium' | 'low',
    }));
  };

  const runGlobal = async (): Promise<GlobalRawObservations> => {
    const started = Date.now();
    const res = await generate(
      {
        model: globalModel,
        contents: [{ parts: [{ text: `${trackHint}\nDSP Mix, Stereo & Fidelity Telemetry:\n${dspMixSummary(fingerprint)}` }, audioPart] }],
        config: { systemInstruction: GLOBAL_PROMPT, responseMimeType: 'application/json' },
      },
      {
        stage: 'Global music analysis',
        deadline: Math.min(deadline, Date.now() + 100000),
        maxAttempts: 2,
        audioFiles,
        thinkingLevel: 'MINIMAL',
        fallbackKeys,
      },
    );
    const modelUsed = res.modelUsed || globalModel;
    const usage = res.usage ?? emptyTokenUsage();
    calls.push({ agent: 'global_listener', model: modelUsed, usage, costUsd: estimateCallCostUsd(modelUsed, usage), durationMs: Date.now() - started });
    modelsUsed.global = modelUsed;
    return normalizeGlobalObject(parseJsonSafe(res.text));
  };

  // Run Structure first when large upload is needed OR run all three in parallel:
  // GeminiAudioFiles deduplicates upload per API key; running Structure slightly staggered or
  // passing the audioPart works cleanly when inline or cached after first upload.
  const [structRes, instRes, globRes] = await Promise.allSettled([
    runStructure(),
    runInstruments(),
    runGlobal(),
  ]);

  if (structRes.status === 'rejected') {
    throw structRes.reason instanceof Error ? structRes.reason : new AnalysisError('AI_INCOMPLETE', 502, 'Structure listening specialist could not segment the track.');
  }

  const structure = structRes.value;
  if (!structure.sections.length || (duration > 0 && coverageIssues(structure.sections, duration).length > 0)) {
    throw new AnalysisError('AI_INCOMPLETE', 502, 'The AI could not verify segmentation across the full recording. Please retry or choose another model; an incomplete timeline has not been saved.');
  }

  const instruments: InstrumentIntervalNote[] =
    instRes.status === 'fulfilled' && instRes.value.length
      ? instRes.value
      : structure.sections.map(s => ({
          start: s.start,
          end: s.end,
          instruments: [],
          roles: s.observations,
          playingTechniques: '',
          vocals: '',
          melody: '',
          vibe: [],
          uncertainties: s.uncertainties || 'Instrument specialist unavailable; derived from structural notes.',
          confidence: 'low',
        }));

  const fallbackInstrumentTags = [...new Set(instruments.flatMap(i => i.instruments).map(s => s.trim()).filter(Boolean))].slice(0, 10);
  const fallbackInstrumentNotes = fallbackInstrumentTags.length
    ? `Audible parts across the track include ${fallbackInstrumentTags.join(', ')}.`
    : structure.overview;
  const global: GlobalRawObservations =
    globRes.status === 'fulfilled'
      ? globRes.value
      : normalizeGlobalObject({
          overview: structure.overview,
          uncertainties: structure.uncertainties,
          global: {
            ...(fallbackInstrumentTags.length ? { instrumentation: { tags: fallbackInstrumentTags, notes: fallbackInstrumentNotes } } : {}),
          },
        });

  return { structure, instruments, global, calls, modelsUsed };
}
