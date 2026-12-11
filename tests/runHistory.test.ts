import assert from 'node:assert/strict';
import handler from '../api/runs.ts';
import { sessionCookie } from '../server/auth.ts';
import { setSupabaseClientForTests } from '../server/supabase.ts';
import { emptyRunUsage, recordModelUsage, runUsage } from '../server/runUsage.ts';

process.env.USER_PASSWORD = 'local-test';
process.env.ADMIN_PASSWORD = 'admin-local-test';
const mark = '2026-12-11T01:02:03.123456+00:00';
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const runs = Array.from({length: 44}, (_, n) => ({
  id:id(n), created_at:mark, created_by:n % 2 ? 'Account A' : 'Account B', track_name:'Song '+n,
  swarm_mode:'a1', estimated_cost_usd:n === 1 ? 0 : '0.012345', token_usage:null, status:'draft', final_annotations:null,
}));
const finals = [{id:id(70),created_at:mark,finalized_by:'Account A',track_name:'Older song',run_id:null},
  {id:id(67),created_at:mark,finalized_by:'Account A',track_name:'Linked final',run_id:id(13)}];
function dbQuery(table: string) {
  let rows: Record<string,any>[] = [...(table === 'annotation_runs' ? runs : finals)];
  return {
    select(){return this;}, order(){return this;},
    eq(k:string,v:unknown){rows=rows.filter(r=>r[k]===v);return this;},
    is(k:string,v:unknown){return this.eq(k,v);},
    or(filter:string){const end=filter.match(/id\.lt\.([\da-f-]+)\)/i)![1];rows=rows.filter(r=>r.id<end);return this;},
    limit(n:number){return Promise.resolve({data:rows.sort((a,b)=>b.id.localeCompare(a.id)).slice(0,n),error:null});},
  };
}
setSupabaseClientForTests({from: dbQuery} as any);
async function get(role: 'admin' | 'user', query:Record<string,string> = {}) {
  const cookie = sessionCookie('Account A',undefined,role).split(';')[0];
  const res:any = {setHeader(){},status(n:number){this.code=n;return this;},json(body:any){this.body=body;return this;}};
  await handler({method:'GET',headers:{cookie},query:{view:'history',...query}},res);
  return res;
}
try {
  const own = await get('user');
  assert.equal(own.code,200);
  assert.equal(own.body.rows.length,23);
  assert.equal(own.body.rows[0].account,null);
  assert.equal(own.body.rows[0].finalizedBy,'Account A');
  assert.equal(own.body.rows[0].estimatedCostUsd,null);
  assert.equal(own.body.rows.find((r:any)=>r.id===id(1)).estimatedCostUsd,null);
  assert.equal(own.body.rows.find((r:any)=>r.id===id(3)).estimatedCostUsd,0.012345);
  assert.equal((await get('user',{account:'Account B'})).code,403);
  assert.equal((await get('admin',{account:'Account B'})).body.rows.length,22);
  const first=(await get('admin')).body;
  assert.equal(first.rows.length,40);
  const second=(await get('admin',{cursor:first.next})).body;
  assert.equal(new Set([...first.rows,...second.rows].map(r=>r.id)).size,45);
  assert.equal(second.next,null);
  assert.equal((await get('admin',{cursor:'invalid'})).code,400);
  const collectors = await Promise.all([0.001,0.027].map(async cost => {
    const usage=emptyRunUsage();
    await runUsage.run(usage,async()=>{await Promise.resolve();recordModelUsage('test', {inputTokens:125,cachedInputTokens:0,outputTokens:10},cost);recordModelUsage('no-meter');});
    return usage;
  }));
  assert.deepEqual(collectors.map(r=>[r.cost,r.tokens.inputTokens,r.partial]),[[0.001,125,true],[0.027,125,true]]);
} finally {setSupabaseClientForTests(undefined);}
console.log('Passed account-scoped history, admin filtering, legacy attribution, pagination and isolated cost collection.');
