import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultExportOptions, exportFields, exportFormats, type ExportFormat } from '../shared/annotationExport';
import handler from '../api/runs';
import { session, sessionCookie } from '../server/auth';
import { exportPasswordVersion } from '../server/exportIdentity';
import { writeAnnotationExport } from '../server/exportFiles';
import { parseExportOptions } from '../server/exportJobs';
import { projectExportRecord, type AnnotationExportRecord } from '../server/exportRecords';
import { attachResearch } from '../shared/research';

const temp = await mkdtemp(join(tmpdir(),'aces-export-test-'));
const now = '2026-12-12T01:00:00Z';
const prose = 'Manual edits — 雪, “quoted text”\n\n\tSecond line with á and ñ. 🐈\n' + '音𐐷'.repeat(34_000) + '\n';
const report = { status:'grounded' as const, message:'Verified', summary:'Sourced Unicode 中文', sources:[
  {id:1,url:'https://example.com/source',title:'Published record'}, {id:2,url:'https://example.com/?token=secret',title:'Unsafe'},
], queries:['internal query'], searchEntryPoint:'internal widget', researchedAt:now };
const row: AnnotationExportRecord = {
  id:'c15005aa-52b1-4035-92a7-15c093005ced', version:1, finalized_at:now, created_at:now, updated_at:now,
  final_output:prose + attachResearch('placeholder',report).slice('placeholder'.length),
  title:'雪, Song', artist:'Test artist', track_name:'Singing', original_filename:'../雪.mp3', audio_duration_sec:15,
  account:'private-annotator', project:'ACES Music', language:'Tagalog', finalized_by:'private-finalizer', mode:'b1',
  parsed_global:{ vocal:'Female vocals with ad-libs', vocalTags:'female vocals, breathy', custom:'unmapped' },
  parsed_sections:[{startTime:'0:00',type:'Outro',description:'Edited and accepted',instruments:'Piano',temp:123}],
  genre_tags:['pop'], instrument_tags:['piano'], is_vocal:true, is_gold:true, is_eval_holdout:false, edit_distance_ratio:0.01,
  acoustic_fingerprint:{spectrum:{low:.4}}, models_used:{draft:'gemini'}, token_usage:{inputTokens:123}, estimated_cost_usd:0.5,
};
const runId = '06b75a91-02e0-4784-8981-ccf3736909d2';
const rows = [row,{...row,id:runId,version:2}];
const sequence = async function* (data: AnnotationExportRecord[]) { yield* data; };
function unzip(path: string, member?: string) {
  const command = 'print("\\n".join(z.namelist()))';
  const result = spawnSync('python3',['-c',`import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); ${member ? 'sys.stdout.buffer.write(z.read(sys.argv[2]))' : command}`,
    path,...(member ? [member] : [])],{encoding:'utf8',maxBuffer:16*1024*1024});
  assert.equal(result.status,0,result.stderr);
  return result.stdout;
}
const originalFetch = globalThis.fetch;
let outsideRequests = 0;
globalThis.fetch = async () => { outsideRequests++; throw new Error('Export unexpectedly accessed the network.'); };
try {
  const client = parseExportOptions({...defaultExportOptions, fields:exportFields});
  const projected = projectExportRecord(row, client, true);
  assert.equal(projected.final_output,prose);
  assert.deepEqual(projected.research?.sources,[report.sources[0]]);
  assert.equal(projectExportRecord(row,client,false).research,null);
  const clientJson = JSON.stringify(projected);
  assert.doesNotMatch(clientJson,/private-annotator|private-finalizer|gemini|internal widget|internal query|token_usage|estimated_cost_usd/);
  assert.throws(() => parseExportOptions({...client,group:'account'}),/annotator/);
  assert.throws(() => parseExportOptions({...client,filters:{from:'2026-12-16T00:00:00Z'}}),/date/);
  assert.throws(() => parseExportOptions({...client,selection:{kind:'ids',ids:['nope']}}),/selection/);
  const dirs = new Map<ExportFormat,string>();
  for (const format of exportFormats) {
    const options = parseExportOptions({ ...defaultExportOptions,preset:'internal',format,
      group:format.startsWith('zip-') ? 'account' : 'none' });
    const folder = await mkdtemp(join(temp,format));
    const progress: string[] = [];
    const output = await writeAnnotationExport(folder,options,sequence(rows),now,async stage => {progress.push(stage);},true);
    assert.equal(output.count,2);
    assert.ok(output.size > 0);
    assert.equal(progress[0],'generating');
    dirs.set(format,output.path);
  }
  const json = JSON.parse(await readFile(dirs.get('json')!,'utf8'));
  assert.equal(json[0].final_output,prose);
  assert.equal(json[0].parsed_global.custom,'unmapped');
  assert.equal(json[0].parsed_sections[0].temp,123);
  assert.equal(json[0].research.sources.length,1);
  assert.equal(json[0].estimated_cost_usd,0.5);
  assert.deepEqual((await readFile(dirs.get('jsonl')!,'utf8')).trimEnd().split('\n').map(line=>JSON.parse(line)),json);
  assert.ok((await readFile(dirs.get('txt')!,'utf8')).includes(prose));
  for (const format of ['zip-json','zip-txt'] as const) {
    const path = dirs.get(format)!;
    const members = unzip(path).trim().split('\n');
    assert.equal(members.length,3);
    assert.match(members[1],new RegExp(runId));
    assert.ok(members.every(member => !member.includes('../')));
    const manifest = unzip(path,members[2]);
    assert.match(manifest,/\uFEFF"Annotation ID"/);
    assert.ok(manifest.includes(members[0]) && manifest.includes(members[1]));
    const annotation = unzip(path,members[0]);
    if (format === 'zip-json') assert.equal(JSON.parse(annotation).final_output,prose);
    else assert.ok(annotation.startsWith(prose));
  }
  const csv = dirs.get('csv')!;
  assert.match(unzip(csv,'song_metadata.csv'),/"雪, Song"/);
  assert.ok(unzip(csv,'complete_annotations.csv').includes(prose.replaceAll('"','""')));
  assert.match(unzip(csv,'section_descriptions.csv'),/Edited and accepted/);
  const workbook = unzip(dirs.get('xlsx')!,'xl/workbook.xml');
  assert.deepEqual(Array.from(workbook.matchAll(/<sheet name="([^"]+)"/g),match=>match[1]),[
    'Song Metadata','Global Matrix','Section Descriptions','Complete Annotations','Research and Sources','Export Summary',
  ]);
  const decoded = spawnSync('python3', ['-c', `
from zipfile import ZipFile
from xml.etree import ElementTree as ET
import sys
with ZipFile(sys.argv[1]) as archive:
    rows = ET.fromstring(archive.read('xl/worksheets/sheet4.xml')).findall('.//{*}row')
    pieces = [row[3].find('.//{*}t').text for row in rows[1:] if row[0].find('.//{*}t').text == sys.argv[2]]
    assert len(pieces) > 1
    sys.stdout.write(''.join(pieces))
`,dirs.get('xlsx')!,row.id],{encoding:'utf8'});
  assert.equal(decoded.status,0,decoded.stderr);
  assert.equal(decoded.stdout,prose);
  assert.match(unzip(dirs.get('xlsx')!,'xl/worksheets/sheet3.xml'),/<v>15<\/v>/);

  const count = 2500;
  async function* large() {
    for (let index = 0; index < count; index++) yield { ...row, id:String(index), final_output:prose.slice(0,10000) };
  }
  const largeDirectory = await mkdtemp(join(temp,'large'));
  const started = Date.now();
  const before = process.memoryUsage().rss;
  const largeExport = await writeAnnotationExport(largeDirectory,client,large(),now,async () => {},false);
  assert.equal(largeExport.count,count);
  assert.ok(largeExport.size < 180*1024*1024);
  assert.equal(outsideRequests,0);
  console.log('Verified all 7 export variants. ZIP benchmark:',JSON.stringify({count,bytes:largeExport.size,
    milliseconds:Date.now()-started,rssIncreaseMb:Math.round((process.memoryUsage().rss-before)/(1024**2))}));

  process.env.USER_PASSWORD = 'test-shared';
  process.env.ADMIN_PASSWORD = 'test-admin';
  process.env.MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES = JSON.stringify({Owner:createHash('sha256').update('owner-specific').digest('hex')});
  const cookies = (name:string,password?:string) => ({ headers:{cookie:sessionCookie(name,undefined,'user',password && exportPasswordVersion(name,password)).split(';')[0]}});
  assert.equal(session(cookies('Owner')),null);
  assert.equal(session(cookies('Owner','owner-specific'))?.exportVerified,true);
  assert.equal(session(cookies('Unverified'))?.exportVerified,undefined);
  const fakeResponse = { code:0, setHeader() {}, status(code:number) {this.code=code;return this;}, json() {} };
  await handler({ ...cookies('Unverified'), query: { view: 'exports' } },fakeResponse);
  assert.equal(fakeResponse.code,403);
  assert.equal((await readdir(largeDirectory)).length,2);
} finally {
  globalThis.fetch = originalFetch;
  await rm(temp,{recursive:true,force:true});
}
