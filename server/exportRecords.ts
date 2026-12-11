import { GLOBAL_FIELDS } from '../shared/annotationParser.js';
import type { ExportOptions } from '../shared/annotationExport.js';
import { safeSourceUrl } from '../shared/research.js';

type ObjectFields = Record<string, unknown>;
export type AnnotationExportRecord = {
  id: string; version: number; finalized_at: string; created_at: string; updated_at: string;
  final_output: string; title: string; artist: string | null; track_name: string;
  original_filename: string | null; audio_duration_sec: number; account: string | null;
  project: string | null; language: string | null; finalized_by: string | null; mode: string | null;
  parsed_global: ObjectFields; parsed_sections: ObjectFields[]; genre_tags: string[]; instrument_tags: string[];
  is_vocal: boolean; is_gold: boolean; is_eval_holdout: boolean; edit_distance_ratio: number;
  acoustic_fingerprint: unknown; models_used: unknown; token_usage: unknown; estimated_cost_usd: number | null;
};

export function splitExportResearch(text: string, allowVerifiedResearch: boolean, internal: boolean) {
  const marker = '\n\n<!-- ACES_RESEARCH_V1 ';
  const start = text.lastIndexOf(marker);
  const end = text.indexOf(' -->', start + marker.length);
  if (start < 0 || end < 0) return { text, research: null };
  const annotation = text.slice(0, start) + (text.slice(end + 4).trim() ? text.slice(end + 4) : '');
  try {
    const report = JSON.parse(text.slice(start + marker.length, end));
    if (!report || !['grounded', 'unverified', 'unavailable'].includes(report.status)) return { text: annotation, research: null };
    const verified = allowVerifiedResearch && report.status === 'grounded';
    const sources = verified && Array.isArray(report.sources) ? report.sources.flatMap(source => {
      if (!source || typeof source.title !== 'string' || !Number.isInteger(source.id) || !safeSourceUrl(source.url)) return [];
      const url = new URL(source.url);
      if ([...url.searchParams.keys()].some(key => /^(?:key|token|password|credential|signature|sig|api[_-]?key|access[_-]?token|x-amz-.+|x-goog-.+)$/i.test(key))) return [];
      return [{ id: source.id, title: source.title, url: source.url }];
    }) : [];
    const research = verified ? {
      status: report.status, message: report.message, summary: report.summary, lyricalTheme: report.lyricalTheme,
      sources, researchedAt: report.researchedAt, ...(internal && { fromCache: report.fromCache }),
    } : internal ? { status: report.status, sources: [] } : null;
    return { text: annotation, research };
  } catch {
    return { text: annotation, research: null };
  }
}

export function projectExportRecord(row: AnnotationExportRecord, options: ExportOptions, allowVerifiedResearch: boolean) {
  const has = (field: ExportOptions['fields'][number]) => options.fields.includes(field);
  const { text, research } = splitExportResearch(row.final_output, allowVerifiedResearch, options.preset !== 'client');
  const matrix = Object.fromEntries(Object.entries(row.parsed_global ?? {}).filter(([key]) => has('tags') || !/tags$/i.test(key)));
  const sections = (row.parsed_sections ?? []).map(section => has('tags') ? section : Object.fromEntries(
    Object.entries(section).filter(([key]) => !/(?:tags$|^vibe$)/i.test(key)),
  ));
  return {
    id: row.id, version: row.version,
    ...(has('metadata') && {
      track_name: row.track_name, title: row.title, artist: row.artist, audio_duration_sec: row.audio_duration_sec,
      original_filename: row.original_filename, project: row.project, language: row.language, swarm_mode: row.mode,
      finalized_at: row.finalized_at,
    }),
    ...(has('annotator') && { created_by: row.account, finalized_by: row.finalized_by }),
    ...(has('matrix') && { parsed_global: matrix }),
    ...(has('sections') && { parsed_sections: sections }),
    ...(has('tags') && { genre_tags: row.genre_tags, instrument_tags: row.instrument_tags }),
    ...(has('annotation') && { final_output: text }),
    ...(has('research') && { research }),
    ...(has('fingerprint') && { acoustic_fingerprint: row.acoustic_fingerprint }),
    ...(has('model') && { models_used: row.models_used }),
    ...(has('tokens') && { token_usage: row.token_usage }),
    ...(has('cost') && { estimated_cost_usd: row.estimated_cost_usd }),
    ...(has('qa') && { is_gold: row.is_gold, is_eval_holdout: row.is_eval_holdout, is_vocal: row.is_vocal,
      edit_distance_ratio: row.edit_distance_ratio }),
    ...(options.preset === 'internal' && { created_at: row.created_at, updated_at: row.updated_at }),
  };
}

export type ExportRecord = ReturnType<typeof projectExportRecord>;
export const matrixColumns = GLOBAL_FIELDS.map(([, label]) => label);
const knownMatrixKeys: Set<string> = new Set(GLOBAL_FIELDS.map(([key]) => key));
const knownSectionKeys = new Set(['startTime','endTime','type','description','instruments','vibe','melody','isUnsure']);

export function matrixCells(record: ExportRecord) {
  const matrix = record.parsed_global ?? {};
  const additional = Object.fromEntries(Object.entries(matrix).filter(([key]) => !knownMatrixKeys.has(key)));
  return [...GLOBAL_FIELDS.map(([key]) => matrix[key]), Object.keys(additional).length ? additional : null,
    record.genre_tags, record.instrument_tags];
}

export function sectionCells(record: ExportRecord, duration: number) {
  const sections = record.parsed_sections ?? [];
  return sections.map((section, index) => {
    const extra = Object.fromEntries(Object.entries(section).filter(([key]) => !knownSectionKeys.has(key)));
    const end = section.endTime ?? sections[index + 1]?.startTime ?? (duration > 0 ? duration : null);
    return [index + 1, section.startTime, end, section.type, section.description, section.instruments,
      section.vibe, section.melody, section.isUnsure, Object.keys(extra).length ? extra : null];
  });
}
