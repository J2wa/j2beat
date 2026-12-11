import type { SupabaseClient } from '@supabase/supabase-js';
import {
  clientFields, exportDuplicates, exportFields, exportFormats, exportGroups,
  type ExportFilters, type ExportJob, type ExportList, type ExportOptions,
} from '../shared/annotationExport.js';
import type { Session } from './auth.js';
import { annotationScope, includeLegacyAnnotations } from './exportIdentity.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const isExportId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);

const isOneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (values as readonly string[]).includes(value);

export class ExportError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const invalid = (message: string): never => { throw new ExportError(400, message); };

function object(value: unknown) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function parseExportOptions(raw: unknown): ExportOptions {
  const input = object(raw);
  if (!input) throw new ExportError(400, 'Provide export settings.');
  const { format, group, duplicate, historical, preset } = input;
  if (!isOneOf(exportFormats, format) || !isOneOf(exportGroups, group) || !isOneOf(exportDuplicates, duplicate) ||
    typeof historical !== 'boolean' || !isOneOf(['client','internal','custom'] as const, preset)) {
    throw new ExportError(400, 'Invalid export settings.');
  }
  const fields = preset === 'client' ? clientFields : preset === 'internal' ? [...exportFields] : input.fields;
  if (!Array.isArray(fields) || !fields.length || fields.some(field => !isOneOf(exportFields, field))) {
    throw new ExportError(400, 'Choose valid export content.');
  }
  if (group === 'account' && !fields.includes('annotator')) invalid('Choose annotator information to group files by account.');
  if ((group === 'project' || group === 'date') && !fields.includes('metadata')) invalid('Choose song metadata to group by project or date.');
  const requestedFilters = object(input.filters);
  const selection = object(input.selection);
  if (!requestedFilters || !selection) throw new ExportError(400, 'Invalid filters or selection.');
  const filters: ExportFilters = {};
  const textKeys = ['title', 'artist', 'filename', 'model', 'project', 'genre', 'language'] as const;
  for (const key of textKeys) {
    const value = requestedFilters[key];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || value.length > 500 || value.includes('\0')) throw new ExportError(400, `Invalid ${key} filter.`);
    if (value.trim()) filters[key] = value.trim();
  }
  for (const key of ['accounts','modes'] as const) {
    const value = requestedFilters[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.length > 100 || value.some(entry => typeof entry !== 'string' || !entry.trim() || entry.length > 80 || entry.includes('\0'))) {
      throw new ExportError(400, `Invalid ${key} filter.`);
    }
    if (value.length) filters[key] = [...new Set(value.map(entry => entry.trim()))];
  }
  for (const key of ['from','through'] as const) {
    const value = requestedFilters[key];
    if (value === undefined || value === '') continue;
    if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new ExportError(400, 'Invalid finalization date range.');
    filters[key] = value;
  }
  if (filters.from && filters.through && filters.from >= filters.through) invalid('Choose a valid finalization date range.');
  if (requestedFilters.goldOnly !== undefined && typeof requestedFilters.goldOnly !== 'boolean') invalid('Invalid Gold filter.');
  if (requestedFilters.goldOnly) filters.goldOnly = true;
  const status = requestedFilters.status;
  if (status !== undefined && status !== '') {
    if (status !== 'exported' && status !== 'unexported') throw new ExportError(400, 'Invalid export status filter.');
    filters.status = status;
  }
  if (Object.keys(requestedFilters).some(key => ![...textKeys,'accounts','modes','from','through','status','goldOnly'].includes(key))) invalid('Invalid export filter.');
  const kind = selection.kind;
  if (kind !== 'all' && kind !== 'filtered' && kind !== 'ids') throw new ExportError(400, 'Invalid export selection.');
  if (kind === 'ids') {
    const ids = selection.ids;
    if (!Array.isArray(ids) || ids.length > 10000 || ids.some(id => {
      if (typeof id !== 'string') return true;
      const [key, version, extra] = id.split(':');
      return extra !== undefined || !isExportId(key) || !/^[1-9]\d{0,8}$/.test(version ?? '');
    })) throw new ExportError(400, 'Invalid annotation selection.');
    return { format, group, duplicate, historical, preset, fields: [...new Set(fields)], filters,
      selection: { kind, ids: [...new Set(ids.map(id => id.toLowerCase()))] } };
  }
  return { format, group, duplicate, historical, preset, fields: [...new Set(fields)], filters, selection: { kind } };
}

export function exportAccess(user: Session) {
  return { p_scope: annotationScope(), p_legacy: includeLegacyAnnotations(), p_requester: user.name, p_admin: user.role === 'admin' };
}

export function jobQuery(db: SupabaseClient, user: Session, id: string) {
  return db.from('music_export_jobs').select('*').eq('scope', annotationScope()).eq('requested_by', user.name)
    .eq('requested_as_admin', user.role === 'admin').eq('id', id);
}

export function withExportTimeout(job: ExportJob) {
  const overdue = Date.now() - Date.parse(job.created_at) > 7 * 60_000;
  return overdue && job.stage !== 'ready' && job.stage !== 'failed'
    ? { ...job, stage: 'failed' as const, error: 'The export expired. Start a new export.' } : job;
}

export async function previewExport(db: SupabaseClient, user: Session, options: ExportOptions, page: number): Promise<ExportList> {
  const access = exportAccess(user);
  const { data, error } = await db.rpc('music_export_preview', {
    p_scope: access.p_scope, p_legacy: access.p_legacy, p_account: access.p_admin ? null : user.name, p_options: options, p_offset: page * 40,
  });
  if (error) throw new Error('Export preview query failed.');
  const { count, duration, cost, hasMore, rows, sourceBytes } = data;
  const fileOverhead = count * 350;
  const estimatedBytes = Math.ceil(fileOverhead + sourceBytes * ({ 'zip-txt': 0.45, 'zip-json': 0.55,
    xlsx: 0.65, csv: 0.55, json: 1.65, jsonl: 1.65, txt: 1.5 }[options.format]));
  return { count, duration, cost, hasMore, estimatedBytes, rows: rows.map(({ finalized_at, ...row }) => ({ ...row, finalizedAt: finalized_at })) };
}
