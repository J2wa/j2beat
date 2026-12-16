import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { DEFAULT_MODEL, GEMINI_OPTIONS as MODEL_OPTIONS, GEMINI_NEON_MODEL, NEMOTRON_MODEL, modelOrder } from '../shared/models.ts';
let calls=[], responses=[], usedKeys=[];
globalThis.MockGoogleGenAI=class { constructor(options){usedKeys.push(options.apiKey);} files={upload:async()=>{globalThis.uploadCount++;if(globalThis.uploadError)throw globalThis.uploadError;return {name:"files/test",uri:"https://example.test/audio",state:"ACTIVE"};},delete:async()=>{globalThis.deleteCount++;}}; models={list:async()=>globalThis.modelCatalog ?? [],generateContent:async request=>{calls.push(request);const next=responses.shift();if(typeof next==='function')return next();if(next instanceof Error)throw next;return next;}}; };
const source=readFileSync(new URL('../server/providers.ts',import.meta.url),'utf8')
 .replace("'./runUsage.js'",JSON.stringify(new URL('../server/runUsage.ts',import.meta.url).href))
 .replace("'./apiKeys.js'",JSON.stringify(new URL('../server/apiKeys.ts',import.meta.url).href))
 .replace("'../shared/melody.js'",JSON.stringify(new URL('../shared/melody.ts',import.meta.url).href))
 .replace("import { reportProgress } from './progress.js';", "const reportProgress = () => {};")
 .replace("import { GoogleGenAI, ThinkingLevel } from '@google/genai';",'const GoogleGenAI = globalThis.MockGoogleGenAI; const ThinkingLevel = {LOW:"LOW"};')
 .replace("'../shared/models.js'",JSON.stringify(new URL('../shared/models.ts',import.meta.url).href));
const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {generateWithFallback,GeminiAudioFiles}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
process.env.GEMINI_API_KEY='test';
delete process.env.OPENROUTER_API_KEY;
const request={contents:[{parts:[{text:'test'}]}],config:{systemInstruction:'test',temperature:0.2}};
const good={text:'annotation',candidates:[{finishReason:'STOP'}]};
responses=[good];
assert.equal((await generateWithFallback(request)).text,'annotation');
assert.equal(calls[0].model,'gemini-3.5-flash');
assert.equal(calls[0].config.temperature,undefined);
assert.equal(calls[0].config.thinkingConfig,undefined);
for(const option of MODEL_OPTIONS){
 calls=[];responses=[good];await generateWithFallback({...request,model:option.id});assert.equal(calls[0].model,option.id);
 assert.equal(new Set(modelOrder(option.id)).size,MODEL_OPTIONS.length);
}
for(const first of [new Error('timeout'),{text:'',candidates:[{finishReason:'STOP'}]},{text:'partial',candidates:[{finishReason:'MAX_TOKENS'}]}]){
 calls=[];responses=[first,...MODEL_OPTIONS.slice(2).map(()=>new Error('unavailable')),good];
 assert.equal((await generateWithFallback(request)).text,'annotation');
 assert.deepEqual(calls.map(x=>x.model),modelOrder(DEFAULT_MODEL));
}
await assert.rejects(generateWithFallback({...request,model:'unapproved-model'}),/Invalid analysis model/);
process.env.OPENROUTER_API_KEY='test';process.env.OPENROUTER_MODEL='audio-model';
globalThis.fetch=async()=>({ok:true,json:async()=>({choices:[{finish_reason:'stop',message:{content:'router annotation'}}]})});
responses=MODEL_OPTIONS.map(()=>new Error());
assert.equal((await generateWithFallback(request)).text,'router annotation');
delete process.env.OPENROUTER_API_KEY;
responses=MODEL_OPTIONS.map(()=>new Error());
await assert.rejects(generateWithFallback(request),/could not complete|All configured providers failed/g);
console.log('Passed: default, every selection, deduplicated fallback, invalid model, failure cases and OpenRouter fallback.');
calls=[];responses=[new Error('unavailable'),good];
await assert.rejects(generateWithFallback(request,{maxAttempts:1}),/could not complete|All configured providers failed/g);
assert.equal(calls.length,1);
calls=[];
await assert.rejects(generateWithFallback(request,{deadline:Date.now()-1,stage:'Annotation writing'}),
 error => error.code === 'AI_TIMEOUT' && /before Annotation writing could start/.test(error.message));
