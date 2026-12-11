import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { GLOBAL_MATRIX_FIELDS } from '../shared/globalMatrix.ts';
import { parseAnnotation, serializeAnnotation, type GlobalMetadata } from '../shared/annotationParser.ts';
import { attachResearch, splitResearch, type ResearchReport } from '../shared/research.ts';
import { buildCacheReport, cacheRevision, evidenceForRevision, hashAudio, identityHint, prepareAudio,
  retainAudioCache, reusableResult, reuseCompleteRun, withCacheUsage, type CacheContext } from '../server/musicCache.ts';
import { setSupabaseClientForTests, saveInitialRun } from '../server/supabase.ts';
import { lintAnnotation } from '../shared/annotationLint.ts';
import { reviseSelectedMusicFields } from '../server/scopedMusicRevision.ts';
import { emptyRunUsage, recordModelAttempt, recordModelUsage, runUsage } from '../server/runUsage.ts';

const audio = Buffer.from('RIFF binary fixture');
const sha = hashAudio(audio.toString('base64'));
const different = hashAudio(Buffer.from('RIFF alternate edition').toString('base64'));
assert.equal(sha,hashAudio(Buffer.from(audio).toString('base64')));
assert.notEqual(sha,different);
assert.equal(identityHint('renamed (2).wav'),identityHint('filename.wav'));
assert.notEqual(identityHint('Artist - Song.wav'),identityHint('Artist - Song (live).wav'));

const tables = new Map<string, Record<string,any>[]>();
let offline = false;
function table(name: string) {
  if (!tables.has(name)) tables.set(name,[]);
  return tables.get(name)!;
}
setSupabaseClientForTests({
  from(name: string) {
    const filters: ((row:any)=>boolean)[] = [];
    let action='select', values:any, limit=Infinity;
    const query = {
      select(){return query;},
      eq(key:string,value:any){filters.push(row=>row[key]===value);return query;},
      gt(key:string,value:any){filters.push(row=>row[key]>value);return query;},
      order(){return query;},
      limit(count:number){limit=count;return query;},
      insert(value:any){action='insert';values=value;return query;},
      upsert(value:any){action='upsert';values=value;return query;},
      update(value:any){action='update';values=value;return query;},
      async single(){return query.maybeSingle();},
      async maybeSingle(){const result=await execute();return {...result,data:result.data?.[0]??null};},
      then(resolve:any,reject:any){return execute().then(resolve,reject);},
    };
    async function execute() {
      if(offline)return {error:{code:'OFFLINE'},data:null};
      const rows=table(name);
      if(action==='insert') {
        const row={...values,id:randomUUID()};
        rows.push(row);
        return {data:[row],error:null};
      }
      if(action==='upsert') {
        const row=rows.find(row=>row.project===values.project&&row.account===values.account&&row.cache_key===values.cache_key);
        if(row)Object.assign(row,values); else rows.push(values);
        return {data:[values],error:null};
      }
      const matched=rows.filter(row=>filters.every(filter=>filter(row))).slice(0,limit);
      if(action==='update')matched.forEach(row=>Object.assign(row,values));
      return {data:matched,error:null,count:matched.length};
    }
    return query;
  },
  async rpc(name:string,args:any) {
    if(offline)return {error:{code:'OFFLINE'}};
    if(name==='claim_music_revision') {
      const rows=table('music_cache_entries');
      const match=rows.find(row=>row.project===args.p_project&&row.account===args.p_account&&row.cache_key===args.p_key);
      if(match?.expires_at>new Date().toISOString())return {data:false};
      const entry={project:args.p_project,account:args.p_account,cache_key:args.p_key,audio_sha:args.p_audio,
        kind:'revision',version:args.p_version,ready:false,lease:args.p_lease,created_at:new Date().toISOString(),
        expires_at:new Date(Date.now()+360000).toISOString()};
      if(match)Object.assign(match,entry); else rows.push(entry);
    }
    return {data:true};
  },
} as any);

process.env.MUSIC_CACHE_ALLOW_GROUNDED_REUSE='true'; // Fixture for separately permitted provider reuse.
const title='Piano recording.wav';
const report: ResearchReport = {status:'grounded',message:'Verified',summary:'Example recording [1](https://example.org/credits)',
  sources:[{id:1,title:'Credits',url:'https://example.org/credits'}],queries:['credits'],researchedAt:new Date().toISOString()};
