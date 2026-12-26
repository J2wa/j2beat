import assert from 'node:assert/strict';
import { cleanSectionDescription, cleanTimelineDescriptions, parseAnnotation, serializeAnnotation } from '../shared/annotationParser.ts';
import { finishGeneratedAnnotation } from '../shared/globalMatrix.ts';
import { attachResearch } from '../shared/research.ts';

for (const [source, expected] of [
  ['At 0:09, the snare enters.', 'The snare enters.'],
  ['[00:10–00:32] Guitar doubles the bass at 0:25.', 'Guitar doubles the bass.'],
  ['From 1:03 to 1:26, strings swell. At 1:27, they stop.', 'Strings swell. They stop.'],
  ['The kick (at 0:31.5) holds a steady 4/4 pulse.', 'The kick holds a steady 4/4 pulse.'],
  ['01:02:03 — Piano fades (01:02:05).', 'Piano fades.'],
  ['Around the 0:14 mark, bass enters.', 'Bass enters.'],
  ['At 12 seconds, the chord holds for 2 seconds.', 'The chord holds for 2 seconds.'],
  ['The vocal enters (at 14s) and swells.', 'The vocal enters and swells.'],
  ['The bass plays 16th notes for 2 bars at 120 BPM.', 'The bass plays 16th notes for 2 bars at 120 BPM.'],
]) {
  assert.equal(cleanSectionDescription(source), expected);
  assert.equal(cleanSectionDescription(expected), expected);
}

const source = attachResearch([
  'Timeline Sections',
  '- **Start Time:** 0:00',
  '- **Section Type:** intro',
  '- **Narrative Description:** At 0:02, piano enters.',
  'Guitar joins at 0:07.',
  '- **Instruments:** Piano, Guitar',
  '- **Start Time:** 0:15',
  '- **Section Type:** outro',
  'Description: [0:16] Guitar fades.',
  'Instruments: Guitar',
  'Global Musical Matrix',
  'Song title: 11:11',
  'Lyrics & Song Structure: Meet at 1:23.',
].join('\r\n'), { status: 'unverified', message: '', summary: 'Check 0:07', sources: [], queries: [] });
const clean = cleanTimelineDescriptions(source);
assert.equal(clean, source.replace('At 0:02, piano', 'Piano').replace('joins at 0:07', 'joins').replace('[0:16] ', ''));
assert.equal(cleanTimelineDescriptions(clean), clean);
for (const draft of [source, clean, finishGeneratedAnnotation(source)]) {
  const { sections } = parseAnnotation(draft);
  assert.deepEqual(sections.map(s => s.startTime), ['0:00', '0:15']);
  assert.deepEqual(sections.map(s => s.description), ['Piano enters.\nGuitar joins.', 'Guitar fades.']);
  sections[1].description = 'Guitar fades at 0:18.';
  const saved = serializeAnnotation(sections, {});
  assert.ok(saved.includes('**Start Time:** 0:15'));
  assert.ok(saved.includes('**Narrative Description:** Guitar fades.'));
  assert.ok(!saved.includes('0:18'));
}
assert.ok(!finishGeneratedAnnotation(source).includes('At 0:02'));
console.log('Passed timeline descriptions, editable fields, section starts and research preservation.');
