import {
  GLOBAL_FIELDS,
  parseAnnotation,
  serializeAnnotation,
  type AnnotationSection,
  type GlobalMetadata,
} from '../../shared/annotationParser';
import { timestampSeconds } from '../../shared/manualSegments';
import { splitResearch } from '../../shared/research';

export interface WordDiffToken {
  type: 'equal' | 'removed' | 'added';
  text: string;
}

export interface SegmentDiffEntry {
  index: number;
  baselineSection: AnnotationSection | null;
  currentSection: AnnotationSection | null;
  changed: boolean;
  startTimeChanged: boolean;
  startTimeDeltaSec: number | null;
  typeChanged: boolean;
  instrumentsAdded: string[];
  instrumentsRemoved: string[];
  instrumentsUnchanged: string[];
  vibeChanged: boolean;
  descriptionTokens: WordDiffToken[];
  melodyTokens: WordDiffToken[];
}

export interface GlobalFieldDiffEntry {
  key: keyof GlobalMetadata;
  label: string;
  before: string;
  after: string;
  changed: boolean;
  tokens: WordDiffToken[];
}

export interface AnnotationComparison {
  segments: SegmentDiffEntry[];
  globalFields: GlobalFieldDiffEntry[];
  changedSegmentCount: number;
  changedGlobalCount: number;
  totalChanges: number;
}

function coalesceTokens(tokens: WordDiffToken[]): WordDiffToken[] {
  const merged: WordDiffToken[] = [];
  for (const token of tokens) {
    if (!token.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.type === token.type) {
      prev.text += token.text;
    } else {
      merged.push({ ...token });
    }
  }
  return merged;
}

