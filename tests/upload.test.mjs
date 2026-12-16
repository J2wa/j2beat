import assert from 'node:assert/strict';
import ts from 'typescript';
import {readFileSync} from 'node:fs';
globalThis.window={dispatchEvent:()=>{}};
globalThis.CustomEvent=class {};
let puts=0;
globalThis.mockPut=async(path,file,options)=>{puts++;assert.equal(options.token,'temporary-token');options.onUploadProgress({percentage:50});return {pathname:path};};
const source=readFileSync(new URL('../src/services/geminiService.ts',import.meta.url),'utf8').replace(/import .*shared\/models';/,"const DEFAULT_MODEL='test';").replace("'../../shared/research'",JSON.stringify(new URL('../shared/research.ts',import.meta.url).href)).replace('import { put } from "@vercel/blob/client";','const put=globalThis.mockPut;');
const code=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {annotateAudio,annotateAudioSwarm,refineAnnotation}=await import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
const file={name:'song.mp3',type:'audio/mpeg',size:4*1024*1024};
globalThis.fetch=async()=>{throw new Error('timeout');};
await assert.rejects(annotateAudio(file),/Upload permission request/);assert.equal(puts,0);
globalThis.fetch=async()=>new Response(JSON.stringify({error:'Please sign in'}),{status:401});
await assert.rejects(annotateAudio(file),/Please sign in/);assert.equal(puts,0);
let calls=0;
globalThis.fetch=async(url,options)=>{calls++;if(url==='/api/upload'){assert.ok(options.signal);return new Response(JSON.stringify({clientToken:'temporary-token'}));}return new Response(JSON.stringify({text:'annotation'}),{headers:{'Content-Type':'application/json'}});};
assert.equal(await annotateAudio(file),'annotation');assert.equal(puts,1);assert.equal(calls,2);
console.log('Passed upload authorization timeout, login failure, token handoff and analysis flow.');

let sent;
globalThis.fetch=async(url,options)=>{if(url==='/api/upload')return new Response(JSON.stringify({clientToken:'temporary-token'}));sent=JSON.parse(options.body);return new Response(JSON.stringify({text:'annotation'}),{headers:{'Content-Type':'application/json'}});};
await refineAnnotation(file,'draft\n\n<!-- ACES_RESEARCH_V1 {} -->','Update melody');
assert.equal(sent.previousResult,'draft');
assert.equal(sent.songHint,'song.mp3');
console.log('Passed filename clues and research-footer removal for refinement.');

globalThis.fetch = async (url, options) => {
  if (url === '/api/upload') return Response.json({clientToken: 'temporary-token'});
  assert.equal(url, '/api/annotate');
  assert.deepEqual(Object.keys(options.headers).sort(), ['Accept', 'Content-Type']);
  sent = JSON.parse(options.body);
  return Response.json({text: 'annotation', runId: 'test-run'});
};
for (const swarmMode of ['a1', 'a2', 'b1']) {
  const result = await annotateAudioSwarm(file, {swarmMode});
  assert.equal(sent.action, 'swarm-annotate');
  assert.equal(sent.swarmMode, swarmMode);
  assert.equal(result.runId, 'test-run');
}
console.log('Passed Studio mode routing with server-side credentials.');

for (const [error, expected] of [
  [{message:'Function failed to start'}, /Function failed to start/],
  [{code:'FUNCTION_INVOCATION_FAILED'}, /Analysis failed \(HTTP 500\)/],
]) {
  globalThis.fetch=async url=>url==='/api/upload'
    ? new Response(JSON.stringify({clientToken:'temporary-token'}))
    : new Response(JSON.stringify({error}),{status:500});
  await assert.rejects(annotateAudio(file), expected);
}
globalThis.fetch=async()=>new Response(JSON.stringify({error:{message:'Session expired'}}),{status:401});
await assert.rejects(annotateAudio(file), /Session expired/);
globalThis.fetch=async url=>url==='/api/upload'
  ? new Response(JSON.stringify({clientToken:'temporary-token'}))
  : new Response(JSON.stringify({error:{message:'Provider unavailable'}})+'\n',{headers:{'Content-Type':'application/x-ndjson'}});
await assert.rejects(annotateAudio(file), /Provider unavailable/);
console.log('Passed structured HTTP, upload and streaming error messages.');

const events = [
  {stage:'Reviewing tags for Playing Style', preview:'Original track annotation'},
  {text:'Repaired track annotation', runId:'one-run'},
];
globalThis.fetch = async url => url === '/api/upload'
  ? Response.json({clientToken:'temporary-token'})
  : new Response(events.map(event => JSON.stringify(event) + '\n').join(''), {headers:{'Content-Type':'application/x-ndjson'}});
const previews = [];
const completed = await annotateAudioSwarm(file, {onPreview: text => previews.push(text)});
assert.deepEqual(previews, ['Original track annotation']);
assert.equal(completed.text, 'Repaired track annotation');
assert.equal(completed.runId, 'one-run');

globalThis.fetch = async url => url === '/api/upload'
  ? Response.json({clientToken:'temporary-token'})
  : new Response(JSON.stringify({text:'Safe draft',incomplete:true,recoveryReason:'Annotation repair timed out after 32s.'}),
    {headers:{'Content-Type':'application/x-ndjson'}});
const recovered = await annotateAudioSwarm(file, {});
assert.equal(recovered.text,'Safe draft');
assert.equal(recovered.incomplete,true);
assert.match(recovered.recoveryReason,/Annotation repair timed out after 32s/);

globalThis.fetch = async url => url === '/api/upload'
  ? Response.json({clientToken:'temporary-token'})
  : new Response(new ReadableStream({
      pull(controller) {
        if (!this.sent) {
          controller.enqueue(new TextEncoder().encode(JSON.stringify({stage:'Reviewing draft against audio',preview:'Validated draft'})+'\n'));
          this.sent=true;
        } else controller.error(new DOMException('Expired','TimeoutError'));
      },
    }),{headers:{'Content-Type':'application/x-ndjson'}});
let lastDraft;
await assert.rejects(annotateAudioSwarm(file,{onPreview:t=>{lastDraft=t;}}),/Reviewing draft against audio timed out after \d+s total/);
assert.equal(lastDraft,'Validated draft');
console.log('Passed interrupted preview recovery, last-stage reporting and final unterminated stream records.');
