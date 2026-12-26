import { vocalInstrumentTags } from '../../shared/vocalParts.js';
import { lintAnnotation, type AnnotationLintReport } from '../../shared/annotationLint.js';
import { cleanSectionDescription, parseAnnotation, serializeAnnotation, type AnnotationSection } from '../../shared/annotationParser.js';
import { OUTRO_LABEL, SECTION_NAMING_RULES, SECTION_TYPES } from '../../shared/annotationSections.js';
import { GOLDEN_NARRATIVE_RULES } from '../../shared/goldenAnnotation.js';
import { INPUT_LANGUAGE_RULES } from '../../shared/inputLanguage.js';
import { displayTimestamp, timestampSeconds } from '../../shared/manualSegments.js';
import { MELODY_INSTRUCTION } from '../../shared/melody.js';
import { GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, NEMOTRON_MODEL, type ModelId } from '../../shared/models.js';
import { NATURAL_MUSIC_WRITING } from '../../shared/naturalMusicWriting.js';
import { splitResearch } from '../../shared/research.js';
import { geminiApiKeys, geminiKeysForModel } from '../apiKeys.js';
import { generateWithFallback } from '../providers.js';
import { getActivePlaybook, saveRevision } from '../supabase.js';
import { emptyTokenUsage, estimateCallCostUsd } from '../tokenPricing.js';

const SURGICAL_REFINE_PROMPT = `You refine a SINGLE timeline segment using a short audio clip surrounding that segment.
You receive:
1. The audio clip covering [clipStartSec .. clipEndSec].
2. The target segment JSON and read-only neighbor context (previous/next narratives so you avoid repeating openings).
3. The human annotator's specific correction instructions.

Return ONLY valid JSON for the updated target segment:
{
  "startTime": "1:15",
  "type": "approved section label",
  "description": "Standalone revised narrative matching all tagged instruments and describing audible changes.",
  "instruments": "Comma-separated instruments",
  "vibe": "Comma-separated mood/energy tags",
  "melody": "One complete sentence about an eligible instrumental melody, or empty string."
}

RULES:
- Update ONLY based on audible evidence in the clip and the user's correction request.
- Preserve chronological startTime (must stay strictly between previousStart and nextStart if present, and 0:00 if segmentIndex === 0).
- Never guess vocal gender or copy phrases from neighbors.
- Keep descriptions standalone with no cross-row references and no parentheses.
${GOLDEN_NARRATIVE_RULES}
${NATURAL_MUSIC_WRITING}
${MELODY_INSTRUCTION}
${SECTION_NAMING_RULES}
${INPUT_LANGUAGE_RULES}`;

const APPROVED_SECTION_SET = new Set(SECTION_TYPES.map(s => s.toLowerCase()));

