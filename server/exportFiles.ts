import { once } from 'node:events';
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { ZipArchive } from 'archiver';
import type { ExportOptions, ExportStage } from '../shared/annotationExport.js';
import { workbookParts, worksheetEnd, worksheetRow, worksheetStart } from './exportWorkbook.js';
import { matrixCells, matrixColumns, projectExportRecord, sectionCells, type AnnotationExportRecord, type ExportRecord } from './exportRecords.js';

export const archiveMaxBytes = 180 * 1024 * 1024;
const cellLimit = 16000;
const tables = {
  metadata: ['Song Metadata', ['Duration (seconds)', 'Artist', 'Original filename', 'Mode', 'Finalized at',
    'Annotator', 'Finalized by', 'Project', 'Language', 'Models used', 'Estimated API cost (USD)',
    'Token usage', 'Acoustic fingerprint', 'Gold', 'Evaluation holdout', 'Has vocals', 'Edit distance ratio']],
  matrix: ['Global Matrix', [...matrixColumns, 'Other stored fields', 'Genre tags', 'Instrument tags']],
  sections: ['Section Descriptions', ['Section number', 'Start timestamp', 'End timestamp', 'Section label',
    'Description', 'Instruments', 'Vibe tags', 'Melody', 'Uncertain', 'Other stored fields']],
  annotations: ['Complete Annotations', ['Complete finalized annotation text']],
  research: ['Research and Sources', ['Verified research', 'Source URLs', 'Citation details', 'Research status', 'Lyrical theme', 'Researched at']],
  summary: ['Export Summary', ['Measure', 'Value']],
} satisfies Record<string, [string, string[]]>;
type TableName = keyof typeof tables;
type WriteCells = (table: TableName, identity: string[], values: unknown[]) => Promise<void>;

function normalizedCell(value: unknown): string | number | boolean {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  return JSON.stringify(value);
}

function csvLine(values: unknown[]) {
  return values.map(value => {
    const string = String(normalizedCell(value));
    // Treat formula-like text as literal when a CSV is opened by a spreadsheet.
    const safe = typeof value === 'string' && /^[\s\u0000-\u001f]*[=+\-@]/u.test(string) ? "'" + string : string;
    return '"' + safe.replaceAll('"', '""') + '"';
  }).join(',') + '\r\n';
}

function excelParts(value: string) {
  const parts: string[] = [];
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + cellLimit);
    if (end < value.length && /[\uD800-\uDBFF]/.test(value.charAt(end - 1))) end--;
    parts.push(value.slice(offset, end));
    offset = end;
  }
  return parts;
}

const identityHeaders = ['Annotation ID','Song title','Finalized version'];

function fileComponent(value: string) {
  const clean = value.normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, '_').replace(/^[. ]+|[. ]+$/g, '');
  const cropped = Array.from(clean).slice(0, 100).join('');
  return !cropped ? 'Unrecorded' : /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cropped) ? `_${cropped}` : cropped;
}

async function write(dest: WriteStream, content: string) {
  if (!dest.write(content)) await once(dest, 'drain');
}

function close(dest: WriteStream) {
  dest.end();
  return finished(dest);
}

function textEntry(record: ExportRecord) {
  const { final_output: text, ...details } = record;
  return (text === undefined ? '' : text + '\n\n') + (Object.keys(details).length > 2 ? JSON.stringify(details, null, 2) : text === undefined ? JSON.stringify(details) : '');
}

async function structuredRows(writeCells: WriteCells, row: AnnotationExportRecord, record: ExportRecord) {
  const identity = [row.id, row.title, String(row.version)];
  await writeCells('metadata', identity, [record.audio_duration_sec, record.artist, record.original_filename, record.swarm_mode,
    record.finalized_at, record.created_by, record.finalized_by, record.project, record.language, record.models_used,
    record.estimated_cost_usd, record.token_usage, record.acoustic_fingerprint, record.is_gold, record.is_eval_holdout,
    record.is_vocal, record.edit_distance_ratio]);
  if (record.parsed_global || record.genre_tags || record.instrument_tags) await writeCells('matrix', identity, matrixCells(record));
  for (const section of sectionCells(record, row.audio_duration_sec)) await writeCells('sections', identity, section);
  if (record.final_output !== undefined) await writeCells('annotations', identity, [record.final_output]);
  if (record.research) await writeCells('research', identity, ['summary' in record.research ? record.research.summary : null,
    record.research.sources.map(source => source.url).join('\n'), record.research.sources, record.research.status,
    'lyricalTheme' in record.research ? record.research.lyricalTheme : null, 'researchedAt' in record.research ? record.research.researchedAt : null]);
}

