import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { lintAnnotation } from '../shared/annotationLint.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
import { splitResearch } from '../shared/research.ts';
import type { AcousticFingerprint } from '../shared/swarmTypes.ts';
import {
  applyAllSafeLintFixes,
  applySingleLintFix,
  bpmToTempoBucket,
  describeLintFix,
  pickBestSplitSecond,
  stripParenthesesOutsideLinks,
} from '../src/utils/lintAutoFix.ts';
import {
  buildAnnotationComparison,
  computeWordDiff,
  rollbackGlobalFieldFromBaseline,
  rollbackSegmentFromBaseline,
} from '../src/utils/wordDiff.ts';
import {
  appendTechniqueToDescription,
  getRecommendedTechniques,
  searchCatalog,
} from '../src/utils/instrumentSearch.ts';
import { DiffRevisionViewer } from '../src/components/DiffRevisionViewer.tsx';
import { SegmentInstrumentPicker } from '../src/components/SegmentInstrumentPicker.tsx';
import { CommandPalette } from '../src/components/CommandPalette.tsx';

const SAMPLE_FINGERPRINT: AcousticFingerprint = {
  durationSec: 120,
  rmsDb: Array.from({ length: 120 }, (_, i) => (i === 42 ? -8 : i === 41 ? -22 : -15)),
  energyDrops: [80],
  energyRises: [42, 70],
  noveltyPeaks: [18, 42, 75],
  stereo: {
    channels: 2,
    correlation: 0.65,
    midSideRatio: 0.45,
    balanceDb: 0,
    widthLabel: 'balanced',
  },
  spectrum: {
    sub: 0.15,
    bass: 0.25,
    mid: 0.42,
    high: 0.18,
    brightnessLabel: 'balanced',
  },
  fidelity: {
    clippingRatio: 0,
    noiseFloorDb: -58,
    dynamicRangeDb: 12.5,
  },
  ending: {
    type: 'fade-out',
    fadeStartSec: 112,
  },
  estimatedBpm: {
    bpm: 122,
    confidence: 'high',
  },
};

const RESEARCH_FOOTER =
  '\n\n<!-- ACES_RESEARCH_V1 {"status":"grounded","message":"Matched","summary":"Test Artist","sources":[{"id":1,"title":"Ref","url":"https://example.test/ref"}],"queries":["test"]} -->';

// 1. Lint auto-fixes: parentheses stripping, gendered vocal conversion, DSP split, FIRST_NOT_ZERO, BPM bucket
assert.equal(
  stripParenthesesOutsideLinks('Warm synthesizer (softly) opens [Ref](https://example.test/ref).'),
  'Warm synthesizer softly opens [Ref](https://example.test/ref).',
);
assert.equal(bpmToTempoBucket(122), 'Upbeat');

const splitWithPeak = pickBestSplitSecond(0, 78, SAMPLE_FINGERPRINT);
assert.equal(splitWithPeak.second, 42);
assert.equal(splitWithPeak.source, 'dsp-peak');

const splitMidpoint = pickBestSplitSecond(0, 80, null);
assert.equal(splitMidpoint.second, 40);
assert.equal(splitMidpoint.source, 'midpoint');

const brokenDraft =
  `Timeline Sections

- **Start Time:** 0:04
- **Section Type:** verse
- **Narrative Description:** Female lead singer delivers warm phrasing (with gentle vibrato) over acoustic guitar.
- **Instruments:** Female lead vocals, Lead vocals, Acoustic guitar
- **Vibe Tags:** Intimate

- **Start Time:** 1:18
- **Section Type:** outro
- **Narrative Description:** Acoustic guitar gently fades out cleanly.
- **Instruments:** Acoustic guitar
- **Vibe Tags:** Calm

Global Musical Matrix
- **Genre, Era & Scene:** Acoustic folk [1](https://example.test/ref) (modern intimate recording).
- **Tempo, Rhythm & Groove Tags:** Steady
- **Tempo, Rhythm & Groove:** Acoustic guitar keeps a steady pulse.` + RESEARCH_FOOTER;

