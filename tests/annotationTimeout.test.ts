import assert from 'node:assert/strict';
import annotate from '../api/annotate.ts';
import { sessionCookie } from '../server/auth.ts';
import { getStoredPendingAnnotation } from '../server/annotationDraft.ts';
import { splitResearch } from '../shared/research.ts';
import { setSupabaseClientForTests } from '../server/supabase.ts';

// Exercise session checking, the production SDK, pipeline, NDJSON events and
// draft storage, stopping at an in-memory HTTP transport rather than billing AI.
delete process.env.VERCEL;
delete process.env.BLOB_READ_WRITE_TOKEN;
delete process.env.OPENROUTER_API_KEY;
process.env.USER_PASSWORD = 'test-password';
process.env.GEMINI_API_KEY = 'test-key';
process.env.GEMINI_PAID_API_KEY = 'test-paid';
setSupabaseClientForTests(null);
const account = 'Timeout fixture';
const headers = {cookie:sessionCookie(account).split(';')[0],host:'localhost',accept:'application/x-ndjson'};
const originalClock = Date.now;
const originalFetch = globalThis.fetch;
let now = originalClock();
const stream = async () => {
  const events: any[] = [];
  const response = {
    setHeader() {}, flushHeaders() {}, write(line: string) { events.push(JSON.parse(line)); },
    end() {}, status(status: number) { throw Error('Unexpected status ' + status); },
  };
  await annotate({method:'POST',headers,body:{
    action:'swarm-annotate',swarmMode:'b1',audioDuration:30,
    audio:{data:'YQ==',type:'audio/wav'},songHint:'Test track.wav',
  }},response);
  return events;
};
function result(data: unknown) {
  return Response.json({candidates:[{finishReason:'STOP',content:{role:'model',parts:[{text:JSON.stringify(data)}]}}]});
}
try {
  Date.now = () => now;
  let listens = 0;
  globalThis.fetch = async () => {
    now += ++listens === 1 ? 110000 : 40000;
    return Response.json({error:{code:504,message:'test timeout'}},{status:504});
  };
  const failed = await stream();
  assert.equal(listens,2);
  assert.equal(failed.at(-1).code,'AI_TIMEOUT');
  assert.match(failed.at(-1).error,/Full-track listening timed out after 150s/);
  assert.equal(await getStoredPendingAnnotation(account),null);

  // A request with no draft must release its account lock. Only the failed
  // repair is retried, and the validated initial timeline remains recoverable.
  let writers = 0;
  listens = 0;
  globalThis.fetch = async (_url,init) => {
    const req = JSON.parse(String(init?.body));
    if (req.tools) return Response.json({candidates:[]});
    if (req.model?.includes('neon') || String(_url).includes('neon')) {
      listens++;
      return result({overview:'Piano',sections:[{start:0,end:30,label:'outro',observations:'Quiet piano fades.'}]});
    }
    if (++writers === 1) return result({sections:[
      {startTime:'0:00',type:'outro',description:'Quiet piano fades.',instruments:'Piano',vibe:'Calm'},
    ]});
    now += writers === 2 ? 105000 : 40000;
    return Response.json({error:{code:504,message:'test timeout'}},{status:504});
  };
  const recovered = await stream();
  const draft = recovered.at(-1);
  assert.equal(listens,1);
  assert.equal(writers,3);
  assert.equal(draft.incomplete,true);
  assert.ok(draft.draftId);
  assert.match(draft.recoveryReason,/Annotation repair timed out after 145s/);
  assert.match(draft.text,/Quiet piano fades/);
  assert.equal(splitResearch(draft.text).audioQaIncomplete,true);
  assert.equal(recovered.find(e=>e.preview)?.preview,draft.text);
  assert.equal((await getStoredPendingAnnotation(account))?.text,draft.text);
  console.log('Passed streamed timeout, account release, targeted retry and stored draft recovery.');
} finally {
  Date.now = originalClock;
  globalThis.fetch = originalFetch;
  setSupabaseClientForTests(undefined);
}
