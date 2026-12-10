import { parseAnnotation, type GlobalMetadata } from './annotationParser.js';
import { DEFAULT_CLICHE_PATTERNS } from './annotationLint.js';
import { timestampSeconds } from './manualSegments.js';

export interface BoundaryShift {
  index: number;
  initialStartSec: number;
  finalStartSec: number;
  deltaSec: number;
}

export interface SectionRelabel {
  startTime: string;
  beforeType: string;
  afterType: string;
}

export interface ProseChange {
  field: string;
  before: string;
  after: string;
  editRatio: number;
}

export interface AnnotationDiff {
  boundaryShifts: BoundaryShift[];
  boundaryMaeSec: number;
  sectionsAdded: number;
  sectionsRemoved: number;
  sectionRelabels: SectionRelabel[];
  instrumentsAdded: string[];
  instrumentsRemoved: string[];
  proseChanges: ProseChange[];
  clichesRemoved: string[];
  editDistanceRatio: number;
}

function splitItems(value: string): string[] {
  return value
    .split(',')
    .map(s => s.trim())
    .filter(s => s && !/^(?:none|n\/a)$/i.test(s));
}

function tokenJaccardDistance(a: string, b: string): number {
  const ta = a.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const tb = b.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!ta.length && !tb.length) return 0;
  if (!ta.length || !tb.length) return 1;
  const setA = new Set(ta);
  const setB = new Set(tb);
  let shared = 0;
  for (const token of setA) if (setB.has(token)) shared++;
  const union = new Set([...setA, ...setB]).size;
  return Number((1 - shared / union).toFixed(4));
}

export function computeAnnotationDiff(initialText: string, finalText: string): AnnotationDiff {
  const initial = parseAnnotation(initialText);
  const final = parseAnnotation(finalText);

  const initialTimes = initial.sections.map(s => timestampSeconds(s.startTime)).filter(Number.isFinite);
  const finalTimes = final.sections.map(s => timestampSeconds(s.startTime)).filter(Number.isFinite);

  const boundaryShifts: BoundaryShift[] = [];
  const sectionRelabels: SectionRelabel[] = [];
  const matchedFinal = new Set<number>();

  initial.sections.forEach((initSec, idx) => {
    const initSecTime = initialTimes[idx];
    if (!Number.isFinite(initSecTime)) return;
    let bestIdx = -1;
    let bestDist = Infinity;
    final.sections.forEach((finSec, fIdx) => {
      if (matchedFinal.has(fIdx)) return;
      const finTime = timestampSeconds(finSec.startTime);
      if (!Number.isFinite(finTime)) return;
      const dist = Math.abs(finTime - initSecTime);
      if (dist <= 15 && dist < bestDist) {
        bestDist = dist;
        bestIdx = fIdx;
      }
    });
    if (bestIdx >= 0) {
      matchedFinal.add(bestIdx);
      const finSec = final.sections[bestIdx];
      const finTime = timestampSeconds(finSec.startTime);
      if (finTime !== initSecTime) {
        boundaryShifts.push({
          index: idx,
          initialStartSec: initSecTime,
          finalStartSec: finTime,
          deltaSec: finTime - initSecTime,
        });
      }
      if (initSec.type.trim().toLowerCase() !== finSec.type.trim().toLowerCase()) {
        sectionRelabels.push({
          startTime: finSec.startTime,
          beforeType: initSec.type,
          afterType: finSec.type,
        });
      }
    }
  });

  const boundaryMaeSec = boundaryShifts.length
    ? Number((boundaryShifts.reduce((acc, s) => acc + Math.abs(s.deltaSec), 0) / Math.max(1, initialTimes.length)).toFixed(2))
    : 0;

  const sectionsAdded = Math.max(0, final.sections.length - matchedFinal.size);
  const sectionsRemoved = Math.max(0, initial.sections.length - matchedFinal.size);

  const initInstSet = new Set(initial.sections.flatMap(s => splitItems(s.instruments).map(i => i.toLowerCase())));
  const finalInstSet = new Set(final.sections.flatMap(s => splitItems(s.instruments).map(i => i.toLowerCase())));
  const instrumentsAdded = [...finalInstSet].filter(i => !initInstSet.has(i));
  const instrumentsRemoved = [...initInstSet].filter(i => !finalInstSet.has(i));

  const proseChanges: ProseChange[] = [];
  const totalComparedFields: number[] = [];

  const maxSec = Math.max(initial.sections.length, final.sections.length);
  for (let i = 0; i < maxSec; i++) {
    const before = initial.sections[i]?.description ?? '';
    const after = final.sections[i]?.description ?? '';
    const dist = tokenJaccardDistance(before, after);
    totalComparedFields.push(dist);
    if (before.trim() !== after.trim()) {
      proseChanges.push({ field: `Section ${i + 1}`, before, after, editRatio: dist });
    }
  }

  const globalProseKeys: (keyof GlobalMetadata)[] = [
    'genreEraScene',
    'tempoRhythmGroove',
    'harmonyChordsKey',
    'instrumentation',
    'playingStyle',
    'wowFactor',
    'emotionVibeSetting',
    'mix',
    'fidelity',
    'vocal',
    'lyrics',
  ];
  for (const key of globalProseKeys) {
    const before = initial.globalMetadata[key] ?? '';
    const after = final.globalMetadata[key] ?? '';
    const dist = tokenJaccardDistance(before, after);
    totalComparedFields.push(dist);
    if (before.trim() !== after.trim()) {
      proseChanges.push({ field: String(key), before, after, editRatio: dist });
    }
  }

  const initLower = initialText.toLowerCase();
  const finalLower = finalText.toLowerCase();
  const clichesRemoved = DEFAULT_CLICHE_PATTERNS.filter(phrase => initLower.includes(phrase) && !finalLower.includes(phrase));

  const editDistanceRatio = totalComparedFields.length
    ? Number((totalComparedFields.reduce((a, b) => a + b, 0) / totalComparedFields.length).toFixed(4))
    : 0;

  return {
    boundaryShifts,
    boundaryMaeSec,
    sectionsAdded,
    sectionsRemoved,
    sectionRelabels,
    instrumentsAdded,
    instrumentsRemoved,
    proseChanges,
    clichesRemoved,
    editDistanceRatio,
  };
}