const full: GlobalMetadata = {songTitle:'Fixture'};
for (const {descriptionKey,tagKey} of GLOBAL_MATRIX_FIELDS) {
  full[descriptionKey]='Piano and bass are audible.';
  full[tagKey]='Piano, Bass';
}
full.tempoRhythmGroove='The piano and bass hold a moderate pulse.';
full.tempoRhythmGrooveTags='Moderate, Pulse';
const draft=serializeAnnotation([{startTime:'0:00',type:'Outro',instruments:'Piano, Bass',vibe:'Calm',melody:'Piano melody',
  description:'The piano and bass hold a note until the cutoff.',isUnsure:false}],full,report);
assert.ok(reusableResult(draft,20),JSON.stringify(lintAnnotation(draft,20).issues));
assert.equal(reusableResult(attachResearch(draft,report,true),20),false);
assert.equal(reusableResult(attachResearch(draft,{...report,status:'unverified'}),20),false);
const options={mode:'legacy',model:'gemini-2.5-flash',guidance:'',filename:title,duration:20,simplified:false,accurate:false};
const first=await withCacheUsage('Account A','new_audio',async context=>{
  const key=await prepareAudio(context,sha,options);
  assert.ok(key);
  assert.equal(await reuseCompleteRun(context,key,title,20,'legacy'),null);
  for(let i=0;i<3;i++) {
    recordModelAttempt({audio:i===0,search:i===1});
    recordModelUsage(options.model,{inputTokens:1000,cachedInputTokens:250,outputTokens:100});
  }
  context.evidence={pipeline:'legacy',observations:{sections:[{start:0,end:20,instruments:['Piano','Bass']}]}};
  const metrics=buildCacheReport(context);
  const runId=await saveInitialRun({createdBy:context.account,trackName:title,audioDurationSec:20,swarmMode:'legacy',
    initialAiOutput:draft,initialLintReport:lintAnnotation(draft,20),segmentConfidence:[],playbookVersion:1,modelsUsed:{draft:options.model},
    tokenUsage:{inputTokens:3000,cachedInputTokens:750,outputTokens:300},estimatedCostUsd:metrics.generationUsd,
    specialistOutputs:context.evidence.observations,cacheReport:metrics});
  await retainAudioCache(context,key,{text:draft,runId},20);
  return {runId,metrics};
});
const duplicate=await withCacheUsage('Account A','new_audio',async context=>{
  const key=await prepareAudio(context,sha,{...options,filename:'renamed-file.wav'});
  assert.ok(key);
  const result=await reuseCompleteRun(context,key,'renamed-file.wav',20,'legacy');
  assert.equal(splitResearch(result?.text ?? '').research?.fromCache,true);
  assert.equal(splitResearch(result?.text ?? '').annotation,splitResearch(draft).annotation);
  return buildCacheReport(context);
});
assert.equal(duplicate.status,'hit');
assert.equal(duplicate.modelCalls,0);
assert.equal(duplicate.searchRequests,0);
assert.equal(duplicate.audioRequests,0);
assert.equal(duplicate.avoidedUsd,first.metrics.generationUsd);
assert.equal(table('annotation_runs')[1].initial_ai_output,'');
assert.equal(table('annotation_runs')[1].cache_source_run_id,first.runId);
for(const [account,audio,change] of [
  ['Account B',sha,{}], ['Account A',different,{}], ['Account A',sha,{simplified:true}],
  ['Account A',sha,{force:true}], ['Account A',sha,{assignment:'independent-eval'}],
] as const) {
  await withCacheUsage(account,'new_audio',async context=>{
    const key=await prepareAudio(context,audio,{...options,...change});
    assert.equal(key && await reuseCompleteRun(context,key,title,20,'legacy'),null);
  });
}
await withCacheUsage('Account B','section_revision',async context=>{
  await evidenceForRevision(context,first.runId,sha);
  assert.equal(context.evidence,undefined);
});
process.env.MUSIC_CACHE_ALLOW_GROUNDED_REUSE='false';
await withCacheUsage('Account A','new_audio',async context=>{
  const key=await prepareAudio(context,sha,options);
  assert.equal(context.operation,'duplicate_audio');
  assert.equal(key && await reuseCompleteRun(context,key,title,20,'legacy'),null);
  assert.equal(context.evidence?.pipeline,'legacy');
});

