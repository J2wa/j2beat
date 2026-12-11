import { lintAnnotation, type AnnotationLintReport } from '../../shared/annotationLint.js';
import { serializeAnnotation, type AnnotationSection, type GlobalMetadata } from '../../shared/annotationParser.js';
import { SECTION_TYPES } from '../../shared/annotationSections.js';
import { GLOBAL_MATRIX_PROSE_RULE, VOCAL_PARTS_RULE } from '../../shared/goldenAnnotation.js';
import { displayTimestamp, timestampSeconds } from '../../shared/manualSegments.js';
import { GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type ModelId, type SwarmMode } from '../../shared/models.js';
import type { ResearchReport } from '../../shared/research.js';
import type { ModelCallCost, PatchOperation, SegmentConfidence } from '../../shared/swarmTypes.js';
import { geminiKeysForModel, paidGeminiApiKey } from '../apiKeys.js';
import { reportProgress } from '../progress.js';
import { GeminiAudioFiles, generateWithFallback } from '../providers.js';
import { emptyTokenUsage, estimateCallCostUsd } from '../tokenPricing.js';

const PATCH_CRITIC_PROMPT = `You are the Audio Patch Critic.
Listen to the original audio and audit the structured annotation draft + deterministic lint issues.
Return ONLY valid JSON containing surgical patch operations:
{"patches":[...]}
Allowed patch objects:
1. {"op":"shift_boundary","segmentIndex":1,"newStartTime":"0:34","reason":"audible drum entry starts at 0:34"}
   (Never shift segmentIndex 0 away from 0:00; keep chronological order and <= 60s segments.)
2. {"op":"split_section","segmentIndex":2,"splitAtTime":"1:32","secondLabel":"chorus","firstDescription":"...","secondDescription":"...","firstInstruments":"...","secondInstruments":"...","reason":"..."}
   (Use to split any segment > 50-60s or missed structural change.)
3. {"op":"update_section","segmentIndex":0,"type":"optional","description":"optional","instruments":"optional","vibe":"optional","melody":"optional","reason":"..."}
4. {"op":"update_global","key":"mix|fidelity|tempoRhythmGroove|...","value":"corrected prose or tags","reason":"..."}
5. {"op":"flag_uncertainty","segmentIndex":1,"level":"low|medium","reason":"synth vs organ ambiguous"}

Rules:
- Fix every lint error/warning where audio evidence supports it (e.g., missing instrument role, unapproved label, missing ending cue in final row, cliché phrases, repeated openings, wrong boundary timing).
- Keep the final row labeled Outro and preserve the observed ending. For any changed global field, state the tempo class in Tempo, Rhythm & Groove and explicitly name and explain the matching tags. Update both tags and prose when necessary. ${GLOBAL_MATRIX_PROSE_RULE}
- Never invent facts or infer vocal identity. ${VOCAL_PARTS_RULE}
- If the draft already matches the audio accurately, return {"patches":[]}.`;

function sortAndValidateSections(sections: AnnotationSection[], durationSec: number): boolean {
  if (!sections.length) return false;
  const starts = sections.map(s => timestampSeconds(s.startTime));
  if (starts[0] !== 0) return false;
  for (let i = 0; i < starts.length; i++) {
    if (!Number.isFinite(starts[i]) || starts[i] < 0) return false;
    if (i > 0 && starts[i] <= starts[i - 1]) return false;
    if (durationSec > 0) {
      if (starts[i] >= Math.floor(durationSec)) return false;
      const end = i + 1 < starts.length ? starts[i + 1] : Math.floor(durationSec);
      if (end - starts[i] > 60) return false;
    }
  }
  return true;
}