assert.equal(calls.length,0);
console.log('Passed single-attempt evidence budget and expired deadline.');
for(const [status,code] of [[429,'AI_QUOTA'],[401,'AI_AUTH'],[404,'AI_MODEL'],[503,'AI_CAPACITY']]) {
 responses=[Object.assign(new Error('private provider details'),{status})];
 await assert.rejects(generateWithFallback(request,{maxAttempts:1}), e=>e.code===code && !e.message.includes('private provider details'));
}
console.log('Passed safe provider error categories.');

process.env.GEMINI_API_KEYS=Array.from({length:10},(_,i)=>'key-'+i).join(',');
delete process.env.GEMINI_API_KEY;
calls=[];usedKeys=[];responses=[...Array.from({length:9},()=>Object.assign(new Error('quota'),{status:429})),good];
assert.equal((await generateWithFallback(request,{maxAttempts:1})).text,'annotation');
assert.equal(new Set(usedKeys).size,10);
assert.ok(calls.every(c=>c.model===DEFAULT_MODEL));
delete process.env.GEMINI_API_KEYS;
process.env.GEMINI_API_KEY_1='numbered-only';
calls=[];usedKeys=[];responses=[good];
await generateWithFallback(request);
assert.deepEqual(usedKeys,['numbered-only']);
delete process.env.GEMINI_API_KEY_1;
process.env.GEMINI_API_KEY='test';
console.log('Passed ten-key failover on the same model and numbered-only configuration.');
const {adminGeminiKeyContext,geminiApiKeys,geminiKeyContext,geminiKeysForModel} = await import('../server/apiKeys.ts');
process.env.GEMINI_API_KEYS='test, second\nsecond';
process.env.GEMINI_API_KEY_10='third';
assert.deepEqual(geminiApiKeys(),['test','third','second']);
delete process.env.GEMINI_API_KEYS;
delete process.env.GEMINI_API_KEY_10;
delete process.env.GEMINI_API_KEY;
process.env.OPENROUTER_API_KEY='test';process.env.OPENROUTER_MODEL='audio-model';
assert.equal((await generateWithFallback(request,{maxAttempts:1})).text,'router annotation');
delete process.env.OPENROUTER_API_KEY;
console.log('Passed deduplication and OpenRouter-only evidence fallback.');
process.env.GEMINI_API_KEY='test';
calls=[];responses=[good];
await generateWithFallback(request,{metadataOnly:true});
assert.ok(calls[0].config.httpOptions.timeout>50000);
responses=[Object.assign(new Error('timeout'),{status:503}),...MODEL_OPTIONS.slice(1).map(()=>Object.assign(new Error('missing'),{status:404}))];
await assert.rejects(generateWithFallback(request),error=>error.code==='AI_RETRIES_FAILED');
console.log('Passed writing budget and mixed failure reporting.');

calls=[];globalThis.modelCatalog=[
 {name:'models/gemini-3.6-flash',supportedActions:['generateContent']},
 {name:'models/gemini-3.6-flash-image',supportedActions:['generateContent']},
 {name:'models/embedding-model',supportedActions:['embedContent']}
];
responses=[Object.assign(new Error('not found'),{status:404}),good];
assert.equal((await generateWithFallback(request)).text,'annotation');
assert.equal(calls[1].model,'gemini-3.6-flash');
assert.equal(calls.length,2);
delete globalThis.modelCatalog;
console.log('Passed API-discovered model recovery and incompatible-model filtering.');

