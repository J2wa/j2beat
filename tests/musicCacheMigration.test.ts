import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
try {
  // Minimal parent table matches the production cache migration dependency.
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table public.annotation_runs(id uuid primary key, initial_ai_output text not null);
    grant select, insert on public.annotation_runs to service_role;
  `);
  await db.exec(readFileSync(new URL('../supabase/migrations/20261211200210_selective_music_cache.sql', import.meta.url),'utf8'));
  for (const role of ['anon','authenticated']) {
    await db.exec('set role ' + role);
    await assert.rejects(db.query('select * from public.music_cache_entries'), /permission denied/);
    await assert.rejects(db.query("select public.music_cache_stats('prod')"), /permission denied/);
    await db.exec('reset role');
  }
  const id = randomUUID(), lease = randomUUID();
  const key = Buffer.alloc(32, 3);
  await db.query('insert into public.annotation_runs values ($1,$2,null,null)',[id,'Approved annotation fixture']);
  await db.exec('set role service_role');
  const claim = async (account: string,project='prod') => (await db.query<{claimed:boolean}>(
    'select public.claim_music_revision($1,$2,$3,$3,$4,$5) claimed',[project,account,key,'version',lease],
  )).rows[0].claimed;
  const [a,b] = await Promise.all([claim('Account A'),claim('Account A')]);
  assert.equal(Number(a)+Number(b),1);
  assert.equal(await claim('Account B'),true);
  assert.equal(await claim('Account A','preview'),true);
  await db.query(`update public.music_cache_entries set ready=true,lease=null,payload=$1,source_run_id=$2
    where project='prod' and account='Account A'`, [{value:{descriptions:['A revised section.']}},id]);
  assert.equal(await claim('Account A'),false);
  await db.query("select public.record_music_cache_usage('prod','section_revision',$1)",[{hit:0,modelCalls:1,inputTokens:100,cachedInputTokens:20,generationUsd:.0004}]);
  await db.query("select public.record_music_cache_usage('prod','section_revision',$1)",[{hit:1,modelCalls:0,avoidedUsd:.0004}]);
  const [stats] = (await db.query<{stats:any}>("select public.music_cache_stats('prod') stats")).rows;
  assert.equal(stats.stats.items,1);
  assert.equal(stats.stats.activity[0].requests,2);
  assert.equal(stats.stats.activity[0].attempts,1);
  assert.equal(stats.stats.activity[0].hits,1);
  assert.ok(stats.stats.relationBytes > stats.stats.liveRowBytes);
  await db.query("update public.music_cache_entries set created_at=now()-interval '10 days' where project='prod' and account='Account A'");
  await db.query("select public.shorten_music_cache_retention('prod','revision',2)");
  const expired = await db.query<{count:number}>("select public.clean_music_cache('prod',null,true) count");
  assert.equal(expired.rows[0].count,1);
  assert.equal(await claim('Account A'),true);
  await db.query("update public.music_cache_entries set ready=true where project='prod'");
  await db.query("select public.clean_music_cache('prod',$1,false)",[{revision:'new-version'}]);
  assert.equal((await db.query("select 1 from public.music_cache_entries where project='prod'")).rows.length,0);
  assert.equal((await db.query("select 1 from public.music_cache_entries where project='preview'")).rows.length,1);

  // Estimate-heavy metadata, three synthetic track sizes, actual Postgres row sizes.
  const sizes = [];
  for (const [label,segments] of [['short',8],['typical',22],['detailed',65]] as const) {
    const observations = Array.from({length:segments},(_,index)=>({
      start:index*25,end:(index+1)*25,id:randomUUID(),
      instruments:['piano','drums','bass'],description:'Piano repeats clipped upper chords against a steady bass line. '.repeat(5),
    }));
    const payload = {pipeline:'swarm',observations:{structure:{sections:observations},instruments:observations}};
    const fixture = await db.query<{live:number;bytes:number}>(`insert into public.music_cache_entries as entry
      (project,account,cache_key,kind,version,payload,expires_at)
      values('measurement',$1,$2,'evidence','v1',$3,now()+interval '90 days')
      returning pg_column_size(entry) as live, bytes`,[label,Buffer.alloc(32,segments),payload]);
    const row = fixture.rows[0];
    assert.ok(row.live > 0 && row.bytes < 200_000);
    sizes.push({label,liveRowBytes:row.live,budgetedBytes:row.bytes});
  }
  console.log('Synthetic track metadata, Postgres storage:',JSON.stringify(sizes));
  await db.query("insert into public.music_cache_config(project,budget_bytes) values('measurement',1000000)");
  await db.query(`insert into public.music_cache_entries(project,account,cache_key,kind,version,payload,expires_at)
    select 'measurement','bulk',decode(lpad(n::text,64,'0'),'hex'),'revision','v1',
      jsonb_build_object('text',repeat('s',75000)),now()+interval '1 day' from generate_series(1,17) n`);
  await db.query("select public.clean_music_cache('measurement')");
  const budget = await db.query<{used:number}>("select coalesce(sum(bytes),0)::int used from public.music_cache_entries where project='measurement'");
  assert.ok(budget.rows[0].used < 950_000);
  assert.equal((await db.query('select initial_ai_output from public.annotation_runs')).rows.length,1);
  console.log('Passed migration, RLS/grants, lease concurrency, retention, obsolete version cleanup, storage budget and permanent history protection.');
} finally {
  await db.close();
}