const initialReport = lintAnnotation(brokenDraft, 100);
assert.ok(initialReport.issues.some(i => i.code === 'FIRST_NOT_ZERO'));
assert.ok(initialReport.issues.some(i => i.code === 'SEGMENT_OVER_60S'));
assert.ok(!initialReport.issues.some(i => i.code === 'GENDERED_INSTRUMENT_TAG'));
assert.ok(initialReport.issues.some(i => i.code === 'PARENTHESES_USED'));
assert.ok(!initialReport.issues.some(i => i.code === 'VOCAL_GENDER_GUESS'));
assert.ok(initialReport.issues.some(i => i.code === 'MISSING_TEMPO_BUCKET'));

const parensIssue = initialReport.issues.find(i => i.code === 'PARENTHESES_USED' && i.segmentIndex === undefined)!;
const singleFix = applySingleLintFix(brokenDraft, parensIssue, 100, SAMPLE_FINGERPRINT);
assert.equal(singleFix.changed, true);
assert.ok(singleFix.text.includes('[1](https://example.test/ref)'));
assert.ok(!singleFix.text.includes('(modern intimate recording)'));

const fixAll = applyAllSafeLintFixes(brokenDraft, initialReport.issues, 100, SAMPLE_FINGERPRINT);
assert.ok(fixAll.fixedCount >= 4);
const fixedReport = lintAnnotation(fixAll.text, 100);
assert.ok(fixedReport.score > initialReport.score, `Expected score improvement (${initialReport.score} -> ${fixedReport.score})`);
assert.ok(!fixedReport.issues.some(i => i.code === 'FIRST_NOT_ZERO'));
assert.ok(!fixedReport.issues.some(i => i.code === 'SEGMENT_OVER_60S'));
assert.ok(!fixedReport.issues.some(i => i.code === 'GENDERED_INSTRUMENT_TAG'));
assert.ok(!fixedReport.issues.some(i => i.code === 'PARENTHESES_USED'));
assert.ok(!fixedReport.issues.some(i => i.code === 'MISSING_TEMPO_BUCKET'));
const parsedFixed = parseAnnotation(fixAll.text);
assert.equal(parsedFixed.sections[0].startTime, '0:00');
assert.equal(parsedFixed.sections[0].instruments, 'Acoustic guitar, Female lead vocals');
assert.equal(parsedFixed.sections[1].startTime, '0:42', 'Split should snap to novelty peak inside window');
assert.ok((parsedFixed.globalMetadata.tempoRhythmGrooveTags ?? '').includes('Upbeat'));
assert.equal(splitResearch(fixAll.text).research?.status, 'grounded');

const clipIssueMeta = describeLintFix(
  { severity: 'warning', code: 'TAG_NOT_DESCRIBED', field: 'Segment 1', segmentIndex: 0, message: 'Explain Acoustic guitar.' },
  SAMPLE_FINGERPRINT,
);
assert.equal(clipIssueMeta.canAutoFix, false);
assert.equal(clipIssueMeta.canClipRefine, true);

// 2. Word-level diff & per-segment / global rollback
const tokens = computeWordDiff('Warm synth pads pulse softly.', 'Crisp synth plucks pulse brightly.');
assert.ok(tokens.some(t => t.type === 'removed' && t.text.includes('Warm')));
assert.ok(tokens.some(t => t.type === 'added' && t.text.includes('Crisp')));

const baselineDoc =
  `Timeline Sections

- **Start Time:** 0:00
- **Section Type:** intro
- **Narrative Description:** Warm piano chords open gently over clean room air.
- **Instruments:** Piano
- **Vibe Tags:** Calm

- **Start Time:** 0:25
- **Section Type:** verse
- **Narrative Description:** Brushed drums support delicate vocals and bass.
- **Instruments:** Drum kit, Lead vocals, Bass
- **Vibe Tags:** Intimate

Global Musical Matrix
- **Genre, Era & Scene:** Indie ballad with minimalist production.` + RESEARCH_FOOTER;

const editedDoc =
  `Timeline Sections

- **Start Time:** 0:00
- **Section Type:** intro
- **Narrative Description:** Bright electric piano chords open cleanly over tight stereo room air.
- **Instruments:** Piano, Electric piano
- **Vibe Tags:** Calm

- **Start Time:** 0:28
- **Section Type:** chorus
- **Narrative Description:** Brushed drums support layered vocals and bass as strings enter.
- **Instruments:** Drum kit, Lead vocals, Strings
- **Vibe Tags:** Intimate

Global Musical Matrix
- **Genre, Era & Scene:** Chamber pop ballad with minimalist production.` + RESEARCH_FOOTER;