export async function refineSingleSegment(
  params: {
    runId?: string | null;
    fullAnnotation: string;
    segmentIndex: number;
    totalDuration: number;
    audioClip: { data: string; type: string; clipStartSec: number; clipEndSec: number };
    feedback: string;
    requestedModel?: ModelId;
    createdBy?: string | null;
  },
  generate = generateWithFallback,
): Promise<{
  text: string;
  updatedSection: AnnotationSection;
  lintReport: AnnotationLintReport;
  estimatedCostUsd: number;
  modelUsed: string;
}> {
  const { research, audioQaIncomplete } = splitResearch(params.fullAnnotation);
  const parsed = parseAnnotation(params.fullAnnotation);
  if (params.segmentIndex < 0 || params.segmentIndex >= parsed.sections.length) {
    throw new Error('Selected segment index is out of range.');
  }

  const target = parsed.sections[params.segmentIndex];
  const prevSection = parsed.sections[params.segmentIndex - 1];
  const nextSection = parsed.sections[params.segmentIndex + 1];
  const prevStartSec = prevSection ? timestampSeconds(prevSection.startTime) : -1;
  const nextStartSec = nextSection
    ? timestampSeconds(nextSection.startTime)
    : Math.max(1, Math.floor(params.totalDuration || 0));

  const neonKeys = geminiKeysForModel(GEMINI_NEON_MODEL);
  const model: ModelId =
    params.requestedModel === GEMINI_NEON_MODEL && neonKeys.length > 0
      ? GEMINI_NEON_MODEL
      : params.requestedModel &&
          params.requestedModel !== GEMINI_NEON_MODEL &&
          params.requestedModel !== NEMOTRON_MODEL
        ? params.requestedModel
        : GEMINI_HYDROGEN_MODEL;
  const fallbackKeys = geminiApiKeys().length === 0 ? neonKeys : undefined;

  const playbook = await getActivePlaybook();
  const promptPayload = {
    segmentIndex: params.segmentIndex,
    clipWindowSec: [params.audioClip.clipStartSec, params.audioClip.clipEndSec],
    targetSegment: target,
    userCorrection: params.feedback.trim(),
    boundsConstraint: {
      mustBeZero: params.segmentIndex === 0,
      minStartSec: params.segmentIndex === 0 ? 0 : prevStartSec + 1,
      maxStartSec: nextStartSec > 0 ? nextStartSec - 1 : undefined,
    },
    readOnlyNeighbors: {
      previousNarrative: prevSection?.description || null,
      nextNarrative: nextSection?.description || null,
    },
  };

  const res = await generate(
    {
      model,
      contents: [
        {
          parts: [
            { text: JSON.stringify(promptPayload) },
            { inlineData: { data: params.audioClip.data, mimeType: params.audioClip.type } },
          ],
        },
      ],
      config: { systemInstruction: SURGICAL_REFINE_PROMPT, responseMimeType: 'application/json' },
    },
    { deadline: Date.now() + 90000, maxAttempts: 2, thinkingLevel: 'LOW', fallbackKeys },
  );

  const used = res.modelUsed || model;
  const usage = res.usage ?? emptyTokenUsage();
  const costUsd = estimateCallCostUsd(used, usage);

  const raw = JSON.parse(res.text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  let nextStart = target.startTime;
  if (params.segmentIndex > 0 && typeof raw.startTime === 'string') {
    const candidateSec = timestampSeconds(raw.startTime.trim().replace(/^\[(.*)\]$/, '$1'));
    if (
      Number.isFinite(candidateSec) &&
      candidateSec > prevStartSec &&
      (!Number.isFinite(nextStartSec) || nextStartSec <= 0 || candidateSec < nextStartSec)
    ) {
      nextStart = displayTimestamp(candidateSec);
    }
  }

  const rawType = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : target.type.toLowerCase();
  const updatedSection: AnnotationSection = {
    startTime: params.segmentIndex === 0 ? '0:00' : nextStart,
    type: params.segmentIndex === parsed.sections.length - 1 ? OUTRO_LABEL : APPROVED_SECTION_SET.has(rawType) ? rawType : target.type,
    description: typeof raw.description === 'string' && raw.description.trim() ? cleanSectionDescription(raw.description.trim()) || target.description : target.description,
    instruments: typeof raw.instruments === 'string' ? raw.instruments.trim() : target.instruments,
    vibe: typeof raw.vibe === 'string' ? raw.vibe.trim() : target.vibe,
    melody: typeof raw.melody === 'string' ? raw.melody.trim() : target.melody,
    isUnsure: false,
  };
  updatedSection.instruments = vocalInstrumentTags(updatedSection.description, updatedSection.instruments);
  updatedSection.isUnsure =
    updatedSection.instruments.includes('?') ||
    /uncertain|possibly|likely/i.test(updatedSection.instruments + ' ' + updatedSection.description);

  const updatedSections = parsed.sections.map((s, idx) => (idx === params.segmentIndex ? updatedSection : s));
  const text = serializeAnnotation(updatedSections, parsed.globalMetadata, research, audioQaIncomplete);
  const lintReport = lintAnnotation(text, params.totalDuration, playbook.clicheBlocklist);

  await saveRevision({
    runId: params.runId ?? null,
    createdBy: params.createdBy ?? null,
    revisionType: 'surgical_segment',
    segmentIndex: params.segmentIndex,
    instruction: params.feedback,
    beforeText: target.description,
    afterText: updatedSection.description,
    fieldDiffs: { before: target, after: updatedSection },
    accepted: true,
    estimatedCostUsd: costUsd,
  });

  return { text, updatedSection, lintReport, estimatedCostUsd: costUsd, modelUsed: used };
}
