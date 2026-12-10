import assert from 'node:assert/strict';
import { computeAnnotationDiff } from '../shared/annotationDiff.ts';

const INITIAL_DRAFT = `Timeline Sections

- **Start Time:** 0:00
- **Section Type:** intro
- **Narrative Description:** Warm synthesizer chords open the recording with steady eighth-note pulses.
- **Instruments:** Synthesizer, Pad
- **Vibe Tags:** Dreamy
- **Melody:** 

- **Start Time:** 0:20
- **Section Type:** verse
- **Narrative Description:** A sonic landscape forms as light vocals enter over sustained synth pads.
- **Instruments:** Synthesizer, Pad, Lead vocals
- **Vibe Tags:** Floaty
- **Melody:** 

- **Start Time:** 0:50
- **Section Type:** chorus
- **Narrative Description:** Drums enter with full groove before the final decay.
- **Instruments:** Synthesizer, Drum kit, Lead vocals
- **Vibe Tags:** Anthemic
- **Melody:** 

Global Musical Matrix
1. Genre, Era & Scene: Dream pop with shimmering textures.
2. Mix & Production: Spacious stereo reverb over tight bass.
`;

const sameDiff = computeAnnotationDiff(INITIAL_DRAFT, INITIAL_DRAFT);
assert.equal(sameDiff.editDistanceRatio, 0);
assert.equal(sameDiff.boundaryMaeSec, 0);
assert.equal(sameDiff.sectionRelabels.length, 0);
assert.equal(sameDiff.instrumentsAdded.length, 0);
assert.equal(sameDiff.instrumentsRemoved.length, 0);

const FINAL_EDITED = `Timeline Sections

- **Start Time:** 0:00
- **Section Type:** intro
- **Narrative Description:** Warm synthesizer chords open the recording with steady eighth-note pulses.
- **Instruments:** Synthesizer
- **Vibe Tags:** Dreamy
- **Melody:** 

- **Start Time:** 0:24
- **Section Type:** bridge
- **Narrative Description:** Clean electric guitar arpeggios interlock with tight snare hits as close-mic vocals enter.
- **Instruments:** Electric guitar, Drum kit, Lead vocals
- **Vibe Tags:** Driving
- **Melody:** 

- **Start Time:** 0:50
- **Section Type:** chorus
- **Narrative Description:** Drums enter with full groove and bass anchors the hook.
- **Instruments:** Synthesizer, Drum kit, Lead vocals
- **Vibe Tags:** Anthemic
- **Melody:** 

- **Start Time:** 1:10
- **Section Type:** outro
- **Narrative Description:** Guitar decays naturally to silence.
- **Instruments:** Electric guitar
- **Vibe Tags:** Calm
- **Melody:** 

Global Musical Matrix
1. Genre, Era & Scene: Indie rock with crisp electric guitars.
2. Mix & Production: Spacious stereo reverb over tight bass.
`;

const diff = computeAnnotationDiff(INITIAL_DRAFT, FINAL_EDITED);
assert.equal(diff.boundaryShifts.length, 1);
assert.equal(diff.boundaryShifts[0].deltaSec, 4);
assert.ok(diff.boundaryMaeSec > 1, `Expected positive MAE, got ${diff.boundaryMaeSec}`);
assert.equal(diff.sectionsAdded, 1);
assert.equal(diff.sectionsRemoved, 0);
assert.equal(diff.sectionRelabels.length, 1);
assert.equal(diff.sectionRelabels[0].beforeType, 'verse');
assert.equal(diff.sectionRelabels[0].afterType, 'bridge');
assert.ok(diff.instrumentsAdded.includes('electric guitar'));
assert.ok(diff.instrumentsRemoved.includes('pad'));
assert.ok(diff.clichesRemoved.includes('sonic landscape'));
assert.ok(diff.proseChanges.length >= 2);
assert.ok(diff.editDistanceRatio > 0 && diff.editDistanceRatio <= 1);

console.log('Passed structured annotation diff computation checks.');