const comparison = buildAnnotationComparison(baselineDoc, editedDoc);
assert.equal(comparison.changedSegmentCount, 2);
assert.equal(comparison.segments[1].startTimeDeltaSec, 3);
assert.equal(comparison.segments[1].typeChanged, true);
assert.deepEqual(comparison.segments[1].instrumentsAdded, ['Strings']);
assert.deepEqual(comparison.segments[1].instrumentsRemoved, ['Bass']);
assert.equal(comparison.changedGlobalCount, 1);

const rolledBackSeg1 = rollbackSegmentFromBaseline(baselineDoc, editedDoc, 1);
const parsedAfterSegRollback = parseAnnotation(rolledBackSeg1);
assert.equal(parsedAfterSegRollback.sections[1].startTime, '0:25');
assert.equal(parsedAfterSegRollback.sections[1].instruments, 'Drum kit, Lead vocals, Bass');
assert.ok(
  parsedAfterSegRollback.sections[0].description.includes('Bright electric piano'),
  'Rolling back Segment 2 must preserve edits in Segment 1',
);
assert.equal(splitResearch(rolledBackSeg1).research?.status, 'grounded');

const rolledBackGlobal = rollbackGlobalFieldFromBaseline(baselineDoc, editedDoc, 'genreEraScene');
assert.equal(
  parseAnnotation(rolledBackGlobal).globalMetadata.genreEraScene,
  'Indie ballad with minimalist production.',
);

// 3. Searchable instrument & playing technique catalog
const rhodesMatches = searchCatalog('rhodes', ['Piano'], 'instruments');
assert.ok(rhodesMatches.some(r => r.kind === 'instrument' && r.name === 'Electric piano'));

const drumMachineMatches = searchCatalog('808', [], 'instruments');
assert.ok(drumMachineMatches.some(r => r.kind === 'instrument' && r.name === 'Drum machine'));

const pizzMatches = searchCatalog('pizz', ['Violin'], 'techniques');
assert.ok(pizzMatches.some(r => r.kind === 'technique' && r.label === 'Pizzicato'));

const drumRecommended = getRecommendedTechniques(['Drum kit']);
assert.ok(drumRecommended.length >= 5);
assert.ok(drumRecommended.every(t => t.matchedInstrument === 'Drum kit'));

const appended = appendTechniqueToDescription('Crisp drum pattern drives the groove', 'Rimshot', 'Drum kit');
assert.equal(appended, 'Crisp drum pattern drives the groove. The drum kit uses rimshot articulation.');
assert.ok(!/[()]/.test(appended));

// 4. SSR smoke checks for new React UI components
const diffHtml = renderToStaticMarkup(
  createElement(DiffRevisionViewer, {
    initialAiDraft: baselineDoc,
    currentText: editedDoc,
    revisionHistory: [{ id: 'r1', label: 'Initial AI Draft', timestamp: 1700000000000, text: baselineDoc }],
    onRollbackSegment: () => {},
    onRollbackGlobalField: () => {},
    onRestoreSnapshot: () => {},
  }),
);
assert.match(diffHtml, /Rollback segment/);
assert.match(diffHtml, /Revision History/);

const pickerHtml = renderToStaticMarkup(
  createElement(SegmentInstrumentPicker, {
    segmentIndex: 0,
    currentInstruments: ['Drum kit'],
    onToggleInstrument: () => {},
    onInsertTechniqueNote: () => {},
    onRefineWithTechnique: () => {},
    onClose: () => {},
  }),
);
assert.match(pickerHtml, /Recommended techniques/);

const closedPaletteHtml = renderToStaticMarkup(
  createElement(CommandPalette, {
    open: false,
    onClose: () => {},
    commands: [],
  }),
);
assert.equal(closedPaletteHtml, '');

const openPaletteHtml = renderToStaticMarkup(
  createElement(CommandPalette, {
    open: true,
    onClose: () => {},
    commands: [{ id: 'test', group: 'Analysis', label: 'Analyze track', run: () => {} }],
  }),
);
assert.match(openPaletteHtml, /Studio command palette/);
assert.match(openPaletteHtml, /Analyze track/);

console.log(
  'Passed smart lint auto-fixes, word diff & segment rollback, instrument/technique search, and SSR component checks.',
);