const extensions = { 'zip-txt': 'zip', 'zip-json': 'zip', csv: 'zip', xlsx: 'xlsx', json: 'json', jsonl: 'jsonl', txt: 'txt' };
export const fileTypes = {
  zip: 'application/zip', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  json: 'application/json', jsonl: 'application/x-ndjson', txt: 'text/plain; charset=utf-8',
};

export async function writeAnnotationExport(directory: string, options: ExportOptions, records: AsyncIterable<AnnotationExportRecord>,
  createdAt: string, progress: (stage: ExportStage) => Promise<void>, allowVerifiedResearch: boolean) {
  const extension = extensions[options.format];
  const filename = `ACES_Music_Finalized_${createdAt.slice(0,10)}.${extension}`;
  const path = join(directory, filename);
  const output = createWriteStream(path, { mode: 0o600 });
  const streams = [output];
  const outputDone = finished(output);
  void outputDone.catch(() => {});
  const workbookOutput = extension === 'xlsx';
  const zip = extension === 'zip' || workbookOutput ? new ZipArchive({ zlib:{ level:4 }, forceLocalTime:false }) : null;
  const appendZip = async (value: string | ReturnType<typeof createReadStream>, name: string) => {
    const entry = once(zip!, 'entry');
    zip!.append(value, { name });
    await entry;
  };
  if (zip) {
    zip.on('warning', error => zip.destroy(error));
    zip.on('error', error => output.destroy(error));
    output.on('error', error => zip.destroy(error));
    zip.pipe(output);
  }
  const structuredFiles = new Map<TableName, { path: string; stream: WriteStream }>();
  const worksheets = new Map<TableName, { name:string; path:string; stream:WriteStream; rows:number }[]>();
  const usedNames = new Set<string>();
  const contributors = new Set<string>();
  const has = (field: ExportOptions['fields'][number]) => options.fields.includes(field);
  let duration = 0, cost = 0, costsRecorded = 0, count = 0, sourceBytes = 0;
  let firstDate: string, lastDate: string;
  let manifest: WriteStream | undefined;
  const isPerSongZip = options.format === 'zip-txt' || options.format === 'zip-json';
  const folder = 'ACES_Music_Finalized_Export/';
  const writeCells: WriteCells = async (key, identity, values) => {
    const [title, columns] = tables[key];
    const headings = key === 'summary' ? columns : [...identityHeaders, ...columns];
    if (workbookOutput) {
      const sheets = worksheets.get(key) ?? [];
      worksheets.set(key,sheets);
      const pieces = values.map(value => {
        const cell = normalizedCell(value);
        return typeof cell === 'string' && cell.length > cellLimit ? excelParts(cell) : [cell];
      });
      const parts = Math.max(1, ...pieces.map(column => column.length));
      for (let part = 0; part < parts; part++) {
        let sheet = sheets.at(-1);
        if (!sheet || sheet.rows >= 1_048_576) {
          if (sheet) { await write(sheet.stream,worksheetEnd); await close(sheet.stream); }
          const number = sheets.length + 1;
          const path = join(directory,`${key}-${number}.xml`);
          const stream = createWriteStream(path,{ mode:0o600 });
          stream.on('error', () => {});
          streams.push(stream);
          sheet = { name:number === 1 ? title : `${title} ${number}`, path, stream, rows:1 };
          sheets.push(sheet);
          await write(stream,worksheetStart + worksheetRow([...headings,'Part','Parts']));
        }
        if (identity.length || values.length) {
          await write(sheet.stream,worksheetRow([...identity, ...pieces.map(column => column[part] ?? ''), part + 1, parts]));
          sheet.rows++;
        }
      }
      return;
    }
    let file = structuredFiles.get(key);
    if (!file) {
      const path = join(directory,key + '.csv');
      file = { path, stream:createWriteStream(path,{ mode:0o600 }) };
      file.stream.on('error', () => {});
      streams.push(file.stream);
      structuredFiles.set(key,file);
      await write(file.stream,'\uFEFF' + csvLine(headings));
    }
    if (identity.length || values.length) await write(file.stream,csvLine([...identity,...values]));
  };

  try {
    if (workbookOutput || options.format === 'csv') {
      const order: TableName[] = ['metadata', 'matrix', 'sections', 'annotations', 'research', 'summary'];
      for (const key of order) if (key !== 'annotations' || has('annotation')) await writeCells(key, [], []);
    }
    if (isPerSongZip) {
      manifest = createWriteStream(join(directory, 'manifest.csv'), { mode: 0o600 });
      manifest.on('error', () => {});
      streams.push(manifest);
      await write(manifest, '\uFEFF' + csvLine([...identityHeaders, 'Finalized at', 'File']));
    }
    if (extension === 'json') await write(output, '[\n');
    for await (const row of records) {
      const record = projectExportRecord(row, options, allowVerifiedResearch);
      const json = JSON.stringify(record);
      sourceBytes += Buffer.byteLength(json);
      if (sourceBytes > archiveMaxBytes) throw new Error('This export exceeds the file size limit. Narrow the filters and try again.');
      if (row.account) contributors.add(row.account);
      if (row.estimated_cost_usd != null) { cost += row.estimated_cost_usd; costsRecorded++; }
      duration += row.audio_duration_sec || 0;
      firstDate = !firstDate || Date.parse(row.finalized_at) < Date.parse(firstDate) ? row.finalized_at : firstDate;
      lastDate = !lastDate || Date.parse(row.finalized_at) > Date.parse(lastDate) ? row.finalized_at : lastDate;
      if (isPerSongZip) {
        const name = fileComponent(row.original_filename || row.title);
        const group = options.group === 'account' ? row.account : options.group === 'project' ? row.project : row.finalized_at.slice(0,10);
        const prefix = folder + (options.group === 'none' ? '' : fileComponent(group || 'Unrecorded') + '/');
        const suffix = options.format === 'zip-txt' ? '.txt' : '.json';
        let entry = prefix + name + suffix;
        if (usedNames.has(entry.toLowerCase())) entry = prefix + name + '_' + row.id + '_v' + row.version + suffix;
        while (usedNames.has(entry.toLowerCase())) entry = entry.slice(0, -suffix.length) + '_' + suffix;
        usedNames.add(entry.toLowerCase());
        await appendZip(options.format === 'zip-txt' ? textEntry(record) : json + '\n', entry);
        await write(manifest!, csvLine([row.id, row.title, row.version, has('metadata') ? row.finalized_at : null, entry]));
      } else if (workbookOutput || options.format === 'csv') {
        await structuredRows(writeCells, row, record);
      } else if (extension === 'json') {
        await write(output, (count ? ',\n' : '') + json);
      } else if (extension === 'jsonl') {
        await write(output, json + '\n');
      } else {
        await write(output, `${count ? '\n\n' : ''}=== ${row.title.replace(/[\r\n]/g, ' ')} [${row.id} · v${row.version}] ===\n\n${textEntry(record)}`);
      }
      count++;
    }
    await progress('generating');
    if (workbookOutput || options.format === 'csv') {
      const summary: [string, unknown][] = [['Total annotations', count], ['Export timestamp', createdAt],
        ['Total audio duration (seconds)', has('metadata') ? duration : null],
        ['Number of contributors', contributors.size],
        ['Total estimated API cost (USD)', has('cost') && costsRecorded ? Number(cost.toFixed(6)) : null],
        ['Finalization date range', has('metadata') && count ? `${firstDate} to ${lastDate}` : null]];
      for (const [label, value] of summary) if (value != null) await writeCells('summary', [], [label,value]);
    }
    if (zip) {
      await progress('compressing');
      if (workbookOutput) {
        for (const sheets of worksheets.values()) {
          const sheet = sheets.at(-1)!;
          await write(sheet.stream,worksheetEnd);
          await close(sheet.stream);
        }
        const ordered = [...worksheets.values()].flat();
        for (const part of workbookParts(ordered.map(sheet => sheet.name))) await appendZip(part.data,part.path);
        for (const [index,sheet] of ordered.entries()) await appendZip(createReadStream(sheet.path),`xl/worksheets/sheet${index + 1}.xml`);
      }
      if (manifest) {
        await close(manifest);
        await appendZip(createReadStream(join(directory,'manifest.csv')), folder + 'manifest.csv');
      }
      for (const [key, file] of structuredFiles) {
        await close(file.stream);
        await appendZip(createReadStream(file.path), tables[key][0].toLowerCase().replaceAll(' ', '_') + '.csv');
      }
      await zip.finalize();
    } else {
      if (extension === 'json') await write(output, '\n]\n');
      output.end();
    }
    await outputDone;
    const { size } = await stat(path);
    if (size > archiveMaxBytes) throw new Error('This export exceeds the file size limit. Narrow the filters and try again.');
    return { path, filename, count, size, contentType: fileTypes[extension] };
  } catch (error) {
    zip?.abort();
    for (const stream of streams) stream.destroy();
    throw error;
  }
}