let revisions=0;
const refine = (instruction:string, source:string, force=false)=>withCacheUsage('Account A','field_revision',async context=>{
  context.force=force;
  await cacheRevision(context,[source,instruction,options.model],async()=>{
    revisions++;
    return {text:'Revised only one field'};
  },item=>!!item.text);
  return buildCacheReport(context);
});
await refine('Edit the opener',draft);
assert.equal((await refine('Edit the opener',draft)).status,'hit');
await refine('Edit the ending',draft);
await refine('Edit the opener',draft+' Manual correction.');
await refine('Edit the opener',draft,true);
assert.equal(revisions,4);
table('music_cache_entries').filter(row=>row.kind==='revision').forEach(row=>{row.expires_at='2001-01-01T00:00:00Z';});
await refine('Edit the opener',draft);
assert.equal(revisions,5);
offline=true;
assert.equal((await refine('Edit the opener',draft)).status,'unavailable');
offline=false;

const context: CacheContext = {
  account:'Fixture',project:'test',operation:'section_revision',started:Date.now(),settings:null,
  evidence:{pipeline:'legacy',observations:{sections:[{start:0,end:20,instruments:['piano','bass']}]}},
  reused:new Set(),regenerated:new Set(),
};
const scoped=await reviseSelectedMusicFields({context,scope:'sections',source:draft,instructions:'Use more direct prose',
  guidance:'',duration:20,model:'gemini-2.5-flash',filename:title,simplified:false,accurate:false},
  async request=>{
    assert.ok(request.contents[0].parts.every((part:any)=>!part.inlineData));
    return {text:JSON.stringify({sections:[{start:0,description:'The piano and bass sustain their notes through the cutoff.'}]})};
  });
assert.deepEqual(parseAnnotation(scoped).globalMetadata,parseAnnotation(draft).globalMetadata);
assert.equal(parseAnnotation(scoped).sections[0].startTime,parseAnnotation(draft).sections[0].startTime);
assert.match(parseAnnotation(scoped).sections[0].description,/sustain their notes/);

const matrixContext: CacheContext = {...context,operation:'matrix_revision',reused:new Set(),regenerated:new Set()};
const matrix = await reviseSelectedMusicFields({
  context:matrixContext,scope:'matrix',source:draft,instructions:'Refine the existing matrix',guidance:'',
  duration:20,model:'gemini-2.5-flash',filename:title,simplified:false,accurate:false,
},async request=>{
  assert.ok(request.contents[0].parts.every((part:any)=>!part.inlineData));
  const edited = Object.fromEntries(GLOBAL_MATRIX_FIELDS.map(({descriptionKey})=>[descriptionKey,{
    description:descriptionKey==='tempoRhythmGroove' ? 'The piano and bass make a moderate pulse.' : 'The piano and bass are clear.',
    tags:descriptionKey==='tempoRhythmGroove' ? ['Moderate','Pulse'] : ['Piano','Bass'],
  }]));
  return {text:JSON.stringify(edited)};
},async()=>report);
assert.deepEqual(parseAnnotation(matrix).sections,parseAnnotation(draft).sections);
assert.match(parseAnnotation(matrix).globalMetadata.instrumentation,/clear/);
assert.equal(matrixContext.regenerated.has('Global Matrix'),true);

await runUsage.run(emptyRunUsage(), async()=>{
  recordModelAttempt({search:true});
  recordModelUsage('gemini-2.5-flash',{inputTokens:2000,cachedInputTokens:500,outputTokens:100});
  recordModelAttempt({audio:true});
  const usage=buildCacheReport(context);
  assert.equal(usage.uncachedInputTokens,1500);
  assert.equal(usage.cachedInputTokens,500);
  assert.equal(usage.modelCalls,2);
  assert.equal(usage.partialUsage,true);
});
setSupabaseClientForTests(undefined);
console.log('Before/after simulated provider work:',JSON.stringify({first:first.metrics,duplicate}));
console.log('Passed binary identity, renamed duplicates, reference-only history, account and assignment isolation, force fresh, expiry, outage fallback, scoped editing, and cost accounting.');
