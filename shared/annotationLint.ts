import { OUTRO_LABEL, SECTION_TYPES } from './annotationSections.js';
import { isLyricsUnavailable, TEMPO_BUCKETS } from './goldenAnnotation.js';
import { GLOBAL_BOUNDARY, GLOBAL_FIELDS, matchFieldHeader, parseAnnotation } from './annotationParser.js';
import { globalTags, GLOBAL_MATRIX_FIELDS, mentionsGlobalTag, unavailableFieldTags, tempoBucketInDescription } from './globalMatrix.js';
import { timestampSeconds } from './manualSegments.js';
import { splitResearch } from './research.js';

export type LintSeverity = 'error' | 'warning';

export interface LintIssue {
  severity: LintSeverity;
  code: string;
  field: string;
  segmentIndex?: number;
  message: string;
}

export interface AnnotationLintReport {
  score: number;
  passed: boolean;
  issues: LintIssue[];
  stats: {
    sectionCount: number;
    errorCount: number;
    warningCount: number;
    clicheCount: number;
    repeatedOpenings: number;
    sentenceLengthStdDev: number;
  };
}

export const DEFAULT_CLICHE_PATTERNS = [
  'sonic landscape',
  'rich tapestry',
  'sonic tapestry',
  'takes center stage',
  'adds depth and dimension',
  'creates an immersive experience',
  'seamlessly transitions',
  'elevates the track',
  'dynamic interplay',
  'captivating atmosphere',
  'serves as a bridge',
  'beautifully intertwines',
  'takes the listener on a journey',
  'a testament to',
  'weaves together',
  'auditory experience',
] as const;

const CROSS_ROW_PATTERN = /\b(?:same as (?:before|earlier|above|the previous)|similar to the (?:previous|earlier|first)|as in the (?:previous|earlier)|repeats the (?:first |earlier )?(?:verse|chorus|bridge|intro)|returns to the (?:earlier|previous)|earlier in the (?:track|song)|previous (?:section|row|segment))\b/i;
const ENDING_CUE_PATTERN = /\b(?:fade|fades|fading|cut|cuts|cutting|stop|stops|stopping|end|ends|ending|resolve|resolves|resolving|held|hold|holds|sustain|sustains|sustained|decay|decays|ring|rings|ringing|trail|trails|trailing|silence|abrupt|abruptly|conclude|concludes|close|closes|final note|final chord)\b/i;
const SECTION_SET = new Set(SECTION_TYPES.map(s => s.toLowerCase()));

const DRUM_ALIASES = ['drum', 'drums', 'kick', 'snare', 'hi-hat', 'hi-hats', 'hat', 'hats', 'cymbal', 'cymbals', 'tom', 'toms', 'kit', 'percussion', 'rimshot', 'clap', 'claps'];
const VOCAL_ALIASES = ['vocal', 'vocals', 'voice', 'voices', 'singer', 'singing', 'rap', 'rapping', 'harmony', 'harmonies', 'chorus', 'choir', 'falsetto', 'ad lib', 'ad-lib', 'ad libs', 'spoken', 'hum', 'humming'];

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function splitTags(value: string): string[] {
  return value
    .split(',')
    .map(item => item.trim())
    .filter(item => item && !/^(?:none|n\/a)$/i.test(item));
}

function normalizeTag(tag: string): string {
  return tag.toLowerCase().replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function descriptionMentionsTag(descriptionLower: string, rawTag: string): boolean {
  const norm = normalizeTag(rawTag);
  if (!norm) return true;
  if (descriptionLower.includes(norm)) return true;
  const words = norm.split(' ').filter(w => w.length > 2);
  if (words.some(w => new RegExp(`\\b${escapeRegex(w)}s?\\b`, 'i').test(descriptionLower))) return true;
  if (/\b(?:drum|kit|808)\b/.test(norm)) {
    return DRUM_ALIASES.some(alias => new RegExp(`\\b${escapeRegex(alias)}\\b`, 'i').test(descriptionLower));
  }
  if (/\b(?:vocal|voice|choir|rap|falsetto|acapella|spoken|ad lib)\b/.test(norm)) {
    return VOCAL_ALIASES.some(alias => new RegExp(`\\b${escapeRegex(alias)}\\b`, 'i').test(descriptionLower));
  }
  if (norm.includes('synth') || norm === 'pad' || norm === 'arp') {
    return /\bsynth(?:esizer|s)?\b|\bpad\b|\barp(?:eggio)?\b|\bkeys\b|\bkeyboard\b/i.test(descriptionLower);
  }
  if (norm.includes('guitar')) return /\bguitar\b/i.test(descriptionLower);
  if (norm.includes('bass')) return /\bbass\b/i.test(descriptionLower);
  if (norm.includes('piano') || norm === 'rhodes') return /\bpiano\b|\brhodes\b|\bkeys\b/i.test(descriptionLower);
  if (norm.includes('string')) return /\bstring(?:s)?\b|\bviolin\b|\bcello\b|\bviola\b/i.test(descriptionLower);
  if (norm.includes('brass') || norm.includes('horn')) return /\bbrass\b|\bhorn(?:s)?\b|\btrumpet\b|\btrombone\b|\bsax/i.test(descriptionLower);
  return false;
}

function hasParenthesesOutsideLinks(text: string): boolean {
  const withoutLinks = text.replace(/\[[^\]]*\]\([^)]*\)/g, '');
  return /[()]/.test(withoutLinks);
}