export function applyStructuredPatches(
  initialSections: AnnotationSection[],
  initialGlobal: GlobalMetadata,
  initialConfidence: SegmentConfidence[],
  durationSec: number,
  patches: unknown,
): {
  sections: AnnotationSection[];
  globalMetadata: GlobalMetadata;
  segmentConfidence: SegmentConfidence[];
  applied: PatchOperation[];
} {
  let sections = initialSections.map(s => ({ ...s }));
  const globalMetadata: GlobalMetadata = { ...initialGlobal };
  let segmentConfidence = initialConfidence.map(c => ({ ...c }));
  const applied: PatchOperation[] = [];
  if (!Array.isArray(patches)) return { sections, globalMetadata, segmentConfidence, applied };

  const approvedSet = new Set(SECTION_TYPES.map(s => s.toLowerCase()));

  for (const raw of patches) {
    if (!raw || typeof raw !== 'object' || typeof raw.op !== 'string') continue;
    const candidateSections = sections.map(s => ({ ...s }));
    const candidateConfidence = segmentConfidence.map(c => ({ ...c }));

    if (raw.op === 'shift_boundary') {
      const idx = Number(raw.segmentIndex);
      const sec = timestampSeconds(String(raw.newStartTime ?? ''));
      if (!Number.isInteger(idx) || idx <= 0 || idx >= candidateSections.length || !Number.isFinite(sec)) continue;
      candidateSections[idx].startTime = displayTimestamp(sec);
      if (sortAndValidateSections(candidateSections, durationSec)) {
        sections = candidateSections;
        if (candidateConfidence[idx]) candidateConfidence[idx].startTime = candidateSections[idx].startTime;
        segmentConfidence = candidateConfidence;
        applied.push(raw as PatchOperation);
      }
    } else if (raw.op === 'split_section') {
      const idx = Number(raw.segmentIndex);
      const splitSec = timestampSeconds(String(raw.splitAtTime ?? ''));
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidateSections.length || !Number.isFinite(splitSec)) continue;
      const target = candidateSections[idx];
      const curStart = timestampSeconds(target.startTime);
      const nextStart = idx + 1 < candidateSections.length ? timestampSeconds(candidateSections[idx + 1].startTime) : Math.floor(durationSec || splitSec + 30);
      if (!(splitSec > curStart && splitSec < nextStart)) continue;
      const secondLabel = String(raw.secondLabel ?? target.type).trim().toLowerCase();
      const firstCopy: AnnotationSection = {
        ...target,
        description: typeof raw.firstDescription === 'string' && raw.firstDescription.trim() ? raw.firstDescription.trim() : target.description,
        instruments: typeof raw.firstInstruments === 'string' && raw.firstInstruments.trim() ? raw.firstInstruments.trim() : target.instruments,
      };
      const secondCopy: AnnotationSection = {
        ...target,
        startTime: displayTimestamp(splitSec),
        type: approvedSet.has(secondLabel) ? secondLabel : target.type,
        description: typeof raw.secondDescription === 'string' && raw.secondDescription.trim() ? raw.secondDescription.trim() : target.description,
        instruments: typeof raw.secondInstruments === 'string' && raw.secondInstruments.trim() ? raw.secondInstruments.trim() : target.instruments,
      };
      candidateSections.splice(idx, 1, firstCopy, secondCopy);
      if (sortAndValidateSections(candidateSections, durationSec)) {
        sections = candidateSections;
        candidateConfidence.splice(idx + 1, 0, { startTime: secondCopy.startTime, level: 'medium', reason: String(raw.reason || 'Split verified by audio critic') });
        segmentConfidence = candidateConfidence;
        applied.push(raw as PatchOperation);
      }
    } else if (raw.op === 'update_section') {
      const idx = Number(raw.segmentIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidateSections.length) continue;
      const target = candidateSections[idx];
      if (typeof raw.type === 'string' && approvedSet.has(raw.type.trim().toLowerCase())) {
        target.type = raw.type.trim().toLowerCase();
      }
      if (typeof raw.description === 'string' && raw.description.trim()) target.description = raw.description.trim();
      if (typeof raw.instruments === 'string' && raw.instruments.trim()) target.instruments = raw.instruments.trim();
      if (typeof raw.vibe === 'string') target.vibe = raw.vibe.trim();
      if (typeof raw.melody === 'string') target.melody = raw.melody.trim();
      target.isUnsure = target.instruments.includes('?') || /uncertain|possibly|likely/i.test(target.instruments + ' ' + target.description);
      sections = candidateSections;
      applied.push(raw as PatchOperation);
    } else if (raw.op === 'update_global') {
      const key = String(raw.key ?? '') as keyof GlobalMetadata;
      if (key !== 'lyrics' && key !== 'lyricsTags' && Object.prototype.hasOwnProperty.call(globalMetadata, key) && typeof raw.value === 'string') {
        const trimmed = raw.value.trim();
        if (key.endsWith('Tags') || trimmed.length > 0) {
          globalMetadata[key] = trimmed;
          applied.push(raw as PatchOperation);
        }
      }
    } else if (raw.op === 'flag_uncertainty') {
      const idx = Number(raw.segmentIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= candidateSections.length) continue;
      const level = raw.level === 'low' ? 'low' : 'medium';
      if (!candidateConfidence[idx]) {
        candidateConfidence[idx] = { startTime: candidateSections[idx].startTime, level, reason: String(raw.reason || '') };
      } else {
        candidateConfidence[idx] = { ...candidateConfidence[idx], level, reason: String(raw.reason || candidateConfidence[idx].reason || '') };
      }
      segmentConfidence = candidateConfidence;
      applied.push(raw as PatchOperation);
    }
  }

  return { sections, globalMetadata, segmentConfidence, applied };
}