// Regression: 5 MB, the reported 9.3 MiB track, and 10 MiB stay inline.
const audioRequest = bytes => ({...request, contents:[{parts:[{inlineData:{data:Buffer.alloc(bytes).toString('base64'),mimeType:'audio/mpeg'}}]}]});
globalThis.uploadCount=0;globalThis.deleteCount=0;
for (const bytes of [5*1024*1024,Math.ceil(9.3*1024*1024),10*1024*1024]) {
 calls=[];responses=[good];
 const input=audioRequest(bytes);
 await generateWithFallback(input,{maxAttempts:1});
 assert.equal(globalThis.uploadCount,0);
 assert.equal(calls[0].contents[0].parts[0].inlineData.data,input.contents[0].parts[0].inlineData.data);
}
// Large payloads still use Files API and clean up after generation.
calls=[];responses=[good];
await generateWithFallback(audioRequest(14*1024*1024),{maxAttempts:1});
assert.equal(globalThis.uploadCount,1);
assert.equal(globalThis.deleteCount,1);
assert.ok(calls[0].contents[0].parts[0].fileData);
// Prompt bytes count too, including multi-byte UTF-8 text.
calls=[];responses=[good];
await generateWithFallback({...audioRequest(10*1024*1024),config:{systemInstruction:'音'.repeat(1_500_000)}},{maxAttempts:1});
assert.equal(globalThis.uploadCount,2);
// Upload 404s must not be reported as model errors or invoke generation.
calls=[];globalThis.uploadError=Object.assign(new Error('private upload failure'),{status:404});
await assert.rejects(generateWithFallback(audioRequest(14*1024*1024),{maxAttempts:1}),error=>error.code==='AI_AUDIO_UPLOAD' && !error.message.includes('private'));
assert.equal(calls.length,0);
delete globalThis.uploadError;
console.log('Passed audio size routing, total UTF-8 request budget, cleanup and upload error regression tests.');

process.env.OPENROUTER_API_KEY='test';
globalThis.fetch=async(url,options)=>{
 const body=JSON.parse(options.body);
 assert.equal(body.model,NEMOTRON_MODEL);
 assert.equal(body.messages[1].content[0].input_audio.format,'mp3');
 return {ok:true,json:async()=>({choices:[{message:{content:'heard audio'}}]})};
};
assert.equal((await generateWithFallback({...request,model:NEMOTRON_MODEL,contents:[{parts:[{inlineData:{data:'YQ==',mimeType:'audio/mpeg'}}]}]})).text,'heard audio');

// Copyediting must not receive listening, melody or metadata-writing directives.
calls=[];responses=[good];process.env.GEMINI_API_KEY='test';
await generateWithFallback({...request,config:{systemInstruction:'COPYEDIT ONLY',responseMimeType:'application/json'}},{copyeditOnly:true});
assert.equal(calls[0].config.systemInstruction,'COPYEDIT ONLY');
console.log('Passed isolated text-only humanizer instructions.');

// Exercise the actual annotation pipeline with the mocked Gemini transport.
const {generateMusicAnnotation} = await import('../server/musicPipeline.ts');
const {unavailableResearch} = await import('../server/songResearch.ts');
delete process.env.OPENROUTER_API_KEY;
process.env.GEMINI_API_KEY_1 = 'another-key';
const beforeUploads = globalThis.uploadCount;
const beforeDeletes = globalThis.deleteCount;
const largeRequest = audioRequest(14 * 1024 * 1024);
const interval = (start, end) => ({start, end, label:'section', observations:'Piano plays'});
const evidence = sections => ({...good, text:JSON.stringify({overview:'Piano',sections})});
const draft = {...good, text:'- **Start Time:** 0:00\n- **Start Time:** 1:00\n- **Start Time:** 2:00'};
responses = [evidence([interval(0,60)]), evidence([interval(0,60),interval(60,120),interval(120,150)]), draft, draft];
calls = [];
usedKeys = [];
await generateMusicAnnotation(largeRequest, 150, async (pass, options) => {
 const response = await generateWithFallback(pass, options);
 assert.equal(globalThis.deleteCount, beforeDeletes);
 return response;
}, async () => unavailableResearch());
assert.equal(calls.length, 4);
assert.equal(new Set(usedKeys).size, 1);
assert.equal(globalThis.uploadCount - beforeUploads, 1);
assert.equal(globalThis.deleteCount - beforeDeletes, 1);
assert.ok([0,1,3].every(index=>calls[index].contents[0].parts.some(part=>part.fileData?.fileUri==='https://example.test/audio')));
assert.ok(largeRequest.contents[0].parts[0].inlineData.data.length > 18_000_000);
delete process.env.GEMINI_API_KEY_1;