export function computeWordDiff(before: string, after: string): WordDiffToken[] {
  if (before === after) return before ? [{ type: 'equal', text: before }] : [];
  if (!before) return [{ type: 'added', text: after }];
  if (!after) return [{ type: 'removed', text: before }];

  const a = before.match(/\S+|\s+/g) ?? [before];
  const b = after.match(/\S+|\s+/g) ?? [after];
  const n = a.length;
  const m = b.length;

  if (n * m <= 90_000) {
    const cols = m + 1;
    const dp = new Int32Array((n + 1) * cols);
    for (let i = n - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[rowOffset + j] = 1 + dp[nextRowOffset + j + 1];
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    const raw: WordDiffToken[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        raw.push({ type: 'equal', text: a[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        raw.push({ type: 'removed', text: a[i] });
        i++;
      } else {
        raw.push({ type: 'added', text: b[j] });
        j++;
      }
    }
    while (i < n) raw.push({ type: 'removed', text: a[i++] });
    while (j < m) raw.push({ type: 'added', text: b[j++] });
    return coalesceTokens(raw);
  }

  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < n - prefix &&
    suffix < m - prefix &&
    a[n - 1 - suffix] === b[m - 1 - suffix]
  ) {
    suffix++;
  }
  const raw: WordDiffToken[] = [];
  if (prefix > 0) raw.push({ type: 'equal', text: a.slice(0, prefix).join('') });
  const removedMid = a.slice(prefix, n - suffix).join('');
  const addedMid = b.slice(prefix, m - suffix).join('');
  if (removedMid) raw.push({ type: 'removed', text: removedMid });
  if (addedMid) raw.push({ type: 'added', text: addedMid });
  if (suffix > 0) raw.push({ type: 'equal', text: a.slice(n - suffix).join('') });
  return coalesceTokens(raw);
}

function splitInstruments(raw: string): string[] {
  return raw
    .split(',')
    .map(s => s.trim())
    .filter(s => s && !/^(?:none|n\/a)$/i.test(s));
}

export function buildAnnotationComparison(
  baselineText: string,
  currentText: string,
): AnnotationComparison {
  const baseline = parseAnnotation(baselineText);
  const current = parseAnnotation(currentText);
  const segmentCount = Math.max(baseline.sections.length, current.sections.length);
  const segments: SegmentDiffEntry[] = [];

  for (let i = 0; i < segmentCount; i++) {
    const baseSec = baseline.sections[i] ?? null;
    const curSec = current.sections[i] ?? null;

    const baseStartSec = baseSec ? timestampSeconds(baseSec.startTime) : NaN;
    const curStartSec = curSec ? timestampSeconds(curSec.startTime) : NaN;
    const startTimeDeltaSec =
      Number.isFinite(baseStartSec) && Number.isFinite(curStartSec)
        ? curStartSec - baseStartSec
        : null;
    const startTimeChanged =
      Boolean(baseSec && curSec && baseSec.startTime.trim() !== curSec.startTime.trim());
    const typeChanged =
      Boolean(baseSec && curSec && baseSec.type.trim().toLowerCase() !== curSec.type.trim().toLowerCase());

    const baseInst = splitInstruments(baseSec?.instruments ?? '');
    const curInst = splitInstruments(curSec?.instruments ?? '');
    const baseLower = new Set(baseInst.map(item => item.toLowerCase()));
    const curLower = new Set(curInst.map(item => item.toLowerCase()));

    const instrumentsUnchanged = curInst.filter(item => baseLower.has(item.toLowerCase()));
    const instrumentsAdded = curInst.filter(item => !baseLower.has(item.toLowerCase()));
    const instrumentsRemoved = baseInst.filter(item => !curLower.has(item.toLowerCase()));

    const baseDesc = baseSec?.description ?? '';
    const curDesc = curSec?.description ?? '';
    const baseMelody = baseSec?.melody ?? '';
    const curMelody = curSec?.melody ?? '';
    const vibeChanged = (baseSec?.vibe ?? '').trim() !== (curSec?.vibe ?? '').trim();

    const changed =
      !baseSec ||
      !curSec ||
      startTimeChanged ||
      typeChanged ||
      instrumentsAdded.length > 0 ||
      instrumentsRemoved.length > 0 ||
      baseDesc.trim() !== curDesc.trim() ||
      baseMelody.trim() !== curMelody.trim() ||
      vibeChanged;

    segments.push({
      index: i,
      baselineSection: baseSec,
      currentSection: curSec,
      changed,
      startTimeChanged,
      startTimeDeltaSec,
      typeChanged,
      instrumentsAdded,
      instrumentsRemoved,
      instrumentsUnchanged,
      vibeChanged,
      descriptionTokens: computeWordDiff(baseDesc, curDesc),
      melodyTokens: computeWordDiff(baseMelody, curMelody),
    });
  }

  const globalFields: GlobalFieldDiffEntry[] = GLOBAL_FIELDS.map(([key, label]) => {
    const before = (baseline.globalMetadata[key] ?? '').trim();
    const after = (current.globalMetadata[key] ?? '').trim();
    const changed = before !== after;
    return {
      key,
      label,
      before,
      after,
      changed,
      tokens: changed ? computeWordDiff(before, after) : [],
    };
  });

  const changedSegmentCount = segments.filter(s => s.changed).length;
  const changedGlobalCount = globalFields.filter(g => g.changed).length;

  return {
    segments,
    globalFields,
    changedSegmentCount,
    changedGlobalCount,
    totalChanges: changedSegmentCount + changedGlobalCount,
  };
}

export function rollbackSegmentFromBaseline(
  baselineText: string,
  currentText: string,
  segmentIndex: number,
): string {
  const { research, audioQaIncomplete } = splitResearch(currentText);
  const baseline = parseAnnotation(baselineText);
  const current = parseAnnotation(currentText);
  const nextSections = current.sections.map(s => ({ ...s }));
  const baseSec = baseline.sections[segmentIndex];

  if (baseSec) {
    if (segmentIndex < nextSections.length) {
      nextSections[segmentIndex] = { ...baseSec };
    } else {
      nextSections.push({ ...baseSec });
    }
  } else if (segmentIndex < nextSections.length && nextSections.length > 1) {
    nextSections.splice(segmentIndex, 1);
  }

  return serializeAnnotation(nextSections, current.globalMetadata, research, audioQaIncomplete);
}

export function rollbackGlobalFieldFromBaseline(
  baselineText: string,
  currentText: string,
  key: keyof GlobalMetadata,
): string {
  const { research, audioQaIncomplete } = splitResearch(currentText);
  const baseline = parseAnnotation(baselineText);
  const current = parseAnnotation(currentText);
  const nextGlobal: GlobalMetadata = {
    ...current.globalMetadata,
    [key]: baseline.globalMetadata[key] ?? '',
  };
  return serializeAnnotation(current.sections, nextGlobal, research, audioQaIncomplete);
}