export async function runAudioPatchCritic(
  params: {
    audioPart: any;
    duration: number;
    swarmMode: Exclude<SwarmMode, 'legacy'>;
    sections: AnnotationSection[];
    globalMetadata: GlobalMetadata;
    segmentConfidence: SegmentConfidence[];
    research: ResearchReport;
    clicheBlocklist: string[];
    criticModel?: ModelId;
    deadline: number;
    audioFiles: GeminiAudioFiles;
  },
  generate = generateWithFallback,
): Promise<{
  sections: AnnotationSection[];
  globalMetadata: GlobalMetadata;
  segmentConfidence: SegmentConfidence[];
  markdown: string;
  lintReport: AnnotationLintReport;
  patchesApplied: PatchOperation[];
  audioQaIncomplete: boolean;
  calls: ModelCallCost[];
}> {
  let { sections, globalMetadata, segmentConfidence } = params;
  let markdown = serializeAnnotation(sections, globalMetadata, params.research, false);
  let lintReport = lintAnnotation(markdown, params.duration, params.clicheBlocklist);
  const calls: ModelCallCost[] = [];
  const patchesApplied: PatchOperation[] = [];
  const hasLowConfidence = segmentConfidence.some(c => c.level === 'low');

  const shouldRunAudioCritic =
    !lintReport.passed || lintReport.score < 96 || hasLowConfidence ||
    lintReport.issues.some(issue =>
      issue.code === 'GLOBAL_TAG_NOT_EXPLAINED' ||
      issue.code === 'FEW_GLOBAL_TAGS' ||
      issue.code === 'MISSING_TEMPO_BUCKET' ||
      issue.code === 'MISSING_GLOBAL_DESCRIPTION',
    );

  if (!shouldRunAudioCritic || Date.now() + 18000 >= params.deadline) {
    return {
      sections,
      globalMetadata,
      segmentConfidence,
      markdown: shouldRunAudioCritic
        ? serializeAnnotation(sections, globalMetadata, params.research, true)
        : markdown,
      lintReport,
      patchesApplied,
      audioQaIncomplete: shouldRunAudioCritic,
      calls,
    };
  }

  reportProgress('Reviewing draft against audio');
  const fallbackKeys = [...new Set([...geminiKeysForModel(GEMINI_NEON_MODEL), paidGeminiApiKey()].filter((k): k is string => Boolean(k)))];
  const primaryCritic: ModelId = params.criticModel ?? GEMINI_HYDROGEN_MODEL;
  let audioQaIncomplete = true;

  const invokeCritic = async (model: ModelId, agentLabel: string) => {
    const started = Date.now();
    const res = await generate(
      {
        model,
        contents: [
          {
            parts: [
              {
                text: JSON.stringify({
                  durationSec: params.duration,
                  sections: sections.map((s, index) => ({ index, ...s })),
                  globalMetadata,
                  lintIssues: lintReport.issues,
                  lowConfidenceSegments: segmentConfidence.filter(c => c.level !== 'high'),
                }),
              },
              params.audioPart,
            ],
          },
        ],
        config: { systemInstruction: PATCH_CRITIC_PROMPT, responseMimeType: 'application/json' },
      },
      {
        deadline: Math.min(params.deadline, Date.now() + 45000),
        maxAttempts: 2,
        audioFiles: params.audioFiles,
        thinkingLevel: 'LOW',
        fallbackKeys: fallbackKeys.length ? fallbackKeys : undefined,
      },
    );
    const used = res.modelUsed || model;
    const u = res.usage ?? emptyTokenUsage();
    calls.push({ agent: agentLabel, model: used, usage: u, costUsd: estimateCallCostUsd(used, u), durationMs: Date.now() - started });
    const parsed = JSON.parse(res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
    return parsed?.patches;
  };

  try {
    const patches = await invokeCritic(primaryCritic, 'audio_patch_critic');
    const result = applyStructuredPatches(sections, globalMetadata, segmentConfidence, params.duration, patches);
    sections = result.sections;
    globalMetadata = result.globalMetadata;
    segmentConfidence = result.segmentConfidence;
    patchesApplied.push(...result.applied);
    markdown = serializeAnnotation(sections, globalMetadata, params.research, false);
    lintReport = lintAnnotation(markdown, params.duration, params.clicheBlocklist);
    audioQaIncomplete = false;
  } catch {
    audioQaIncomplete = true;
  }

  return {
    sections,
    globalMetadata,
    segmentConfidence,
    markdown: serializeAnnotation(sections, globalMetadata, params.research, audioQaIncomplete),
    lintReport,
    patchesApplied,
    audioQaIncomplete,
    calls,
  };
}
