import type { LintIssue } from '../../shared/annotationLint';
import { parseAnnotation, serializeAnnotation, type GlobalMetadata } from '../../shared/annotationParser';
import { displayTimestamp, timestampSeconds } from '../../shared/manualSegments';
import { splitResearch } from '../../shared/research';
import { bpmToTempoBucket } from '../../shared/goldenAnnotation';
import { reconcileGeneratedMatrix } from '../../shared/globalMatrix';
import { OUTRO_LABEL } from '../../shared/annotationSections';
import type { AcousticFingerprint } from '../../shared/swarmTypes';

const GENDER_PATTERN = /\b(?:female|male|man|woman|boy|girl|masculine|feminine)\b/i;

export const GLOBAL_LABEL_TO_KEY: Record<string, { proseKey: keyof GlobalMetadata; tagsKey?: keyof GlobalMetadata }> = {
  'Genre, Era & Scene': { proseKey: 'genreEraScene', tagsKey: 'genreEraSceneTags' },
  'Tempo, Rhythm & Groove': { proseKey: 'tempoRhythmGroove', tagsKey: 'tempoRhythmGrooveTags' },
  'Harmony, Chords & Key': { proseKey: 'harmonyChordsKey', tagsKey: 'harmonyChordsKeyTags' },
  'Instrumentation': { proseKey: 'instrumentation', tagsKey: 'instrumentationTags' },
  'Playing Style': { proseKey: 'playingStyle', tagsKey: 'playingStyleTags' },
  'Wow Factor': { proseKey: 'wowFactor', tagsKey: 'wowFactorTags' },
  'Emotion, Vibe & Setting': { proseKey: 'emotionVibeSetting', tagsKey: 'emotionVibeSettingTags' },
  'Mix & Production': { proseKey: 'mix', tagsKey: 'mixTags' },
  'Sonic Fidelity': { proseKey: 'fidelity', tagsKey: 'fidelityTags' },
  'Vocal Expression': { proseKey: 'vocal', tagsKey: 'vocalTags' },
  'Lyrical Evocation': { proseKey: 'lyrics', tagsKey: 'lyricsTags' },
};

export function stripParenthesesOutsideLinks(text: string): string {
  if (!text) return text;
  const links: string[] = [];
  const tokenized = text.replace(/\[[^\]]*\]\([^)]*\)/g, match => {
    links.push(match);
    return `__ACES_LINK_${links.length - 1}__`;
  });
  const stripped = tokenized
    .replace(/[()]/g, '')
    .replace(/ {2,}/g, ' ')
    .replace(/ ([.,;:!?])/g, '$1')
    .trim();
  return stripped.replace(/__ACES_LINK_(\d+)__/g, (_, idx) => links[Number(idx)] ?? '');
}

export function convertGenderedVocalTag(tag: string): string {
  const trimmed = tag.trim();
  if (!trimmed || !GENDER_PATTERN.test(trimmed)) return trimmed;
  if (/\b(?:backing|background)\b/i.test(trimmed)) return 'Backing vocals';
  if (/\bharmon(?:y|ies)\b/i.test(trimmed)) return 'Vocal harmony';
  if (/\b(?:rap|mc|emcee)\b/i.test(trimmed)) return 'Rap vocals';
  if (/\b(?:choir|chorus|ensemble)\b/i.test(trimmed)) return 'Choir';
  if (/\bad[- ]?libs?\b/i.test(trimmed)) return 'Vocal ad-libs';
  return 'Lead vocals';
}

export function neutralizeGenderedVocalProse(text: string): string {
  if (!text) return text;
  let updated = text.replace(
    /\b(?:female|male|masculine|feminine)\s+(lead\s+vocals?|backing\s+vocals?|background\s+vocals?|vocalists?|singers?|rappers?|voices?|vocals?|singing|delivery|timbre|tone|register|falsetto|harmonies|harmony)\b/gi,
    (full, noun: string) => {
      const startsUpper = /^[A-Z]/.test(full);
      return startsUpper ? noun.charAt(0).toUpperCase() + noun.slice(1) : noun;
    },
  );
  updated = updated
    .replace(/\b(?:woman|man|boy|girl)\s+(singing|rapping)\b/gi, (full, verb: string) => {
      const prefix = /^[A-Z]/.test(full) ? 'Vocalist ' : 'vocalist ';
      return `${prefix}${verb}`;
    })
    .replace(/\b(?:female|male|masculine|feminine|woman|man|boy|girl)\b/gi, full =>
      /^[A-Z]/.test(full) ? 'Vocalist' : 'vocalist',
    )
    .replace(/ {2,}/g, ' ')
    .replace(/ ([.,;:!?])/g, '$1')
    .trim();
  return updated;
}

