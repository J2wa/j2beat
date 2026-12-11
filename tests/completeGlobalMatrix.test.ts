import assert from 'node:assert/strict';
import { completeGlobalMatrix } from '../server/completeGlobalMatrix.ts';
import { GLOBAL_MATRIX_FIELDS, globalTags } from '../shared/globalMatrix.ts';
import { serializeAnnotation, parseAnnotation, type GlobalMetadata } from '../shared/annotationParser.ts';
import { splitResearch } from '../shared/research.ts';
import { DEFAULT_MODEL } from '../shared/models.ts';

const metadata: GlobalMetadata = {};
for (const {descriptionKey, tagKey} of GLOBAL_MATRIX_FIELDS) {
  metadata[descriptionKey] = 'Soft and steady.';
  metadata[tagKey] = 'Soft, Steady';
}
Object.assign(metadata, {
  instrumentation: 'Male lead vocals carry the verse over a piano.',
  instrumentationTags: 'Male lead vocals, male lead vocals, Cello',
  vocal: 'N/A', lyrics: 'Lyrics unavailable',
});
const report = {status: 'grounded' as const, summary: 'Piano credits.', message: 'Found', sources: [{id:1,title:'Credits',url:'https://example.test/credits'}], queries:['song credits']};
const options = {model:DEFAULT_MODEL, deadline:Date.now()+10000, evidence:{}, research:report};
const text = serializeAnnotation([], metadata);
let calls = 0;
const repaired = await completeGlobalMatrix(text, options, async req => {
  calls++;
  assert.deepEqual(JSON.parse(req.contents[0].parts[0].text).fields, ['instrumentation']);
  assert.ok(req.config.systemInstruction.includes(report.summary));
  return {text:JSON.stringify({instrumentation:{
    description:'Male lead vocals carry the verse as the piano doubles the melody. [1](<https://example.test/credits>)',
    tags:['Male lead vocals','Piano'],
  }})};
});
const result = parseAnnotation(repaired).globalMetadata;
assert.equal(calls, 1);
for (const {tagKey} of GLOBAL_MATRIX_FIELDS) assert.ok(globalTags(result[tagKey]).length >= 2);
assert.equal(result.vocalTags, 'Instrumental, No sung vocals');
assert.equal(result.lyricsTags, 'Lyrics unavailable, Theme unverified');
assert.equal(splitResearch(repaired).research?.status, 'grounded');
assert.equal(await completeGlobalMatrix(repaired,options,async()=>assert.fail('Unnecessary repair')), repaired);
await assert.rejects(completeGlobalMatrix(text,options,async()=>({text:JSON.stringify({instrumentation:{
  description:'Piano plays.', tags:['Piano','piano','Absent tag'],
}})})), /Instrumentation/);
await assert.rejects(completeGlobalMatrix(text,options,async()=>({text:JSON.stringify({instrumentation:{
  description:'Male lead vocals and piano. [1](<https://example.test/invented>)', tags:['Male lead vocals','Piano'],
}})})), /Instrumentation/);
console.log('Passed two-tag enforcement, targeted repair, source preservation, and unavailable-field labels.');