// A rejected annotation still releases the upload.
responses = [evidence([interval(0,60)]), evidence([interval(0,60),interval(60,120),interval(120,150)]), good, good];
await assert.rejects(generateMusicAnnotation(largeRequest,150,generateWithFallback,async()=>unavailableResearch()), /full recording/);
assert.equal(globalThis.deleteCount - beforeDeletes, 2);
console.log('Passed same-key Gemini file reuse across listening, recheck and QA, and cleanup on success and failure.');

// Paid requests use their own key across awaits, and Neon never falls back.
const paidRequest = {...request, model:GEMINI_NEON_MODEL};
process.env.GEMINI_API_KEY = 'server-key';
process.env.OPENROUTER_API_KEY = 'server-router';
calls = []; usedKeys = []; responses = [good,good];
await assert.rejects(generateWithFallback(paidRequest), error => error.code === 'AI_NEON_ACCESS');
await Promise.all([
  geminiKeyContext.run('personal-neon-key', async () => {
    await Promise.resolve();
    return generateWithFallback(paidRequest);
  }),
  generateWithFallback(request),
]);
assert.deepEqual(usedKeys, ['server-key','personal-neon-key']);
assert.deepEqual(calls.map(call => call.model), [DEFAULT_MODEL,GEMINI_NEON_MODEL]);
assert.deepEqual(calls[1].config.thinkingConfig,{thinkingLevel:'LOW'});
assert.ok(calls[1].config.httpOptions.timeout > 90000);
calls = []; usedKeys = [];
responses = [Object.assign(new Error('missing model'), {status:404})];
await assert.rejects(
  geminiKeyContext.run('personal-neon-key', () => generateWithFallback(paidRequest)),
  error => error.code === 'AI_NEON_ACCESS',
);
assert.deepEqual(calls.map(call => call.model), [GEMINI_NEON_MODEL]);
assert.deepEqual(usedKeys, ['personal-neon-key']);
console.log('Passed paid Gemini request isolation, Neon credential requirement, and no Neon fallback.');

// Standard models ignore a personal Neon key, even inside that key's request context.
process.env.GEMINI_API_KEY_1 = 'fallback-key-1';
process.env.GEMINI_API_KEY_2 = 'fallback-key-2';
calls = []; usedKeys = [];
responses = [Object.assign(new Error('quota'), {status:429}), good];
await geminiKeyContext.run('personal-neon-key', async () => {
  assert.deepEqual(geminiKeysForModel(DEFAULT_MODEL), ['server-key','fallback-key-1','fallback-key-2']);
  assert.deepEqual(geminiKeysForModel(GEMINI_NEON_MODEL), ['personal-neon-key']);
  await generateWithFallback(request, {maxAttempts:1});
});
assert.deepEqual(usedKeys, ['server-key','fallback-key-1']);
assert.deepEqual(calls.map(call => call.model), [DEFAULT_MODEL,DEFAULT_MODEL]);

// Model discovery must leave the same model's remaining keys ahead of alternatives.
calls = []; usedKeys = [];
globalThis.modelCatalog = [{name:'models/gemini-4.1-flash',supportedActions:['generateContent']}];
responses = [Object.assign(new Error('missing model'), {status:404}), good];
await generateWithFallback(request, {maxAttempts:1});
assert.deepEqual(usedKeys, ['server-key','server-key','fallback-key-1']);
assert.deepEqual(calls.map(call => call.model), [DEFAULT_MODEL,DEFAULT_MODEL]);
delete globalThis.modelCatalog;
console.log('Passed ordered standard-model key fallback with a personal Neon key connected.');

