import {GLOBAL_SUGGESTION_FIELDS} from '../shared/globalSuggestions.ts';
import assert from 'node:assert/strict';
import {parseMusicSuggestions,addConfirmedInstrument} from '../shared/musicSuggestions.js';
import {suggestGlobalMusic,suggestMusic} from '../server/musicSuggestions.js';
import {DEFAULT_MODEL} from '../shared/models.js';
import {parseGlobalSuggestions} from '../shared/globalSuggestions.js';
import {PLAIN_MUSIC_PROSE} from '../shared/naturalMusicWriting.js';
const candidate={start:0,label:'intro',reason:'Guitar entrance',instruments:[{name:'Guitar',reason:'Sounds like picked strings; uncertain'}]};
const json=JSON.stringify({sections:[candidate]});
assert.equal(parseMusicSuggestions(json,120,[0])[0].instruments[0].name,'Guitar');
for(const start of [-1,120])assert.throws(()=>parseMusicSuggestions(JSON.stringify({sections:[{...candidate,start}]}),120));
assert.throws(()=>parseMusicSuggestions(json,120,[0,60]));
assert.equal(parseMusicSuggestions(JSON.stringify({sections:[candidate,candidate]}),120).length,1);
assert.equal(parseMusicSuggestions(JSON.stringify({sections:[{...candidate,start:0.5},{...candidate,start:120}]}),120)[0].start,1);
assert.equal(parseMusicSuggestions(JSON.stringify({sections:[{start:'0:12',instruments:['Bass']}]}),120)[0].instruments[0].name,'Bass');
assert.equal(parseMusicSuggestions(JSON.stringify({sections:[{...candidate,start:'0'}]}),120,[0])[0].start,0);
assert.throws(()=>parseMusicSuggestions('{"sections":[]}',120));
assert.equal(addConfirmedInstrument('Bass, guitar','Guitar'),'Bass, guitar');
assert.equal(addConfirmedInstrument('Bass','Guitar'),'Bass, Guitar');
let called=0;
await suggestMusic({data:'YWJj',type:'audio/wav'},120,DEFAULT_MODEL,[0],(async(req:any,options:any)=>{called++;assert.ok(req.contents[0].parts.some((p:any)=>p.inlineData));assert.ok(req.contents[0].parts[0].text.includes('[0]'));assert.equal(req.config.responseMimeType,'application/json');assert.equal(options.copyeditOnly,true);return {text:json};}) as any);
assert.equal(called,1);
console.log('Passed audio suggestion request, timing validation, missing/duplicate section rejection and explicit instrument deduplication.');

let retries=0;
await suggestMusic({data:'YWJj',type:'audio/wav'},120,DEFAULT_MODEL,undefined,(async()=>({text:++retries===1?'not JSON':json})) as any);
assert.equal(retries,2);
await assert.rejects(()=>suggestMusic({data:'YWJj',type:'audio/wav'},120,DEFAULT_MODEL,undefined,(async()=>({text:'{}'})) as any),/could not be read/);
console.log('Passed decimal and formatted timestamp normalization, terminal marker filtering, optional fields, and bounded format retry.');

const wholeSong = JSON.stringify({suggestions: {
  playingStyle: {notes: 'The guitar picks separate notes.', tags: ['Picking', 'picking', 'wrong, tag']},
  instrumentation: {notes: '  Bass supports the picked line. ', tags: []},
  songTitle: {notes: 'Unverified title', tags: ['Unverified']},
}});
const cleanedWholeSong = {
  playingStyle: {notes: 'The guitar picks separate notes.', tags: ['Picking']},
  instrumentation: {notes: 'Bass supports the picked line.', tags: []},
};
assert.deepEqual(parseGlobalSuggestions(wholeSong), cleanedWholeSong);
assert.deepEqual(parseGlobalSuggestions(JSON.stringify({suggestions: {tempoRhythmGroove: {
  notes: 'At 120 BPM, the kick keeps a steady pulse.',
  tags: ['120 BPM', 'Steady'],
}}})), {tempoRhythmGroove: {
  notes: 'The track moves at an upbeat pace. The kick keeps a steady pulse.',
  tags: ['Upbeat', 'Steady'],
}});
assert.deepEqual(parseGlobalSuggestions('{"suggestions":{"lyrics":{"notes":"lyrics unavailable.","tags":["Heartbreak"]}}}'),
  {lyrics: {notes: 'Lyrics unavailable', tags: ['Lyrics unavailable', 'Theme unverified']}});
assert.deepEqual(parseGlobalSuggestions('{"suggestions":{}}'), {});
assert.throws(() => parseGlobalSuggestions('{"suggestions":[]}'));
assert.throws(() => parseGlobalSuggestions('{"suggestions":{"mix":{"notes":"","tags":[]}}}'));
const requests: {request: any; options: any}[] = [];
const fullSuggestions = Object.fromEntries(Object.keys(GLOBAL_SUGGESTION_FIELDS).map(key => [
  key,
  key === 'playingStyle'
    ? {notes: 'Slow, steady picking drives the verse.', tags: ['Picking', 'Steady']}
    : {notes: 'A slow and steady pulse.', tags: ['Slow','Steady']},
]));
let searches = 0;
const wholeSongResult = await suggestGlobalMusic({data:'YWJj',type:'audio/wav'},120.7,DEFAULT_MODEL,async (request, options) => {
  requests.push({request, options});
  return {text: requests.length === 1 ? wholeSong : JSON.stringify({suggestions: fullSuggestions})};
}, 'song.wav', async () => { searches++; return {status:'unverified',message:'',summary:'',queries:[],sources:[]}; });
assert.equal(searches,1);
assert.deepEqual(parseGlobalSuggestions(wholeSongResult), fullSuggestions);
assert.equal(requests.length, 2);
assert.equal(requests[0].options.audioFiles, requests[1].options.audioFiles);
assert.equal(requests[0].request.contents[0].parts[1].inlineData, requests[1].request.contents[0].parts[1].inlineData);
assert.match(requests[0].request.contents[0].parts[0].text, /120 seconds/);
assert.match(requests[0].request.config.systemInstruction, /Exact keys or progressions require reliable confirmation/);
assert.match(requests[0].request.config.systemInstruction, /Never infer gender or identity/);
assert.match(requests[0].request.config.systemInstruction, /in any language, including mixed-language lyrics/);
assert.ok(requests.every(({request}) => request.config.systemInstruction.includes(PLAIN_MUSIC_PROSE)));
console.log('Passed whole-song suggestion validation, unsupported field handling, and shared audio across format retries.');

const incomplete = {...fullSuggestions, playingStyle:{notes:'A single sustained note.', tags:['Sustained']}};
let suggestionCalls = 0;
const sparse = await suggestGlobalMusic({data:'YWJj',type:'audio/wav'}, 20, DEFAULT_MODEL, async req => {
  if (++suggestionCalls === 1) return {text:JSON.stringify({suggestions:incomplete})};
  assert.deepEqual(Object.keys(req.config.responseJsonSchema.properties.suggestions.properties), ['playingStyle']);
  throw Error('Review unavailable');
}, '', async () => ({status:'unverified',message:'',summary:'',queries:[],sources:[]}));
assert.deepEqual(parseGlobalSuggestions(sparse), incomplete);
assert.equal(suggestionCalls, 2);