function openingTwoGram(sentence: string): string {
  return sentence
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .join(' ');
}

function sentenceLengths(text: string): number[] {
  return text
    .split(/[.!?]+(?:\s+|$)/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.split(/\s+/).filter(Boolean).length);
}

function stdDev(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance);
}

export function lintAnnotation(
  source: string,
  durationSec = 0,
  extraCliches: readonly string[] = [],
): AnnotationLintReport {
  const parsed = parseAnnotation(source);
  const issues: LintIssue[] = [];
  const cliches = [...new Set([...DEFAULT_CLICHE_PATTERNS, ...extraCliches.map(s => s.trim().toLowerCase()).filter(Boolean)])];
  let clicheCount = 0;
  let repeatedOpenings = 0;
  const allSentenceLengths: number[] = [];

  if (!parsed.sections.length) {
    issues.push({ severity: 'error', code: 'NO_SECTIONS', field: 'timeline', message: 'No timeline sections found.' });
  }

  let prevStart = -1;
  parsed.sections.forEach((sec, idx) => {
    const startSec = timestampSeconds(sec.startTime);
    const labelLower = sec.type.trim().toLowerCase();
    const fieldName = `Segment ${idx + 1} (${sec.startTime})`;

    if (!Number.isFinite(startSec) || startSec < 0) {
      issues.push({ severity: 'error', code: 'BAD_TIMESTAMP', field: fieldName, segmentIndex: idx, message: `Invalid timestamp "${sec.startTime}".` });
    } else {
      if (idx === 0 && startSec !== 0) {
        issues.push({ severity: 'error', code: 'FIRST_NOT_ZERO', field: fieldName, segmentIndex: idx, message: 'First segment must start at 0:00.' });
      }
      if (prevStart >= 0 && startSec <= prevStart) {
        issues.push({ severity: 'error', code: 'NON_CHRONOLOGICAL', field: fieldName, segmentIndex: idx, message: 'Start time must be strictly after previous segment.' });
      }
      if (durationSec > 0 && idx > 0 && Number.isFinite(prevStart) && startSec - prevStart > 60) {
        issues.push({ severity: 'error', code: 'SEGMENT_OVER_60S', field: `Segment ${idx}`, segmentIndex: idx - 1, message: `Segment exceeds 60 seconds (${startSec - prevStart}s).` });
      }
      prevStart = startSec;
    }

    if (durationSec > 0 && idx === parsed.sections.length - 1 && Number.isFinite(startSec)) {
      const len = Math.floor(durationSec) - startSec;
      if (len > 60) {
        issues.push({ severity: 'error', code: 'SEGMENT_OVER_60S', field: fieldName, segmentIndex: idx, message: `Final segment exceeds 60 seconds (${len}s).` });
      }
    }

    if (!SECTION_SET.has(labelLower)) {
      issues.push({ severity: 'error', code: 'UNAPPROVED_SECTION_LABEL', field: fieldName, segmentIndex: idx, message: `Section type "${sec.type}" is outside the 47 approved labels.` });
    }
    if (idx === parsed.sections.length - 1 && labelLower !== OUTRO_LABEL) {
      issues.push({ severity: 'warning', code: 'FINAL_SECTION_NOT_OUTRO', field: fieldName, segmentIndex: idx, message: 'Label the final segment Outro and preserve its timestamp.' });
    }

    if (!sec.description.trim()) {
      issues.push({ severity: 'error', code: 'EMPTY_NARRATIVE', field: fieldName, segmentIndex: idx, message: 'Narrative Description is empty.' });
    } else {
      const descLower = sec.description.toLowerCase();
      allSentenceLengths.push(...sentenceLengths(sec.description));

      if (CROSS_ROW_PATTERN.test(sec.description)) {
        issues.push({ severity: 'warning', code: 'CROSS_ROW_REFERENCE', field: fieldName, segmentIndex: idx, message: 'Narrative refers to another section; descriptions must stand alone.' });
      }
      if (hasParenthesesOutsideLinks(sec.description)) {
        issues.push({ severity: 'warning', code: 'PARENTHESES_USED', field: fieldName, segmentIndex: idx, message: 'Avoid parentheses in narrative descriptions.' });
      }

      for (const phrase of cliches) {
        if (new RegExp(`\\b${escapeRegex(phrase)}\\b`, 'i').test(descLower)) {
          clicheCount++;
          issues.push({ severity: 'warning', code: 'AI_CLICHE', field: fieldName, segmentIndex: idx, message: `Contains stock AI phrase "${phrase}".` });
        }
      }

      const tags = splitTags(sec.instruments);
      for (const tag of tags) {
        if (!descriptionMentionsTag(descLower, tag)) {
          issues.push({ severity: 'warning', code: 'TAG_NOT_DESCRIBED', field: fieldName, segmentIndex: idx, message: `Tagged instrument "${tag}" is not explained in Narrative Description.` });
        }
      }

      if (idx > 0) {
        const prevOpen = openingTwoGram(parsed.sections[idx - 1].description);
        const curOpen = openingTwoGram(sec.description);
        if (prevOpen && curOpen && prevOpen === curOpen && prevOpen !== 'the') {
          repeatedOpenings++;
          issues.push({ severity: 'warning', code: 'REPEATED_OPENING', field: fieldName, segmentIndex: idx, message: `Repeats opening phrase "${curOpen}" from the previous segment.` });
        }
      }

      if (idx === parsed.sections.length - 1 && !ENDING_CUE_PATTERN.test(descLower)) {
        issues.push({ severity: 'warning', code: 'MISSING_ENDING_CUE', field: fieldName, segmentIndex: idx, message: 'Final segment should describe how the recording actually ends (fade, cutoff, or held resolution).' });
      }
    }
  });

  // Check Global Musical Matrix rules
  const gm = parsed.globalMetadata;
  const { annotation } = splitResearch(source);
  const globalStart = annotation.search(GLOBAL_BOUNDARY);
  const globalLabels = GLOBAL_FIELDS.map(([, label]) => label);
  const presentGlobalLabels = new Set(
    (globalStart < 0 ? annotation : annotation.slice(globalStart))
      .split(/\r?\n/)
      .map(line => matchFieldHeader(line, globalLabels, globalLabels)?.label)
      .filter((label): label is string => Boolean(label)),
  );
  const tempo = gm.tempoRhythmGroove ?? '';
  if ((gm.tempoRhythmGrooveTags || tempo) && !tempoBucketInDescription(tempo) && !/\btempo could not be established\b/i.test(tempo)) {
    issues.push({ severity: 'warning', code: 'MISSING_TEMPO_BUCKET', field: 'Tempo, Rhythm & Groove', message: `State the supported tempo in the description (${TEMPO_BUCKETS.join(', ')}) and describe how the rhythm creates the groove.` });
  }

  for (const { tagKey, descriptionKey, label } of GLOBAL_MATRIX_FIELDS) {
    const val = (gm[descriptionKey] || '').trim();
    const tags = globalTags(gm[tagKey]);
    const statusTags = unavailableFieldTags(descriptionKey, val);
    const missing = tags.filter(tag => !mentionsGlobalTag(val, tag) && !statusTags?.includes(tag));
    if (!val && (tags.length > 0 || presentGlobalLabels.has(label))) {
      issues.push({ severity: 'warning', code: 'MISSING_GLOBAL_DESCRIPTION', field: label, message: `Add a concise description for ${label}.` });
    }
    if (val && !/^(?:N\/A\.?$|None\.?$|\[NEEDS INPUT:)/i.test(val) && !isLyricsUnavailable(val) && tags.length - missing.length < 2) {
      issues.push({ severity: 'warning', code: 'FEW_GLOBAL_TAGS', field: label, message: 'Check the recording for at least two distinct tags and describe each supported detail.' });
    }
    if (missing.length) {
      issues.push({ severity: 'warning', code: 'GLOBAL_TAG_NOT_EXPLAINED', field: label, message: `Explain these tags in the matching description: ${missing.join(', ')}.` });
    }
    if (!val) continue;
    const valLower = val.toLowerCase();
    for (const phrase of cliches) {
      if (new RegExp(`\\b${escapeRegex(phrase)}\\b`, 'i').test(valLower)) {
        clicheCount++;
        issues.push({ severity: 'warning', code: 'AI_CLICHE', field: label, message: `Contains stock AI phrase "${phrase}".` });
      }
    }
    if (hasParenthesesOutsideLinks(val)) {
      issues.push({ severity: 'warning', code: 'PARENTHESES_USED', field: label, message: `Avoid parentheses in ${label}.` });
    }
  }

  const sd = stdDev(allSentenceLengths);
  if (parsed.sections.length >= 4 && allSentenceLengths.length >= 6 && sd < 2.0) {
    issues.push({ severity: 'warning', code: 'LOW_BURSTINESS', field: 'Timeline style', message: 'Sentence lengths are overly uniform across segments; vary short and detailed sentences.' });
  }

  const errorCount = issues.filter(i => i.severity === 'error').length;
  const warningCount = issues.filter(i => i.severity === 'warning').length;
  const score = Math.max(0, Math.min(100, 100 - errorCount * 18 - warningCount * 4));
  return {
    score,
    passed: errorCount === 0 && score >= 75,
    issues,
    stats: {
      sectionCount: parsed.sections.length,
      errorCount,
      warningCount,
      clicheCount,
      repeatedOpenings,
      sentenceLengthStdDev: Number(sd.toFixed(2)),
    },
  };
}