// Explicit fallbackKeys append after standard keys on non-Neon failures without changing default isolation.
delete process.env.GEMINI_API_KEY_1;
delete process.env.GEMINI_API_KEY_2;
calls = []; usedKeys = [];
responses = [Object.assign(new Error('quota'), {status:429}), good];
await geminiKeyContext.run('personal-neon-key', async () => {
  assert.equal((await generateWithFallback(request, {maxAttempts:1, fallbackKeys:['paid-fallback-key']})).text, 'annotation');
});
assert.deepEqual(usedKeys, ['server-key', 'paid-fallback-key']);
assert.deepEqual(calls.map(call => call.model), [DEFAULT_MODEL, DEFAULT_MODEL]);
console.log('Passed explicit fallbackKeys append after standard key failures.');

usedKeys = [];
responses = MODEL_OPTIONS.map(() => Object.assign(new Error('quota'), {status: 429}));
globalThis.fetch = async () => assert.fail('A selected Gemini key must not use OpenRouter fallback.');
await adminGeminiKeyContext.run({ key: 'selected-admin-key', neon: true }, async () => {
  await assert.rejects(generateWithFallback(request, { fallbackKeys: ['paid-fallback-key'] }), {code: 'AI_QUOTA'});
  responses = [good];
  assert.equal((await generateWithFallback(paidRequest)).text, 'annotation');
});
assert.deepEqual([...new Set(usedKeys)], ['selected-admin-key']);

const sameRunFiles = new GeminiAudioFiles();
let uploads = 0;
async function uploadFixture() { const id=++uploads; await Promise.resolve(); return {uri:'mock-upload-' + id,mimeType:'audio/wav'}; }
const fixture = {data:Buffer.from('fixture recording').toString('base64'),mimeType:'audio/wav'};
const together = await Promise.all([
 sameRunFiles.getOrUpload('key-a',fixture,uploadFixture),
 sameRunFiles.getOrUpload('key-a',{...fixture},uploadFixture),
 sameRunFiles.getOrUpload('key-b',fixture,uploadFixture),
]);
assert.equal(uploads,2);
assert.equal(together[0].uri,together[1].uri);
assert.notEqual(together[0].uri,together[2].uri);
await sameRunFiles.dispose();
console.log('Passed same-audio concurrent provider upload deduplication with key isolation.');

// Inject elapsed time on the failing SDK response without waiting minutes.
const clock = Date.now;
let now = clock();
const expireAfter = ms => () => {
 now += ms;
 throw Object.assign(new Error('provider deadline exceeded'), {status:504});
};
try {
 Date.now = () => now;
 calls = []; usedKeys = [];
 responses = [expireAfter(110000),good];
 const neonStage = () => geminiKeyContext.run('isolated-key', () => generateWithFallback(paidRequest,
   {stage:'Full-track listening',deadline:now+150000,maxAttempts:1}));
 assert.equal((await neonStage()).text,'annotation');
 assert.deepEqual(calls.map(c => c.config.httpOptions.timeout),[110000,40000]);
 assert.deepEqual(usedKeys,['isolated-key','isolated-key']);
 calls = []; responses = [expireAfter(110000),expireAfter(40000)];
 await assert.rejects(neonStage(),err=>err.code==='AI_TIMEOUT' && /Full-track listening timed out after 150s/.test(err.message));
 assert.equal(calls.length,2);
 calls = []; responses = [Object.assign(new Error('denied'),{status:403})];
 await assert.rejects(neonStage(),err=>err.code==='AI_AUTH');
 assert.equal(calls.length,1);
 calls = []; responses = [expireAfter(105000),good];
 assert.equal((await generateWithFallback(request, {stage:'Annotation writing',metadataOnly:true,deadline:now+145000})).text,'annotation');
 assert.deepEqual(calls.map(c=>c.config.httpOptions.timeout),[105000,40000]);
 calls = []; responses = [expireAfter(12000),good];
 await assert.rejects(generateWithFallback(request,{stage:'Annotation repair',deadline:now+20000}),
   err=>err.code==='AI_TIMEOUT' && /Annotation repair timed out after 12s/.test(err.message));
 assert.equal(calls.length,1);
} finally { Date.now = clock; }
console.log('Passed isolated stage retries, bounded elapsed time and safe failure messages.');
