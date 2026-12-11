import assert from 'node:assert/strict';
import { SECTION_TYPES } from '../shared/annotationSections.ts';
import { MANUAL_MODE_PROMPT } from '../shared/manualMode.ts';
import { SYSTEM_PROMPT } from '../src/constants.ts';
import { parseAnnotation } from '../shared/annotationParser.ts';
import { finishGeneratedAnnotation, reconcileGeneratedMatrix } from '../shared/globalMatrix.ts';

assert.equal(new Set(SECTION_TYPES).size, 47);
for (const prompt of [SYSTEM_PROMPT, MANUAL_MODE_PROMPT]) {
  for (const label of SECTION_TYPES) assert.ok(prompt.includes(`- ${label}: `));
  assert.match(prompt, /Start at 0:00 even if the music enters later/);
  assert.match(prompt, /Always label the final timeline row Outro/);
  assert.match(prompt, /describe how the recording actually ends/);
  assert.match(prompt, /Aim for one or two sentences when enough/);
  assert.match(prompt, /three to five complete sentences when a shorter summary would lose important, track-specific observations/);
  assert.match(prompt, /Omit numeric BPM from both the description and tags/);
  assert.match(prompt, /Include at least two distinct tags for every Global Matrix field/);
  assert.match(prompt, /Every tag must be explicitly named and explained/);
  assert.match(prompt, /Male lead vocals, Female lead vocals/);
  assert.match(prompt, /each voice paired with its own role/);
  assert.match(prompt, /one complete sentence describing the memorable melodic phrase/);
  assert.match(prompt, /exactly N\/A.*identify the instrumental status/);
}
const text = `Timeline Sections
- **Start Time:** 0:00
- **Section Type:** verse
- **Narrative Description:** The pulse starts at once.
- **Start Time:** 0:27
- **Section Type:** chorus
- **Narrative Description:** The last word cuts off sharply.

Global Musical Matrix
3. Tempo, Rhythm & Groove Tags: Mid-tempo, Steady, Swing
4. Tempo, Rhythm & Groove: The bass and kick maintain a steady pulse.
7. Instrumentation Tags: Male-sounding lead vocals, Female-sounding backing vocals, Choir
8. Instrumentation: The male-sounding lead vocals carry the main melody. The female-sounding backing vocals answer the last line and extend its cadence.
22. Lyrical Evocation: The singer considers the cost of leaving home. [1](<https://example.test/song>)

Song title: Test track`;
const completed = finishGeneratedAnnotation(text, 102);
const parsed = parseAnnotation(completed);
assert.deepEqual(parsed.sections.map(section => [section.startTime, section.type]), [['0:00', 'verse'], ['0:27', 'outro']]);
assert.equal(parsed.sections.at(-1)?.description, 'The last word cuts off sharply.');
assert.equal(parsed.globalMetadata.tempoRhythmGrooveTags, 'Mid-tempo, Steady');
assert.equal(parsed.globalMetadata.tempoRhythmGroove, 'The track moves at a mid-tempo pace. The bass and kick maintain a steady pulse.');
assert.deepEqual(reconcileGeneratedMatrix({
  tempoRhythmGroove: 'At about 120 BPM, the kick and bass keep a steady pulse with accents on beats 2 and 4.',
  tempoRhythmGrooveTags: '120 BPM, 120, Steady',
}), {
  tempoRhythmGroove: 'The track moves at an upbeat pace. The kick and bass keep a steady pulse with accents on beats 2 and 4.',
  tempoRhythmGrooveTags: 'Upbeat, Steady',
});
assert.equal(reconcileGeneratedMatrix({
  tempoRhythmGroove: 'The bass settles into a mid-tempo groove (90 beats per minute).',
}).tempoRhythmGroove, 'The bass settles into a mid-tempo groove.');
assert.equal(reconcileGeneratedMatrix({
  tempoRhythmGroove: 'The kick and bass lock in at 90 BPM.',
}).tempoRhythmGroove, 'The kick and bass lock in at a mid-tempo pace.');
assert.equal(reconcileGeneratedMatrix({tempoRhythmGroove: '92 BPM.'}).tempoRhythmGroove, 'The track moves at a mid-tempo pace.');
assert.equal(parsed.globalMetadata.instrumentationTags, 'Male lead vocals, Female backing vocals');
assert.equal(parsed.globalMetadata.lyrics, 'The singer considers the cost of leaving home. [1](<https://example.test/song>)');
assert.equal(parsed.globalMetadata.songTitle, 'Test track');
assert.equal(finishGeneratedAnnotation(completed, 102), completed);
assert.equal(reconcileGeneratedMatrix({tempoRhythmGroove:'The phrasing is unmetered.'}).tempoRhythmGroove, 'The overall tempo could not be established. The phrasing is unmetered.');
assert.equal(reconcileGeneratedMatrix({tempoRhythmGroove:'The very slow pulse leaves room for long guitar notes.', tempoRhythmGrooveTags:'Slow, Very Slow'}).tempoRhythmGrooveTags, 'Very Slow');
const audibleParts = reconcileGeneratedMatrix({
  instrumentation: 'Female-sounding lead vocals carry the verse over acoustic guitars. Male-sounding backing vocals answer the chorus hook.',
  instrumentationTags: 'Lead vocals, Backing vocals, Acoustic guitar, acoustic guitar, Choir',
});
assert.equal(audibleParts.instrumentationTags, 'Acoustic guitar, Female lead vocals, Male backing vocals');
assert.equal(reconcileGeneratedMatrix({
  instrumentation: 'The lead vocals sound heavily processed.',
  instrumentationTags: 'Lead vocals',
}).instrumentationTags, 'Lead vocals');
console.log('Passed 47-label vocabulary, and shared Golden Annotation prompt rules.');