export { bpmToTempoBucket };

export function pickBestSplitSecond(
  startSec: number,
  endSec: number,
  fingerprint?: AcousticFingerprint | null,
): { second: number; source: 'dsp-peak' | 'midpoint' } {
  let lo = Math.max(startSec + 5, endSec - 60);
  let hi = Math.min(endSec - 5, startSec + 60);
  if (lo > hi) {
    lo = Math.min(endSec - 5, startSec + 20);
    hi = Math.min(endSec - 5, startSec + 60);
  }
  if (lo > hi) {
    lo = startSec + 1;
    hi = Math.max(lo, endSec - 1);
  }
  const mid = (lo + hi) / 2;
  const rawCandidates = fingerprint?.noveltyPeaks?.length
    ? fingerprint.noveltyPeaks
    : [...(fingerprint?.energyRises ?? []), ...(fingerprint?.energyDrops ?? [])];
  const inWindow = rawCandidates
    .map(v => Math.round(v))
    .filter(sec => Number.isFinite(sec) && sec >= lo && sec <= hi);

  if (!inWindow.length) {
    return { second: Math.max(startSec + 1, Math.min(endSec - 1, Math.round(mid))), source: 'midpoint' };
  }

  let best = inWindow[0];
  let bestScore = -1;
  const rms = fingerprint?.rmsDb;
  for (const sec of inWindow) {
    const rmsDelta =
      rms && sec > 0 && rms[sec] !== undefined && rms[sec - 1] !== undefined
        ? Math.abs(rms[sec] - rms[sec - 1])
        : 1;
    const centerBonus = Math.max(0, 1 - Math.abs(sec - mid) / Math.max(1, hi - lo)) * 0.25;
    const score = rmsDelta + centerBonus;
    if (score > bestScore) {
      bestScore = score;
      best = sec;
    }
  }
  return { second: Math.max(startSec + 1, Math.min(endSec - 1, best)), source: 'dsp-peak' };
}

export function describeLintFix(
  issue: LintIssue,
  fingerprint?: AcousticFingerprint | null,
): {
  canAutoFix: boolean;
  autoFixLabel?: string;
  canClipRefine: boolean;
  refinePrompt: string;
} {
  const canClipRefine = typeof issue.segmentIndex === 'number';
  const refinePrompt = `Fix ${issue.code.toLowerCase().replace(/_/g, ' ')} in ${issue.field}: ${issue.message}`;

  switch (issue.code) {
    case 'PARENTHESES_USED':
      return { canAutoFix: true, autoFixLabel: 'Strip parentheses', canClipRefine, refinePrompt };
    case 'GENDERED_INSTRUMENT_TAG':
      return { canAutoFix: true, autoFixLabel: 'Convert to role tag', canClipRefine, refinePrompt };
    case 'VOCAL_GENDER_GUESS':
      return { canAutoFix: true, autoFixLabel: 'Neutralize wording', canClipRefine, refinePrompt };
    case 'SEGMENT_OVER_60S':
      return {
        canAutoFix: true,
        autoFixLabel: fingerprint?.noveltyPeaks?.length ? 'Split at DSP peak' : 'Split segment',
        canClipRefine,
        refinePrompt,
      };
    case 'FIRST_NOT_ZERO':
      return { canAutoFix: true, autoFixLabel: 'Reset to 0:00', canClipRefine, refinePrompt };
    case 'FINAL_SECTION_NOT_OUTRO':
      return { canAutoFix: true, autoFixLabel: 'Label Outro', canClipRefine, refinePrompt };
    case 'MISSING_TEMPO_BUCKET':
      if (fingerprint?.estimatedBpm?.bpm != null) {
        return {
          canAutoFix: true,
          autoFixLabel: `Add "${bpmToTempoBucket(fingerprint.estimatedBpm.bpm)}"`,
          canClipRefine,
          refinePrompt,
        };
      }
      return { canAutoFix: false, canClipRefine, refinePrompt };
    default:
      return { canAutoFix: false, canClipRefine, refinePrompt };
  }
}

