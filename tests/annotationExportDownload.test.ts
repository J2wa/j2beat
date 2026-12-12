import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import type { SupabaseClient } from '@supabase/supabase-js';
import handler from '../api/runs';
import { sessionCookie } from '../server/auth';
import { setSupabaseClientForTests } from '../server/supabase';
import { defaultExportOptions } from '../shared/annotationExport';

process.env.ADMIN_PASSWORD = 'download-test-admin';
const finalText = 'x'.repeat(140_000);
const id = randomUUID(), rowId = randomUUID(), failId = randomUUID();
const now = new Date().toISOString();
const before = (await readdir(tmpdir())).filter(file => file.startsWith('aces-annotation-export-'));
const job = (id:string) => ({ id, requested_by:'Admin', requested_as_admin:true, created_at:now, options:{...defaultExportOptions,format:'jsonl'},
  annotation_count:45, processed:0, stage:'preparing', file_size:null, downloaded_at:null, error:null });
const jobs = new Map<string, ReturnType<typeof job>>([[id,job(id)],[failId,job(failId)]]);
const fakeDb = {
  from() {
    const filter: Record<string, unknown> = {};
    let values = null;
    function run() {
      const found = jobs.get(String(filter.id));
      if (!found || filter.requested_by !== found.requested_by || filter.requested_as_admin !== true || (filter.stage && filter.stage !== found.stage)) return { data:null,error:null };
      if (values) Object.assign(found,values);
      return {data:{...found},error:null};
    }
    const q = { eq(key:string,value:unknown) { filter[key] = value; return q; }, select() {return q;},
      update(patch:object) {values=patch;return q;}, maybeSingle:async () => run(),
      then(resolve:(value:ReturnType<typeof run>) => void) {resolve(run());} };
    return q;
  },
  rpc(_name:string,args:{p_job:string;p_after:number}) {
    return { async abortSignal() {
      if (args.p_job === failId && args.p_after) return { data:[],error:null };
      const ordinal = args.p_after;
      return { data:Array.from({length:Math.min(25,45-ordinal)},(_,index) => ({ ordinal:ordinal+index+1,
        record:{ id:rowId, version:1, finalized_at:now, title:'Snow 雪', final_output:finalText, parsed_sections:[], parsed_global:{} } })),error:null };
    } };
  },
};
setSupabaseClientForTests(fakeDb as unknown as SupabaseClient);
const server = createServer((req, res) => {
  const query = Object.fromEntries(new URL(req.url!,'http://localhost').searchParams);
  const response = Object.assign(res,{status(code:number) { res.statusCode=code; return response; },json(value:unknown) {
    res.setHeader('Content-Type','application/json'); res.end(JSON.stringify(value));
  }});
  void handler(Object.assign(req,{query}),response);
});
server.listen(0,'127.0.0.1');
await once(server,'listening');
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/runs?view=exports&action=download&id=`;
const headers = (name:string) => ({cookie:sessionCookie(name,undefined,'admin').split(';')[0]});
try {
  assert.equal((await fetch(base+id,{headers:headers('Different admin')})).status,404);
  const response = await fetch(base+id,{headers:headers('Admin')});
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-disposition') ?? '',/attachment.*jsonl/);
  const body = await response.text();
  assert.ok(Buffer.byteLength(body) > 6_000_000);
  const rows = body.trimEnd().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows.length,45);
  assert.ok(rows.every(row=>row.final_output === finalText));
  assert.equal(jobs.get(id)?.stage,'ready');
  assert.equal((await fetch(base+id,{headers:headers('Admin')})).status,409);
  const failed = await fetch(base+failId,{headers:headers('Admin')});
  assert.equal(failed.status,503);
  assert.equal(jobs.get(failId)?.stage,'failed');
  assert.equal(jobs.get(failId)?.downloaded_at,null);
  for (let attempt=0; attempt<25; attempt++) {
    const after = (await readdir(tmpdir())).filter(file=>file.startsWith('aces-annotation-export-'));
    if (after.length === before.length) break;
    if (attempt===24) assert.deepEqual(after,before);
    await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.ok(jobs.get(id)?.downloaded_at);
  console.log('Verified authorized HTTP streaming above 6 MB, cross-session denial, failed snapshots, successful transfer tracking, and cleanup.');
} finally {
  server.closeAllConnections();
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  setSupabaseClientForTests(undefined);
}