const voices = `Timeline Sections
- **Start Time:** 0:00
- **Section Type:** verse
- **Narrative Description:** A male lead vocal sings the hook. Female backing vocals answer.
- **Instruments:** Lead vocals, Piano, Backing vocals

- **Start Time:** 0:10
- **Section Type:** outro
- **Narrative Description:** A female lead singer holds the last note.
- **Instruments:** Lead vocals

Global Musical Matrix
7. Instrumentation Tags: Lead vocals, Backing vocals
8. Instrumentation: Male and female lead vocals trade verses. Female backing vocals answer.`;
const finishedVoices = finishGeneratedAnnotation(voices);
const annotatedVoices = parseAnnotation(finishedVoices);
assert.deepEqual(annotatedVoices.sections.map(section => section.instruments), [
  'Piano, Male lead vocals, Female backing vocals', 'Female lead vocals',
]);
assert.equal(annotatedVoices.globalMetadata.instrumentationTags, 'Male lead vocals, Female lead vocals, Female backing vocals');
assert.equal(finishGeneratedAnnotation(finishedVoices), finishedVoices);
for (const [description, input, expected] of [
  ['Female lead vocals carry the melody.', 'Lead vocals', 'Female lead vocals'],
  ['A female singer carries the tune.', 'Lead vocals', 'Female lead vocals'],
  ['The lead vocal sounds male.', 'Lead vocals', 'Male lead vocals'],
  ['The lead vocals carry the tune.', 'Female lead vocals, Lead vocals', 'Female lead vocals'],
  ['Possibly male lead vocals over piano.', 'Lead vocals, Piano', 'Lead vocals, Piano'],
  ['Piano fades alone.', 'Piano', 'Piano'],
]) {
  const matrix = reconcileGeneratedMatrix({instrumentation: description, instrumentationTags: input});
  assert.equal(matrix.instrumentationTags, expected);
  assert.deepEqual(reconcileGeneratedMatrix(matrix), matrix);
}

const { mentionsGlobalTag, tempoBucketInDescription } = await import('../shared/globalMatrix.ts');
assert.equal(mentionsGlobalTag('Tightly quantized electronic programming shapes the beat.', 'Programmed'), true);
assert.equal(mentionsGlobalTag('The vocal delivery is dynamically varied across sections.', 'Dynamic'), true);
assert.equal(mentionsGlobalTag('The chorus peaks with upper-register belting.', 'Belted'), true);
assert.equal(mentionsGlobalTag('Heavy dynamic compression keeps the mix loud.', 'Compressed'), true);
assert.equal(mentionsGlobalTag('Guitar picks steady arpeggios.', 'Picking'), true);
assert.equal(mentionsGlobalTag('The acoustic mix has generous stereo width.', 'Wide'), true);
assert.equal(mentionsGlobalTag('A subtle vocal reverb lingers behind the voice.', 'Subtle reverb'), true);
assert.equal(mentionsGlobalTag('A soaring half-time vocal belt in the bridge lifts the hook.', 'Soaring Bridge'), true);
assert.equal(mentionsGlobalTag('A well-balanced stereo image frames the centered vocals.', 'Balanced Stereo'), true);
assert.equal(mentionsGlobalTag('Fingerpicking carries the acoustic verse.', 'Finger picking'), true);
assert.equal(mentionsGlobalTag('Finger picking carries the acoustic verse.', 'Fingerpicking'), true);
assert.equal(mentionsGlobalTag('Simple acoustic chords repeat.', 'Swing'), false);
assert.equal(mentionsGlobalTag('A very warm, slow ballad unfolds gently.', 'Very Slow'), false);
assert.equal(tempoBucketInDescription('A very warm, slow ballad unfolds gently.'), 'Slow');
assert.equal(reconcileGeneratedMatrix({
  tempoRhythmGroove: 'Mid-tempo groove at approximately 102 BPM in 4/4 time.',
  tempoRhythmGrooveTags: 'Mid-tempo, 4/4',
}).tempoRhythmGroove, 'Mid-tempo groove in 4/4 time.');
console.log('Passed stem-based tag matching, strict tempo bucket lookup, and non-doubled BPM omission checks.');
