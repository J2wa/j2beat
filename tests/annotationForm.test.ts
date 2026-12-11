import assert from 'node:assert/strict';
import {GLOBAL_MATRIX_FIELDS} from '../shared/globalMatrix.ts';
import {applyScopedRevision} from '../src/utils/scopedRevision.ts';
import {parseAnnotation, serializeAnnotation} from '../src/utils/annotationForm.ts';
import {attachResearch, splitResearch, type ResearchReport} from '../shared/research.ts';

const source = `Timeline Sections
- **Start Time:** 0:00
- **Section Type:** Intro
- **Narrative Description:** Piano plays.
- **Instruments:** Piano,
- **Vibe Tags:** Calm
- **Melody:** Piano clipped notes

- **Start Time:** 01:00
- **Section Type:** Outro
- **Narrative Description:** Piano fades.

Global Musical Matrix
21. Lyrical Evocation Tags: Reflection
22. Lyrical Evocation: Reflective phrases.

**Song title:** Early Rising
Song by: The Trio

### Performing Artists
Piano: A. Reyes
Voice: D. Reyes

---

Lyrics & Song Structure
A verse followed by a refrain.
The outro fades.`;

const research: ResearchReport = {status:'unavailable', message:'Unavailable', summary:'', sources:[], queries:[]};
const parsed = parseAnnotation(attachResearch(source, research, true));
assert.deepEqual(parsed.sections.map(section => section.startTime), ['0:00', '01:00']);
assert.equal(parsed.sections[0].melody, 'Piano clipped notes');
assert.equal(parsed.globalMetadata.lyrics, 'Reflective phrases.');
const metadata = {
  songTitle: 'Early Rising',
  songBy: 'The Trio',
  performingArtists: 'Piano: A. Reyes\nVoice: D. Reyes',
  lyricsAndStructure: 'A verse followed by a refrain.\nThe outro fades.',
};
for (const [key, value] of Object.entries(metadata)) assert.equal(parsed.globalMetadata[key as keyof typeof metadata], value);

// A revision in the form can be switched to raw and saved back to the form.
parsed.sections[0].description = 'Piano plays a soft opening phrase.';
const serialized = serializeAnnotation(parsed.sections, parsed.globalMetadata, research, true);
const restored = parseAnnotation(serialized);
assert.deepEqual(restored, parsed);
assert.equal(splitResearch(serialized).audioQaIncomplete, true);
assert.deepEqual(splitResearch(serialized).research, {...research,searchEntryPoint:undefined});
assert.equal(parseAnnotation('Global Musical Matrix\n22. Lyrical Evocation: No words.\nLyrics & Song Structure: Instrumental').globalMetadata.lyrics, 'No words.');
console.log('Passed editable timeline and trailing metadata round-trip with research.');

const generatedMatrix = Object.fromEntries(GLOBAL_MATRIX_FIELDS.flatMap(({tagKey, descriptionKey}) =>
  [[tagKey, 'Clear, Distinct'], [descriptionKey, 'Clear and distinct details.']],
));
const revisedDraft = serializeAnnotation(
  parsed.sections.map(section => ({...section, description: 'Piano plays a revised phrase.', instruments: 'Drums'})),
  {...generatedMatrix, songTitle: 'Different title'},
);
const matrixRevision = parseAnnotation(applyScopedRevision(serialized, revisedDraft, 'matrix'));
assert.deepEqual(matrixRevision.sections, parsed.sections);
assert.equal(matrixRevision.globalMetadata.mixTags, 'Clear, Distinct');
assert.equal(matrixRevision.globalMetadata.songTitle, 'Early Rising');
const sectionRevision = parseAnnotation(applyScopedRevision(serialized, revisedDraft, 'sections'));
assert.deepEqual(sectionRevision.globalMetadata, parsed.globalMetadata);
assert.equal(sectionRevision.sections[0].description, 'Piano plays a revised phrase.');
assert.equal(sectionRevision.sections[0].instruments, parsed.sections[0].instruments);
assert.throws(() => applyScopedRevision(serialized, revisedDraft.replace('01:00', '01:01'), 'sections'), /existing section time/);
assert.throws(() => applyScopedRevision(serialized, serialized, 'matrix'), /all Global Matrix fields/);

const { updateGlobalAnnotationFields } = await import('../shared/globalMatrix.ts');
const formattedVariants = `Timeline Sections
- **Start Time:** 0:00
- **Section Type:** outro
- **Narrative Description:** Acoustic guitar fades out cleanly.

### **Global Musical Matrix:**
**1. Genre, Era & Scene Tags:** Acoustic folk, Indie
**2. Genre, Era & Scene:** Warm acoustic folk indie blend.
### 3. Tempo, Rhythm & Groove Tags: Slow, Steady
### ## 4. Tempo, Rhythm & Groove
A slow, steady pulse leads into the ending.
5) Harmony, Chords and Key Tags: Major, Simple
6) Harmony, Chords and Key Description: Simple major harmonies sustain calmly.
9. Playing Style Tags: Fingerpicking
10. Playing Style: Fingerpicking drives the acoustic pattern.
`;
const parsedVariants = parseAnnotation(formattedVariants);
assert.equal(parsedVariants.globalMetadata.genreEraSceneTags, 'Acoustic folk, Indie');
assert.equal(parsedVariants.globalMetadata.genreEraScene, 'Warm acoustic folk indie blend.');
assert.equal(parsedVariants.globalMetadata.tempoRhythmGrooveTags, 'Slow, Steady');
assert.equal(parsedVariants.globalMetadata.tempoRhythmGroove, 'A slow, steady pulse leads into the ending.');
assert.equal(parsedVariants.globalMetadata.harmonyChordsKeyTags, 'Major, Simple');
assert.equal(parsedVariants.globalMetadata.harmonyChordsKey, 'Simple major harmonies sustain calmly.');

const updatedVariants = updateGlobalAnnotationFields(formattedVariants, {
  tempoRhythmGroove: 'The track moves at a slow pace with a steady pulse.',
  genreEraSceneTags: 'Acoustic folk, Indie, Ballad',
});
const reparsedVariants = parseAnnotation(updatedVariants);
assert.equal(reparsedVariants.globalMetadata.tempoRhythmGroove, 'The track moves at a slow pace with a steady pulse.');
assert.equal(reparsedVariants.globalMetadata.genreEraSceneTags, 'Acoustic folk, Indie, Ballad');
assert.equal(reparsedVariants.globalMetadata.harmonyChordsKeyTags, 'Major, Simple');
console.log('Passed Global Matrix markdown header variant parsing and updating checks.');
