import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import {sessionCookie} from '../server/auth.ts';
import {setPaidModelPolicy} from '../server/paidModelPolicy.ts';
import {setSupabaseClientForTests} from '../server/supabase.ts';
import manualHandler from '../api/manual.ts';
import runsHandler from '../api/runs.ts';
process.env.USER_PASSWORD='test-settings-password';
process.env.GEMINI_API_KEY='test-settings-key';
let calls=[];
const providerStarted = Promise.withResolvers();
const providerFinished = Promise.withResolvers();
globalThis.settingsMock={annotateAudio:async(...args)=>{
 calls.push(['annotate',...args]);
 providerStarted.resolve();
 await providerFinished.promise;
 return 'draft';
},refineAnnotation:async(...args)=>{calls.push(['refine',...args]);return 'revised';},suggestGlobalMusic:async(...args)=>{calls.push(['suggest-global',...args]);return '{"suggestions":{}}';}};
const file=new URL('../api/annotate.ts',import.meta.url);
const source=readFileSync(file,'utf8')
 .replace("import { annotateAudio, refineAnnotation } from '../server/annotation.js';",'const {annotateAudio,refineAnnotation}=globalThis.settingsMock;')
 .replace("import { suggestGlobalMusic, suggestMusic } from '../server/musicSuggestions.js';",'const {suggestGlobalMusic}=globalThis.settingsMock; const suggestMusic=()=>{throw Error("Unexpected segment request")};')
 .replace(/from '(\.\.\/[^']+)\.js'/g,(_,path)=>'from '+JSON.stringify(new URL(path+'.ts',file).href));
const js=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const {default:handler}=await import('data:text/javascript;base64,'+Buffer.from(js).toString('base64'));
const headers={cookie:sessionCookie('Tester').split(';')[0],host:'localhost'};
const body={action:'annotate',audio:{data:'YQ==',type:'audio/wav'},audioDuration:45,isSimplified:true,isHighAccuracy:true,creativeGuidance:'Check shaker entry',model:'gemini-2.5-flash',songHint:'Song.wav'};
async function request(endpoint, options) {
 const res = {statusCode:200,setHeader(){},status(n){this.statusCode=n;return this;},json(data){this.body=data;return this;}};
 await endpoint({method:'POST',headers,...options},res);
 return res;
}
const invoke = body => request(handler, {body});
const draftStatus = headers => request(runsHandler, {method:'GET',query:{view:'pending'},headers});
const generating = invoke(body);
await providerStarted.promise;
assert.equal((await invoke(body)).body.code,'ANNOTATION_GENERATING');
providerFinished.resolve();
const firstDraft = await generating;
assert.equal(firstDraft.statusCode,200);
assert.deepEqual(calls[0],['annotate',body.audio,true,true,'Check shaker entry',45,'gemini-2.5-flash','Song.wav']);
assert.equal((await draftStatus(headers)).body.pending.id,firstDraft.body.draftId);
assert.equal((await draftStatus({...headers,cookie:sessionCookie('Other account').split(';')[0]})).body.pending,null);
assert.equal((await invoke(body)).body.code,'ANNOTATION_PENDING');
assert.equal((await request(manualHandler,{body:{text:'Manual annotation input'}})).body.code,'ANNOTATION_PENDING');
assert.equal(calls.length,1);

