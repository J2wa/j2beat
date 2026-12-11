import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { defaultExportOptions } from '../shared/annotationExport';

const db = new PGlite();
const migration = (filename: string) => readFileSync(new URL('../supabase/migrations/' + filename, import.meta.url),'utf8');
const one = async <T>(query: string, params: unknown[] = []) => (await db.query<T>(query,params)).rows[0];
const scope = 'production-fixture';
const filtered = defaultExportOptions;
const all = { ...filtered, selection:{kind:'all'} };
const getPreview = async (options: object, page=0, account: string | null=null, includeLegacy=true) => (await one<{data:any}>(
  'select public.music_export_preview($1,$2,$3,$4,$5) data',[scope,includeLegacy,account,options,page * 40],
)).data;
const create = async (options: object, account='Admin',admin=true) => (await one<{id:string}>(
  'select public.music_export_create($1,true,$2,$3,$4) id',[scope,account,admin,options],
)).id;
try {
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  // The initial tables are tested with real PostgreSQL SQL, replacing only the optional vector column type.
  const base = migration('001_swarm_learning.sql').split('-- Vector similarity search')[0]
    .replace(/CREATE EXTENSION IF NOT EXISTS vector;/,'').replace(/embedding vector\(768\)/,'embedding float[]')
    .replace(/^CREATE INDEX.*hnsw.*$/m,'');
  await db.exec(base);
  await db.exec('grant select, insert, update on annotation_runs,final_annotations to service_role');
  await db.exec(migration('20261211200210_selective_music_cache.sql'));
  await db.exec(migration('20261211204000_batch_annotation_export.sql'));
  for (const role of ['anon','authenticated']) {
    await db.exec(`set role ${role}`);
    await assert.rejects(db.query('select * from public.music_export_jobs'),/permission denied/);
    await assert.rejects(db.query('select * from public.music_export_versions'),/permission denied/);
    await assert.rejects(db.query('select public.music_export_preview($1,true,null,$2,0)',[scope,all]),/permission denied/);
    await db.exec('reset role');
  }
  const original = randomUUID(), duplicate = randomUUID(), manual = randomUUID(), other = randomUUID();
  const run = randomUUID(), identicalRun = randomUUID(), draft = randomUUID();
  await db.query(`insert into annotation_runs(id,created_by,track_name,initial_ai_output,export_scope,audio_sha256,original_filename,swarm_mode,models_used,token_usage,estimated_cost_usd)
    values ($1,'Owner','Singing 雪.mp3','obsolete AI text',$4,repeat('a',64),'Singing 雪.mp3','b1','{"stage":"flash"}','{"inputTokens":5}',0.13),
           ($2,'Another','Singing 雪.mp3','another draft',$4,repeat('a',64),'Singing 雪.mp3','b1',null,null,0),
           ($3,'Owner','Draft only','never finalized',$4,null,null,'a1',null,null,0)`,[run,identicalRun,draft,scope]);
  const goldContent = 'Finalized by hand — béli 雪\nWith an accepted vocal edit';
  await db.query(`insert into final_annotations(id,run_id,finalized_by,track_name,created_at,final_output,parsed_sections,parsed_global,genre_tags,audio_duration_sec,export_scope,is_gold)
    values ($1,$5,'Owner','Singing','2026-12-02T00:00:00Z',$7,'[{"description":"Accepted revision"}]',
          '{"songTitle":"Singing 雪","songBy":"The Artist","songLanguage":"Tagalog","vocal":"Female vocals"}',array['Rock'],150,$8,true),
      ($2,$6,'Another','Singing','2026-12-03T00:00:00Z','Different valid annotation','[]','{}','{}',150,$8,false),
      ($3,null,'Owner','Standalone manual','2026-12-01T00:00:00Z','Typed manual annotation','[]','{}','{}',120,null,false),
      ($4,null,'Owner','Different project','2026-12-01T00:00:00Z','In another project','[]','{}','{}',200,'another-project',false)`,
    [original,duplicate,manual,other,run,identicalRun,goldContent,scope]);
  assert.equal((await getPreview(all)).count,3);
  assert.equal((await getPreview(all,0,'Owner')).count,2);
  assert.equal((await getPreview(all,0,'Owner',false)).count,1);
  assert.equal((await getPreview({...all,duplicate:'one'})).rows[0].id,original);
  assert.equal((await getPreview({...all,duplicate:'latest'})).rows[0].id,duplicate);
  const combined = { ...filtered, filters:{ title:'雪', artist:'the artist', filename:'.mp3', from:'2026-12-02T00:00:00.000Z',
    through:'2026-12-03T00:00:00.000Z', model:'flash', genre:'rock', language:'Tagalog', modes:['b1'],accounts:['Owner'],goldOnly:true } };
  assert.equal((await getPreview(combined)).count,1);
  await assert.rejects(create({ ...filtered, selection:{kind:'ids',ids:[`${original}:1`,`${duplicate}:1`]} },'Owner',false),/unavailable/);
  const job = await create({...filtered,selection:{kind:'ids',ids:[`${original}:1`,`${manual}:1`]}},'Owner',false);
  await db.exec('set role service_role');
  await db.query('update music_export_jobs set stage=\'retrieving\' where id=$1',[job]);
  const fetchBatch = (name='Owner', admin=false) => db.query<{ordinal:number; record:any}>(
    'select * from public.music_export_batch($1,true,$2,$3,$4,0)',[scope,name,admin,job]);
  await db.query("update final_annotations set final_output='New authoritative edit' where id=$1",[original]);
  await db.query('update final_annotations set is_gold=false,updated_at=clock_timestamp() where id=$1',[original]);
  const snapshot = (await fetchBatch()).rows;
  assert.deepEqual(snapshot.map(item=>item.ordinal),[1,2]);
  assert.equal(snapshot[0].record.final_output,goldContent);
  assert.equal(snapshot[1].record.final_output,'Typed manual annotation');
  assert.equal((await fetchBatch('Another')).rows.length,0);
  assert.equal((await fetchBatch('Owner',true)).rows.length,0);
  assert.equal((await getPreview({...all,historical:true})).count,4);
  assert.equal((await getPreview(all)).rows[0].version,2);
  const unexported = { ...filtered,filters:{status:'unexported'} };
  await db.query("update music_export_jobs set stage='failed' where id=$1",[job]);
  assert.equal((await getPreview(unexported)).count,3);
  await db.query("update music_export_jobs set stage='ready' where id=$1",[job]);
  assert.equal((await getPreview(unexported)).count,2);
  const stats = (await one<{stats:any}>('select public.music_export_stats($1,true) stats',[scope])).stats;
  assert.equal(stats.duplicateGroups,1);
  assert.equal(stats.withoutHash,1);
  assert.equal(stats.exported,1);
  await db.query(`insert into final_annotations(finalized_by,track_name,final_output,parsed_sections,parsed_global,export_scope)
    select 'Owner','Bulk '||n,'中文 Ñ signed edit','[]','{}',$1 from generate_series(1,1250) n`,[scope]);
  const bulk = await create(all);
  const bulkAccess = [scope,'Admin',true,bulk];
  await db.query("update music_export_jobs set stage='retrieving' where id=$1",[bulk]);
  const ids = new Set<string>();
  let previous = 0;
  while (previous < 1253) {
    const {rows} = await db.query<{ordinal:number;record:any}>('select * from music_export_batch($1,true,$2,$3,$4,$5)',[...bulkAccess,previous]);
    assert.ok(rows.length);
    for (const entry of rows) {
      assert.equal(entry.ordinal,++previous);
      ids.add(entry.record.id);
    }
  }
  assert.equal(ids.size,1253);
  assert.equal((await getPreview(all,30)).rows.length,40);
  assert.equal((await getPreview(all,31)).rows.length,13);
  console.log('Verified migration, authorization and scoped snapshot stability across 1,253 finalized annotations.');
} finally { await db.close(); }