export function applySingleLintFix(
  source: string,
  issue: LintIssue,
  durationSec: number,
  fingerprint?: AcousticFingerprint | null,
): { text: string; changed: boolean; summary: string } {
  const { research, audioQaIncomplete } = splitResearch(source);
  const parsed = parseAnnotation(source);
  const sections = parsed.sections.map(s => ({ ...s }));
  const globalMetadata: GlobalMetadata = { ...parsed.globalMetadata };
  let changed = false;
  let summary = '';

  if (issue.code === 'PARENTHESES_USED') {
    if (typeof issue.segmentIndex === 'number' && sections[issue.segmentIndex]) {
      const target = sections[issue.segmentIndex];
      const nextDesc = stripParenthesesOutsideLinks(target.description);
      if (nextDesc !== target.description) {
        target.description = nextDesc;
        changed = true;
        summary = `Removed parentheses from Segment ${issue.segmentIndex + 1}`;
      }
    } else {
      const mapping = GLOBAL_LABEL_TO_KEY[issue.field];
      if (mapping) {
        const val = globalMetadata[mapping.proseKey];
        if (typeof val === 'string') {
          const next = stripParenthesesOutsideLinks(val);
          if (next !== val) {
            globalMetadata[mapping.proseKey] = next;
            changed = true;
            summary = `Removed parentheses from ${issue.field}`;
          }
        }
      }
    }
  } else if (issue.code === 'GENDERED_INSTRUMENT_TAG') {
    if (typeof issue.segmentIndex === 'number' && sections[issue.segmentIndex]) {
      const target = sections[issue.segmentIndex];
      const rawTags = target.instruments.split(',').map(s => s.trim()).filter(Boolean);
      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const rawTag of rawTags) {
        const mapped = convertGenderedVocalTag(rawTag);
        if (mapped && !seen.has(mapped.toLowerCase())) {
          seen.add(mapped.toLowerCase());
          deduped.push(mapped);
        }
      }
      const nextInstruments = deduped.join(', ');
      if (nextInstruments !== target.instruments) {
        target.instruments = nextInstruments;
        changed = true;
        summary = `Converted gendered vocal tag(s) in Segment ${issue.segmentIndex + 1}`;
      }
    }
  } else if (issue.code === 'VOCAL_GENDER_GUESS') {
    if (typeof issue.segmentIndex === 'number' && sections[issue.segmentIndex]) {
      const target = sections[issue.segmentIndex];
      const nextDesc = neutralizeGenderedVocalProse(target.description);
      if (nextDesc !== target.description) {
        target.description = nextDesc;
        changed = true;
        summary = `Neutralized vocal phrasing in Segment ${issue.segmentIndex + 1}`;
      }
    } else if (issue.field === 'Vocal Expression') {
      const origProse = globalMetadata.vocal ?? '';
      const origTags = globalMetadata.vocalTags ?? '';
      const nextProse = neutralizeGenderedVocalProse(origProse);
      const nextTagList: string[] = [];
      const seen = new Set<string>();
      for (const t of origTags.split(',').map(s => s.trim()).filter(Boolean)) {
        const mapped = convertGenderedVocalTag(t);
        if (mapped && !seen.has(mapped.toLowerCase())) {
          seen.add(mapped.toLowerCase());
          nextTagList.push(mapped);
        }
      }
      const nextTags = nextTagList.join(', ');
      if (nextProse !== origProse || nextTags !== origTags) {
        globalMetadata.vocal = nextProse;
        globalMetadata.vocalTags = nextTags;
        changed = true;
        summary = 'Neutralized Vocal Expression phrasing';
      }
    }
  } else if (issue.code === 'SEGMENT_OVER_60S') {
    if (typeof issue.segmentIndex === 'number' && sections[issue.segmentIndex]) {
      const idx = issue.segmentIndex;
      const target = sections[idx];
      const startSec = timestampSeconds(target.startTime);
      const nextStartSec = sections[idx + 1]
        ? timestampSeconds(sections[idx + 1].startTime)
        : Math.floor(durationSec > startSec ? durationSec : startSec + 75);
      if (Number.isFinite(startSec) && Number.isFinite(nextStartSec) && nextStartSec - startSec > 60) {
        const split = pickBestSplitSecond(startSec, nextStartSec, fingerprint);
        const splitTimestamp = displayTimestamp(split.second);
        const continuation = {
          ...target,
          startTime: splitTimestamp,
          isUnsure: target.isUnsure,
        };
        sections.splice(idx + 1, 0, continuation);
        changed = true;
        summary =
          split.source === 'dsp-peak'
            ? `Split Segment ${idx + 1} at DSP peak (${splitTimestamp})`
            : `Split Segment ${idx + 1} at ${splitTimestamp}`;
      }
    }
  } else if (issue.code === 'FIRST_NOT_ZERO') {
    if (sections[0] && sections[0].startTime !== '0:00') {
      sections[0].startTime = '0:00';
      changed = true;
      summary = 'Reset Segment 1 start time to 0:00';
    }
  } else if (issue.code === 'FINAL_SECTION_NOT_OUTRO') {
    const ending = sections.at(-1);
    if (ending && ending.type.toLowerCase() !== OUTRO_LABEL) {
      ending.type = OUTRO_LABEL;
      changed = true;
      summary = 'Labeled the final segment Outro';
    }
  } else if (issue.code === 'MISSING_TEMPO_BUCKET') {
    const bpm = fingerprint?.estimatedBpm?.bpm;
    if (bpm != null) {
      const tempo = reconcileGeneratedMatrix({
        tempoRhythmGroove: globalMetadata.tempoRhythmGroove,
        tempoRhythmGrooveTags: globalMetadata.tempoRhythmGrooveTags,
      }, bpm);
      if (tempo.tempoRhythmGroove !== globalMetadata.tempoRhythmGroove) {
        Object.assign(globalMetadata, tempo);
        changed = true;
        summary = `Added tempo to the description using the estimated ${bpm} BPM`;
      }
    }
  }

  if (!changed) {
    return { text: source, changed: false, summary: '' };
  }

  return {
    text: serializeAnnotation(sections, globalMetadata, research, audioQaIncomplete),
    changed: true,
    summary,
  };
}