const submission = {action:'finalize',draftId:firstDraft.body.draftId,finalText:'Reviewed annotation'};
delete process.env.GEMINI_API_KEY; // Exercise persistence without making an embedding provider request.
let stored = false;
let failSave = true;
setSupabaseClientForTests({from(table) {
 assert.equal(table,'final_annotations');
 return {
  upsert(payload, {onConflict}) {
   assert.equal(onConflict,'id');
   assert.equal(payload.id,firstDraft.body.draftId);
   assert.equal(payload.final_output,submission.finalText);
   return this;
  },
  select() { return this; },
  single() {
   if (failSave) return {error:{message:'Database unavailable'}};
   stored = true;
   return {data:{id:firstDraft.body.draftId}};
  },
 };
}});
try {
 assert.equal((await request(runsHandler,{body:submission})).statusCode,502);
 assert.equal((await draftStatus(headers)).body.pending.id,firstDraft.body.draftId);
 failSave = false;
 assert.equal((await request(runsHandler,{body:submission})).body.finalId,firstDraft.body.draftId);
 assert.ok(stored);
 assert.equal((await draftStatus(headers)).body.pending,null);
} finally {
 setSupabaseClientForTests(undefined);
 process.env.GEMINI_API_KEY='test-settings-key';
}
// Cached clients may still send either valid or unknown profile names. They are
// deliberately ignored; they cannot re-enable profile-specific writing.
assert.equal((await invoke({...body,activeProfile:'VOCAL',annotationProfile:'brief'})).statusCode,200);
assert.deepEqual(calls[1],calls[0]);
assert.equal((await invoke({...body,action:'refine',previousResult:'prior draft',feedback:'Check the bass',activeProfile:'old-template'})).statusCode,200);
assert.deepEqual(calls[2],['refine',body.audio,'prior draft','Check the bass',true,true,'Check shaker entry',45,'gemini-2.5-flash','Song.wav']);
assert.equal((await invoke({...body,model:'invalid'})).statusCode,400);
assert.equal((await invoke({...body,audioDuration:NaN})).statusCode,400);
const wholeSong = await invoke({...body,action:'suggest-global'});
assert.equal(wholeSong.statusCode,200);
assert.equal(wholeSong.body.text,'{"suggestions":{}}');
assert.deepEqual(calls[3],['suggest-global',body.audio,45,'gemini-2.5-flash',undefined,'Song.wav']);
assert.equal((await invoke({...body,action:'suggest-global',audioDuration:0})).statusCode,400);
for (const action of ['swarm-annotate', 'annotate', 'suggest-global']) {
 for (const swarmMode of ['a1','a2','balanced','budget','legacy']) {
  const rejected = await invoke({...body,action,swarmMode});
  assert.equal(rejected.statusCode,403);
  assert.match(rejected.body.error,/retired/);
 }
}
await setPaidModelPolicy({modeAvailability:{id:'b1',enabled:false},updatedBy:'Admin'});
assert.equal((await invoke({...body,action:'swarm-annotate',swarmMode:'b1'})).statusCode,403);
assert.equal(calls.length,4);
await setPaidModelPolicy({modeAvailability:{id:'b1',enabled:true},updatedBy:'Admin'});
assert.equal((await invoke({...body,action:'suggest-global',swarmMode:'b1'})).statusCode,200);
console.log('Passed template-free analysis/refinement settings, ignored stale profile fields, correct model argument forwarding, and retained settings validation.');

// Check the server assembly as well as the HTTP argument contract.
const assembled=[];
globalThis.settingsGeneration=async(request,duration)=>{assembled.push({request,duration});return {text:'annotation'};};
const annotationFile=new URL('../server/annotation.ts',import.meta.url);
const annotationSource=readFileSync(annotationFile,'utf8')
 .replace("import { completeGlobalMatrix } from './completeGlobalMatrix.js';", 'const completeGlobalMatrix=async(text)=>text;')
 .replace('import { generateMusicAnnotation } from "./musicPipeline.js";', 'const generateMusicAnnotation=globalThis.settingsGeneration;')
 .replace(/from (["'])(\.{1,2}\/[^"']+)\.js\1/g,(_,quote,path)=>'from '+JSON.stringify(new URL(path+'.ts',annotationFile).href));
const annotationJs=ts.transpileModule(annotationSource,{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
const server=await import('data:text/javascript;base64,'+Buffer.from(annotationJs).toString('base64'));
await server.annotateAudio(body.audio,true,true,'Check shaker entry',210.84,'gemini-2.5-flash','Song.wav');
await server.refineAnnotation(body.audio,'prior draft','Check bass',false,false,'',210.84,'gemini-2.5-flash','Song.wav');
for (const {request,duration} of assembled) {
 assert.equal(request.model,'gemini-2.5-flash');
 assert.equal(duration,210);
 assert.match(request.contents[0].parts[0].text,/3:30 \(210 seconds\)/);
 assert.match(request.config.systemInstruction,/NATURAL MUSIC WRITING/);
 assert.doesNotMatch(request.config.systemInstruction,/Template \d|#### Formulas|Use this emphasis|sentence quota:/);
 assert.equal(request.contents[0].parts[1].inlineData.data,'YQ==');
}
console.log('Passed generation and refinement prompt assembly without legacy templates or profile bias.');
