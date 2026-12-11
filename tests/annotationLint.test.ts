import assert from 'node:assert/strict';
import { lintAnnotation } from '../shared/annotationLint.ts';

const CLEAN_ANNOTATION = `Timeline Sections

- **Start Time:** 0:00
- **Section Type:** intro
- **Narrative Description:** Acoustic guitar fingerpicking sets a sparse foundation while a kick pulse enters halfway through. Warm tape hiss sits subtly underneath.
- **Instruments:** Acoustic guitar, Drum kit
- **Vibe Tags:** Intimate, Warm
- **Melody:** Acoustic guitar traces an ascending four-note motif in the upper register.

- **Start Time:** 0:22
- **Section Type:** verse
- **Narrative Description:** Acoustic guitar arpeggios and lead singing join close to the microphone as snare brushwork locks in behind the chord movement.
- **Instruments:** Acoustic guitar, Drum kit, Lead vocals
- **Vibe Tags:** Conversational, Steady
- **Melody:** 

- **Start Time:** 0:48
- **Section Type:** chorus
- **Narrative Description:** Layered backing vocals widen across the stereo field while lead singing, driving drums, strummed acoustic guitar, and electric bass push the groove forward with uplifting energy.
- **Instruments:** Acoustic guitar, Drum kit, Lead vocals, Backing vocals, Electric bass
- **Vibe Tags:** Uplifting, Expansive
- **Melody:** Synth keys double a bright countermelody behind the chorus hook.

- **Start Time:** 1:18
- **Section Type:** outro
- **Narrative Description:** Instruments drop away to a solitary strummed chord that fades out cleanly into silence.
- **Instruments:** Acoustic guitar
- **Vibe Tags:** Reflective, Resolved
- **Melody:** 

Global Musical Matrix
1. Genre, Era & Scene Tags: Indie folk, Modern
2. Genre, Era & Scene: Modern indie folk production. Picked acoustic guitar leads the sparse arrangement.
3. Tempo, Rhythm & Groove Tags: Mid-tempo, Steady
4. Tempo, Rhythm & Groove: The groove is mid-tempo and steady. Brushed snare and rooted bass reinforce the four-beat pulse.
19. Vocal Expression Tags: Close-mic, Stacked harmonies
20. Vocal Expression: Close-mic singing shifting into stacked harmonies in the chorus.
`;

const cleanReport = lintAnnotation(CLEAN_ANNOTATION, 100);
assert.equal(cleanReport.stats.errorCount, 0, `Expected 0 errors, got: ${JSON.stringify(cleanReport.issues)}`);
assert.equal(cleanReport.passed, true);
assert.ok(cleanReport.score >= 90, `Expected score >= 90, got ${cleanReport.score}`);

const PROBLEMATIC_ANNOTATION = `Timeline Sections

- **Start Time:** 0:05
- **Section Type:** hyper drop
- **Narrative Description:** This sonic landscape features female vocals. Shimmering void texture (reverb) rises slowly.
- **Instruments:** Female vocals, Cello
- **Vibe Tags:** Tense
- **Melody:** 

- **Start Time:** 1:15
- **Section Type:** chorus
- **Narrative Description:** This sonic tapestry builds steadily. Drums pound underneath with bright energy.
- **Instruments:** Pad
- **Vibe Tags:** Calm
- **Melody:** 

- **Start Time:** 1:30
- **Section Type:** chorus
- **Narrative Description:** Same as before pads swell. Thick layers chime above clean chords.
- **Instruments:** Pad
- **Vibe Tags:** Calm
- **Melody:** 

- **Start Time:** 1:45
- **Section Type:** verse
- **Narrative Description:** Same as earlier pads pulse. Warm layers shimmer across the beat.
- **Instruments:** Pad
- **Vibe Tags:** Calm
- **Melody:** 

Global Musical Matrix
1. Genre, Era & Scene Tags: Electronic
2. Tempo, Rhythm & Groove Tags: Brisk
3. Tempo, Rhythm & Groove: A brisk beat drives the piece.
4. Vocal Expression: Expressive delivery throughout.
`;

const badReport = lintAnnotation(PROBLEMATIC_ANNOTATION, 130, ['shimmering void']);
const codes = new Set(badReport.issues.map(i => i.code));
assert.equal(badReport.passed, false);
for (const expected of [
  'FIRST_NOT_ZERO',
  'SEGMENT_OVER_60S',
  'UNAPPROVED_SECTION_LABEL',
  'TAG_NOT_DESCRIBED',
  'CROSS_ROW_REFERENCE',
  'PARENTHESES_USED',
  'AI_CLICHE',
  'REPEATED_OPENING',
  'MISSING_ENDING_CUE',
  'MISSING_TEMPO_BUCKET',
  'GLOBAL_TAG_NOT_EXPLAINED',
  'MISSING_GLOBAL_DESCRIPTION',
  'FINAL_SECTION_NOT_OUTRO',
  'LOW_BURSTINESS',
]) {
  assert.ok(codes.has(expected), `Expected lint code ${expected}, got ${[...codes].join(', ')}`);
}
assert.ok(badReport.stats.clicheCount >= 3, 'Expected default + custom playbook clichés counted');

const emptyHeaderReport = lintAnnotation(CLEAN_ANNOTATION + '10. Playing Style:\n', 100);
assert.ok(emptyHeaderReport.issues.some(i => i.code === 'MISSING_GLOBAL_DESCRIPTION' && i.field === 'Playing Style'));

console.log('Passed deterministic annotation linter checks.');