export function applyAllSafeLintFixes(
  source: string,
  issues: readonly LintIssue[],
  durationSec: number,
  fingerprint?: AcousticFingerprint | null,
): { text: string; fixedCount: number; summaries: string[] } {
  let current = source;
  let fixedCount = 0;
  const summaries: string[] = [];

  const nonSplits = issues.filter(i => i.code !== 'SEGMENT_OVER_60S');
  for (const issue of nonSplits) {
    const res = applySingleLintFix(current, issue, durationSec, fingerprint);
    if (res.changed) {
      current = res.text;
      fixedCount++;
      if (res.summary) summaries.push(res.summary);
    }
  }

  const seenSplitIndices = new Set<number>();
  const splitIssues = issues
    .filter((i): i is LintIssue & { segmentIndex: number } => i.code === 'SEGMENT_OVER_60S' && typeof i.segmentIndex === 'number')
    .filter(i => {
      if (seenSplitIndices.has(i.segmentIndex)) return false;
      seenSplitIndices.add(i.segmentIndex);
      return true;
    })
    .sort((a, b) => b.segmentIndex - a.segmentIndex);

  for (const issue of splitIssues) {
    const res = applySingleLintFix(current, issue, durationSec, fingerprint);
    if (res.changed) {
      current = res.text;
      fixedCount++;
      if (res.summary) summaries.push(res.summary);
    }
  }

  return { text: current, fixedCount, summaries };
}
