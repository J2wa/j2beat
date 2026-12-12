import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { annotationScope, annotationUpload, includeLegacyAnnotations } from './exportIdentity.js';
import type { AnnotationDiff } from '../shared/annotationDiff.js';
import type { CacheReport } from '../shared/musicCache.js';
import type { AnnotationLintReport } from '../shared/annotationLint.js';
import type { AnnotationSection, GlobalMetadata } from '../shared/annotationParser.js';
import { GEMINI_FLASH_LITE_MODEL, GEMINI_HYDROGEN_MODEL, GEMINI_NEON_MODEL, type SwarmMode } from '../shared/models.js';
import type { ResearchReport } from '../shared/research.js';
import type {
  AcousticFingerprint,
  EvalMetrics,
  EvolutionMetrics,
  GoldExemplar,
  InstrumentConfusion,
  LibraryRunSummary,
  OptimizationReport,
  PlaybookRule,
  SegmentConfidence,
  SwarmPlaybook,
  TokenUsage,
} from '../shared/swarmTypes.js';

export const DEFAULT_PLAYBOOK: SwarmPlaybook = {
  version: 1,
  status: 'active',
  parentVersion: null,
  learnedRules: [
    {
      id: 'r1',
      rule: 'Keep each section narrative standalone; explain how concrete playing or arrangement details create the perceived mood.',
      utilityScore: 1,
    },
  ],
  clicheBlocklist: [],
  instrumentConfusions: [],
  roleRouting: {
    structure: GEMINI_HYDROGEN_MODEL,
    instruments: GEMINI_HYDROGEN_MODEL,
    global: GEMINI_FLASH_LITE_MODEL,
    research: GEMINI_FLASH_LITE_MODEL,
    orchestrator: GEMINI_HYDROGEN_MODEL,
    critic: GEMINI_HYDROGEN_MODEL,
  },
  diagnosisSummary: 'Baseline Pure-Gemini Swarm Playbook',
  evalMetrics: null,
};

let clientOverride: SupabaseClient | null | undefined;
let cachedClient: SupabaseClient | null = null;
let cachedUrl = '';
let cachedKey = '';

export function setSupabaseClientForTests(client: SupabaseClient | null | undefined) {
  clientOverride = client;
}

export function isSupabaseConfigured(): boolean {
  if (clientOverride !== undefined) return Boolean(clientOverride);
  return Boolean(process.env.SUPABASE_URL?.trim() && process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());
}

export function getSupabaseClient(): SupabaseClient | null {
  if (clientOverride !== undefined) return clientOverride;
  const url = process.env.SUPABASE_URL?.trim() || '';
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
  if (!url || !key) return null;
  if (!cachedClient || cachedUrl !== url || cachedKey !== key) {
    cachedClient = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    cachedUrl = url;
    cachedKey = key;
  }
  return cachedClient;
}

function mapPlaybookRow(row: any): SwarmPlaybook {
  return {
    version: Number(row.version),
    createdAt: row.created_at,
    status: row.status,
    parentVersion: row.parent_version ?? null,
    learnedRules: Array.isArray(row.learned_rules) ? row.learned_rules : [],
    clicheBlocklist: Array.isArray(row.cliche_blocklist) ? row.cliche_blocklist : [],
    instrumentConfusions: Array.isArray(row.instrument_confusions) ? row.instrument_confusions : [],
    roleRouting: row.role_routing && typeof row.role_routing === 'object' ? row.role_routing : DEFAULT_PLAYBOOK.roleRouting,
    evalMetrics: row.eval_metrics ?? null,
    diagnosisSummary: row.diagnosis_summary ?? null,
    approvedBy: row.approved_by ?? null,
    approvedAt: row.approved_at ?? null,
  };
}

export async function saveInitialRun(input: {
  createdBy?: string | null;
  trackName: string;
  audioDurationSec: number;
  sourceUrl?: string | null;
  userGuidance?: string;
  swarmMode: SwarmMode | 'manual';
  acousticFingerprint?: AcousticFingerprint | null;
  specialistOutputs?: unknown;
  initialAiOutput: string;
  initialLintReport: AnnotationLintReport;
  segmentConfidence: SegmentConfidence[];
  playbookVersion: number;
  modelsUsed: Record<string, string>;
  tokenUsage: TokenUsage & {partial?: boolean};
  estimatedCostUsd: number;
  cacheSourceRunId?: string;
  cacheReport?: CacheReport;
}): Promise<string | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  try {
    const payload = {
      created_by: input.createdBy ?? null,
      track_name: input.trackName.slice(0, 300),
      audio_duration_sec: Math.max(0, Math.floor(input.audioDurationSec || 0)),
      source_url: input.sourceUrl ?? null,
      user_guidance: input.userGuidance?.slice(0, 20000) ?? null,
      swarm_mode: input.swarmMode,
      acoustic_fingerprint: input.acousticFingerprint ?? null,
      specialist_outputs: input.specialistOutputs ?? null,
      initial_ai_output: input.cacheSourceRunId ? '' : input.initialAiOutput,
      initial_lint_report: input.initialLintReport,
      segment_confidence: input.segmentConfidence,
      playbook_version: input.playbookVersion,
      models_used: input.modelsUsed,
      token_usage: input.tokenUsage,
      estimated_cost_usd: input.estimatedCostUsd,
      status: 'draft',
      ...(input.cacheSourceRunId ? {cache_source_run_id: input.cacheSourceRunId} : {}),
      ...(input.cacheReport ? {cache_report: input.cacheReport} : {}),
    };
    const query = (extra: object) => db.from('annotation_runs').insert({ ...payload, ...extra }).select('id').single();
    const upload = annotationUpload.getStore();
    let saved = await query({ export_scope: annotationScope(), original_filename: upload?.originalFilename, audio_sha256: upload?.audioSha256 });
    if (missingExportColumns(saved.error)) saved = await query({});
    return saved.error ? null : saved.data?.id ?? null;
  } catch {
    return null;
  }
}

export async function saveRevision(input: {
  runId?: string | null;
  createdBy?: string | null;
  revisionType: string;
  fieldId?: string | null;
  segmentIndex?: number | null;
  instruction?: string | null;
  beforeText?: string | null;
  afterText?: string | null;
  fieldDiffs?: unknown;
  accepted?: boolean;
  estimatedCostUsd?: number;
}): Promise<string | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  try {
    const { data, error } = await db
      .from('annotation_revisions')
      .insert({
        run_id: input.runId || null,
        created_by: input.createdBy ?? null,
        revision_type: input.revisionType,
        field_id: input.fieldId ?? null,
        segment_index: input.segmentIndex ?? null,
        instruction: input.instruction?.slice(0, 4000) ?? null,
        before_text: input.beforeText?.slice(0, 20000) ?? null,
        after_text: input.afterText?.slice(0, 20000) ?? null,
        field_diffs: input.fieldDiffs ?? null,
        accepted: input.accepted ?? true,
        estimated_cost_usd: input.estimatedCostUsd ?? 0,
      })
      .select('id')
      .single();
    if (error) return null;
    return data?.id ?? null;
  } catch {
    return null;
  }
}

function missingExportColumns(error?: { code?: string; message?: string } | null) {
  return (error?.code === '42703' || error?.code === 'PGRST204') &&
    /export_scope|original_filename|audio_sha256/.test(error.message || '');
}

export async function canFinalizeRun(runId: string, account: string, admin: boolean): Promise<boolean> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(runId)) return false;
  const db = getSupabaseClient();
  if (!db) return true;
  const fields = 'id,created_by';
  const query = (columns: string) => db.from('annotation_runs').select(columns).eq('id', runId).maybeSingle();
  let result = await query(fields + ',export_scope');
  if (missingExportColumns(result.error)) result = await query(fields);
  if (result.error) throw new Error('Could not verify permission to finalize this run.');
  const run = result.data as unknown as { created_by: string | null; export_scope?: string | null } | null;
  return Boolean(run && (run.export_scope === annotationScope() || (!run.export_scope && includeLegacyAnnotations())) &&
    (admin || run.created_by === account));
}

type FinalizationReceipt = {
  id: string;
  is_gold: boolean;
  is_eval_holdout: boolean;
  structured_diff: AnnotationDiff | null;
  final_output: string;
  export_scope?: string | null;
};

export async function getFinalizationReceipt(
  account: string,
  draft: { id: string; runId: string | null },
  submittedText?: string,
) {
  const db = getSupabaseClient();
  const id = draft.runId ?? draft.id;
  if (!db || !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) return null;

  try {
    const columns = submittedText === undefined ? 'id' : 'id, is_gold, is_eval_holdout, structured_diff, final_output';
    const query = (fields: string) => {
      const ownedFinals = db.from('final_annotations').select(fields).eq('finalized_by', account);
      const matchingFinal = draft.runId
        ? ownedFinals.eq('run_id', id)
        : ownedFinals.eq('id', id).is('run_id', null);
      return matchingFinal.maybeSingle<FinalizationReceipt>();
    };
    let { data, error } = await query(columns + ',export_scope');
    if (missingExportColumns(error) && includeLegacyAnnotations()) {
      ({ data, error } = await query(columns));
    }
    if (error || !data?.id || (submittedText !== undefined && data.final_output !== submittedText)) return null;
    if (data.export_scope !== annotationScope() && (data.export_scope || !includeLegacyAnnotations())) return null;
    return data;
  } catch {
    return null;
  }
}

export async function finalizeRun(input: {
  runId?: string | null;
  standaloneId?: string;
  originalFilename?: string;
  finalizedBy?: string | null;
  trackName: string;
  audioDurationSec: number;
  finalOutput: string;
  parsedSections: AnnotationSection[];
  parsedGlobal: GlobalMetadata;
  genreTags: string[];
  instrumentTags: string[];
  isVocal: boolean;
  isGold: boolean;
  isEvalHoldout?: boolean;
  structuredDiff: AnnotationDiff;
  embedding: number[] | null;
}): Promise<{ id: string | null; isGold: boolean; isEvalHoldout: boolean }> {
  const db = getSupabaseClient();
  if (!db) return { id: null, isGold: input.isGold, isEvalHoldout: Boolean(input.isEvalHoldout) };

  const payload = {
    ...(input.standaloneId ? { id: input.standaloneId } : {}),
    run_id: input.runId || null,
    updated_at: new Date().toISOString(),
    finalized_by: input.finalizedBy ?? null,
    track_name: input.trackName.slice(0, 300),
    audio_duration_sec: Math.max(0, Math.floor(input.audioDurationSec || 0)),
    final_output: input.finalOutput,
    parsed_sections: input.parsedSections,
    parsed_global: input.parsedGlobal,
    genre_tags: input.genreTags.slice(0, 25),
    instrument_tags: input.instrumentTags.slice(0, 40),
    is_vocal: input.isVocal,
    is_gold: input.isGold,
    is_eval_holdout: Boolean(input.isEvalHoldout),
    structured_diff: input.structuredDiff,
    edit_distance_ratio: input.structuredDiff.editDistanceRatio,
    analyzed_by_optimizer: false,
    ...(input.embedding ? { embedding: input.embedding } : {}),
  };

  const save = (extra: object) => {
    const table = db.from('final_annotations');
    const values = { ...payload, ...extra };
    const write = input.runId ? table.upsert(values, { onConflict: 'run_id' })
      : input.standaloneId ? table.upsert(values, { onConflict: 'id' }) : table.insert(values);
    return write.select('id, is_gold, is_eval_holdout').single();
  };
  let saved = await save({ export_scope: annotationScope(), ...(input.originalFilename ? { original_filename: input.originalFilename } : {}) });
  if (missingExportColumns(saved.error)) saved = await save({});
  const { data, error } = saved;
  if (error) throw new Error(error.message);

  if (input.runId) {
    await db.from('annotation_runs').update({ status: 'finalized' }).eq('id', input.runId);
  }
  return {
    id: data?.id ?? null,
    isGold: Boolean(data?.is_gold ?? input.isGold),
    isEvalHoldout: Boolean(data?.is_eval_holdout ?? input.isEvalHoldout),
  };
}

export async function setGoldStatus(
  id: string,
  updates: { isGold?: boolean; isEvalHoldout?: boolean },
): Promise<boolean> {
  const db = getSupabaseClient();
  if (!db) return false;
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (typeof updates.isGold === 'boolean') patch.is_gold = updates.isGold;
  if (typeof updates.isEvalHoldout === 'boolean') patch.is_eval_holdout = updates.isEvalHoldout;
  const { error } = await db.from('final_annotations').update(patch).eq('id', id);
  return !error;
}

export async function getRunById(runId: string, account: string): Promise<{ initial_ai_output: string; track_name: string } | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  const query = (id: string) => db
    .from('annotation_runs')
    .select('initial_ai_output, track_name, cache_source_run_id')
    .eq('id', id)
    .eq('created_by', account)
    .single();
  const {data,error} = await query(runId);
  if (error?.code === '42703' || error?.code === 'PGRST204') {
    const legacy = await db.from('annotation_runs').select('initial_ai_output, track_name').eq('id',runId).eq('created_by',account).single();
    return legacy.error ? null : legacy.data;
  }
  if (error || !data) return null;
  if (data.cache_source_run_id) {
    const source = await query(data.cache_source_run_id);
    if (!source.error && source.data) return {...data,initial_ai_output:source.data.initial_ai_output};
  }
  return data;
}

async function initialRuns(db: SupabaseClient, ids: string[]) {
  const fields = 'id, created_by, user_guidance, acoustic_fingerprint, specialist_outputs, initial_ai_output';
  const response = await db.from('annotation_runs').select(fields + ', cache_source_run_id').in('id', ids);
  const legacy = response.error?.code === '42703' || response.error?.code === 'PGRST204'
    ? await db.from('annotation_runs').select(fields).in('id', ids) : response;
  const runs = (legacy.data ?? []) as Array<Record<string, any>>;
  const sourceIds = [...new Set(runs.map(run=>run.cache_source_run_id).filter(Boolean))];
  if (!sourceIds.length) return runs;
  const sources = await db.from('annotation_runs').select(fields).in('id',sourceIds);
  const byId = new Map((sources.data ?? []).map((row:any)=>[row.id,row]));
  return runs.map(run=>{
    const source = byId.get(run.cache_source_run_id);
    return source && source.created_by === run.created_by
      ? {...run,initial_ai_output:source.initial_ai_output,specialist_outputs:source.specialist_outputs,acoustic_fingerprint:source.acoustic_fingerprint}
      : run;
  });
}

export async function listLibraryRuns(options: { limit?: number; goldOnly?: boolean } = {}): Promise<LibraryRunSummary[]> {
  const db = getSupabaseClient();
  if (!db) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 50, 100));
  let query = db
    .from('final_annotations')
    .select('id, run_id, created_at, updated_at, finalized_by, track_name, audio_duration_sec, final_output, genre_tags, instrument_tags, is_vocal, is_gold, is_eval_holdout, edit_distance_ratio, structured_diff')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (options.goldOnly) query = query.eq('is_gold', true);
  const { data, error } = await query;
  if (error || !Array.isArray(data)) return [];
  return data.map((row: any) => ({
    id: row.id,
    runId: row.run_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finalizedBy: row.finalized_by ?? null,
    trackName: row.track_name,
    audioDurationSec: Number(row.audio_duration_sec ?? 0),
    finalOutput: row.final_output,
    genreTags: Array.isArray(row.genre_tags) ? row.genre_tags : [],
    instrumentTags: Array.isArray(row.instrument_tags) ? row.instrument_tags : [],
    isVocal: Boolean(row.is_vocal),
    isGold: Boolean(row.is_gold),
    isEvalHoldout: Boolean(row.is_eval_holdout),
    editDistanceRatio: Number(row.edit_distance_ratio ?? 0),
    structuredDiff: row.structured_diff ?? null,
  }));
}

export async function getActivePlaybook(): Promise<SwarmPlaybook> {
  const db = getSupabaseClient();
  if (!db) return DEFAULT_PLAYBOOK;
  try {
    const { data, error } = await db
      .from('swarm_playbooks')
      .select('*')
      .eq('status', 'active')
      .order('version', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (error || !data) return DEFAULT_PLAYBOOK;
    return mapPlaybookRow(data);
  } catch {
    return DEFAULT_PLAYBOOK;
  }
}

export async function listPlaybooks(limit = 15): Promise<SwarmPlaybook[]> {
  const db = getSupabaseClient();
  if (!db) return [DEFAULT_PLAYBOOK];
  const { data, error } = await db
    .from('swarm_playbooks')
    .select('*')
    .order('version', { ascending: false })
    .limit(limit);
  if (error || !Array.isArray(data) || !data.length) return [DEFAULT_PLAYBOOK];
  return data.map(mapPlaybookRow);
}

export async function saveCandidatePlaybook(input: {
  parentVersion: number;
  learnedRules: PlaybookRule[];
  clicheBlocklist: string[];
  instrumentConfusions: InstrumentConfusion[];
  roleRouting: Record<string, string>;
  evalMetrics: EvalMetrics;
  diagnosisSummary: string;
}): Promise<SwarmPlaybook | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  const { data, error } = await db
    .from('swarm_playbooks')
    .insert({
      status: 'candidate',
      parent_version: input.parentVersion,
      learned_rules: input.learnedRules.slice(0, 10),
      cliche_blocklist: input.clicheBlocklist.slice(0, 40),
      instrument_confusions: input.instrumentConfusions.slice(0, 15),
      role_routing: input.roleRouting,
      eval_metrics: input.evalMetrics,
      diagnosis_summary: input.diagnosisSummary.slice(0, 4000),
    })
    .select('*')
    .single();
  if (error || !data) return null;
  return mapPlaybookRow(data);
}

export async function promotePlaybook(version: number, approvedBy: string): Promise<SwarmPlaybook | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  await db.from('swarm_playbooks').update({ status: 'archived' }).eq('status', 'active');
  const { data, error } = await db
    .from('swarm_playbooks')
    .update({ status: 'active', approved_by: approvedBy.slice(0, 80), approved_at: new Date().toISOString() })
    .eq('version', version)
    .select('*')
    .single();
  if (error || !data) return null;
  return mapPlaybookRow(data);
}

export async function rollbackPlaybook(targetVersion: number, approvedBy: string): Promise<SwarmPlaybook | null> {
  return promotePlaybook(targetVersion, approvedBy);
}

export async function matchGoldExemplars(options: {
  embedding: number[] | null;
  genreTags?: string[];
  isVocal?: boolean | null;
  limit?: number;
}): Promise<GoldExemplar[]> {
  const db = getSupabaseClient();
  if (!db) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 3, 5));
  try {
    if (options.embedding && options.embedding.length) {
      const { data, error } = await db.rpc('match_gold_annotations', {
        query_embedding: options.embedding,
        match_count: limit,
        filter_vocal: options.isVocal ?? null,
      });
      if (!error && Array.isArray(data) && data.length) {
        return data.map((row: any) => ({
          id: row.id,
          trackName: row.track_name,
          genreTags: row.genre_tags ?? [],
          instrumentTags: row.instrument_tags ?? [],
          isVocal: Boolean(row.is_vocal),
          similarity: typeof row.similarity === 'number' ? row.similarity : undefined,
          parsedSections: row.parsed_sections ?? [],
          parsedGlobal: row.parsed_global ?? {},
        }));
      }
    }
    // Tag/recency fallback when embedding is unavailable or index is cold.
    let query = db
      .from('final_annotations')
      .select('id, track_name, genre_tags, instrument_tags, is_vocal, parsed_sections, parsed_global')
      .eq('is_gold', true)
      .eq('is_eval_holdout', false)
      .order('created_at', { ascending: false })
      .limit(limit * 3);
    if (typeof options.isVocal === 'boolean') query = query.eq('is_vocal', options.isVocal);
    const { data, error } = await query;
    if (error || !Array.isArray(data)) return [];
    const want = new Set((options.genreTags ?? []).map(t => t.toLowerCase()));
    return data
      .map((row: any) => {
        const overlap = (row.genre_tags ?? []).filter((t: string) => want.has(t.toLowerCase())).length;
        return { row, overlap };
      })
      .sort((a, b) => b.overlap - a.overlap)
      .slice(0, limit)
      .map(({ row }) => ({
        id: row.id,
        trackName: row.track_name,
        genreTags: row.genre_tags ?? [],
        instrumentTags: row.instrument_tags ?? [],
        isVocal: Boolean(row.is_vocal),
        parsedSections: row.parsed_sections ?? [],
        parsedGlobal: row.parsed_global ?? {},
      }));
  } catch {
    return [];
  }
}

export async function getCachedSongResearch(cacheKey: string): Promise<ResearchReport | null> {
  const db = getSupabaseClient();
  if (!db || !cacheKey) return null;
  try {
    const { data, error } = await db
      .from('song_research_cache')
      .select('report, created_at')
      .eq('cache_key', cacheKey)
      .maybeSingle();
    if (error || !data?.report) return null;
    // Cache expires after 30 days.
    if (Date.now() - Date.parse(data.created_at) > 30 * 24 * 60 * 60 * 1000) return null;
    return data.report as ResearchReport;
  } catch {
    return null;
  }
}

export async function setCachedSongResearch(cacheKey: string, report: ResearchReport): Promise<void> {
  const db = getSupabaseClient();
  if (!db || !cacheKey || report.status !== 'grounded') return;
  try {
    await db.from('song_research_cache').upsert({
      cache_key: cacheKey,
      created_at: new Date().toISOString(),
      report,
    });
  } catch {
    /* Non-critical cache write */
  }
}

export async function getUnanalyzedFinalDiffs(limit = 100): Promise<
  Array<{
    id: string;
    runId: string | null;
    trackName: string;
    genreTags: string[];
    structuredDiff: AnnotationDiff;
    editDistanceRatio: number;
    finalOutput: string;
    initialAiOutput?: string | null;
  }>
> {
  const db = getSupabaseClient();
  if (!db) return [];
  const { data, error } = await db
    .from('final_annotations')
    .select('id, run_id, track_name, genre_tags, structured_diff, edit_distance_ratio, final_output')
    .eq('analyzed_by_optimizer', false)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error || !Array.isArray(data)) return [];
  return data
    .filter((row: any) => row.structured_diff)
    .map((row: any) => ({
      id: row.id,
      runId: row.run_id ?? null,
      trackName: row.track_name,
      genreTags: row.genre_tags ?? [],
      structuredDiff: row.structured_diff as AnnotationDiff,
      editDistanceRatio: Number(row.edit_distance_ratio ?? 0),
      finalOutput: row.final_output,
    }));
}

export async function getRecentRevisions(limit = 100): Promise<
  Array<{
    revisionType: string;
    instruction: string | null;
    beforeText: string | null;
    afterText: string | null;
    accepted: boolean;
  }>
> {
  const db = getSupabaseClient();
  if (!db) return [];
  const { data, error } = await db
    .from('annotation_revisions')
    .select('revision_type, instruction, before_text, after_text, accepted')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error || !Array.isArray(data)) return [];
  return data.map((r: any) => ({
    revisionType: r.revision_type,
    instruction: r.instruction ?? null,
    beforeText: r.before_text ?? null,
    afterText: r.after_text ?? null,
    accepted: Boolean(r.accepted),
  }));
}

export async function markDiffsAnalyzed(ids: string[]): Promise<void> {
  const db = getSupabaseClient();
  if (!db || !ids.length) return;
  await db.from('final_annotations').update({ analyzed_by_optimizer: true }).in('id', ids);
}

export async function getEvalHoldoutSet(limit = 30): Promise<
  Array<{
    id: string;
    runId: string | null;
    trackName: string;
    audioDurationSec: number;
    finalOutput: string;
    initialAiOutput?: string | null;
    parsedSections: AnnotationSection[];
    parsedGlobal: GlobalMetadata;
  }>
> {
  const db = getSupabaseClient();
  if (!db) return [];
  const { data, error } = await db
    .from('final_annotations')
    .select('id, run_id, track_name, audio_duration_sec, final_output, parsed_sections, parsed_global')
    .eq('is_gold', true)
    .eq('is_eval_holdout', true)
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error || !Array.isArray(data)) return [];
  const runIds = data.map((r: any) => r.run_id).filter(Boolean);
  const runMap = new Map<string, string>();
  if (runIds.length) {
    for (const run of await initialRuns(db,runIds)) runMap.set(run.id, run.initial_ai_output);
  }
  return data.map((r: any) => ({
    id: r.id,
    runId: r.run_id ?? null,
    trackName: r.track_name,
    audioDurationSec: Number(r.audio_duration_sec ?? 0),
    finalOutput: r.final_output,
    initialAiOutput: r.run_id ? runMap.get(r.run_id) ?? null : null,
    parsedSections: r.parsed_sections ?? [],
    parsedGlobal: r.parsed_global ?? {},
  }));
}

export async function saveOptimizationJob(report: OptimizationReport & { triggeredBy: string }): Promise<string | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  const { data, error } = await db
    .from('optimization_jobs')
    .insert({
      triggered_by: report.triggeredBy,
      diffs_analyzed: report.diffsAnalyzed,
      candidate_version: report.candidateVersion,
      eval_delta: report.evalDelta,
      status: report.status,
      summary: report.summary,
    })
    .select('id')
    .single();
  if (error) return null;
  return data?.id ?? null;
}

export async function listOptimizationJobs(limit = 15) {
  const db = getSupabaseClient();
  if (!db) return [];
  const { data, error } = await db
    .from('optimization_jobs')
    .select('*')
    .order('created_at', { ascending: false })
    .limit(limit);
  if (error || !Array.isArray(data)) return [];
  return data;
}

export async function getEvolutionMetrics(): Promise<EvolutionMetrics> {
  const db = getSupabaseClient();
  if (!db) {
    return {
      supabaseConfigured: false,
      totalRuns: 0,
      totalFinalized: 0,
      totalGold: 0,
      totalHoldout: 0,
      unanalyzedDiffs: 0,
      avgEditDistanceRatio: 0,
      avgCostUsd: 0,
      avgLintScore: 0,
      topAddedInstruments: [],
      topRemovedInstruments: [],
      topRelabels: [],
      modelScorecards: [],
    };
  }
  const [{ data: runs }, { data: finals }] = await Promise.all([
    db.from('annotation_runs').select('models_used, estimated_cost_usd, initial_lint_report').order('created_at', { ascending: false }).limit(500),
    db.from('final_annotations').select('is_gold, is_eval_holdout, analyzed_by_optimizer, edit_distance_ratio, structured_diff').order('created_at', { ascending: false }).limit(500),
  ]);
  const runList = Array.isArray(runs) ? runs : [];
  const finalList = Array.isArray(finals) ? finals : [];

  const addedCounts = new Map<string, number>();
  const removedCounts = new Map<string, number>();
  const relabelCounts = new Map<string, number>();
  let totalEdit = 0;
  let totalGold = 0;
  let totalHoldout = 0;
  let unanalyzed = 0;

  for (const f of finalList) {
    if (f.is_gold) totalGold++;
    if (f.is_eval_holdout) totalHoldout++;
    if (!f.analyzed_by_optimizer) unanalyzed++;
    totalEdit += Number(f.edit_distance_ratio ?? 0);
    const diff = f.structured_diff as AnnotationDiff | null;
    if (diff) {
      for (const inst of diff.instrumentsAdded ?? []) addedCounts.set(inst, (addedCounts.get(inst) ?? 0) + 1);
      for (const inst of diff.instrumentsRemoved ?? []) removedCounts.set(inst, (removedCounts.get(inst) ?? 0) + 1);
      for (const rel of diff.sectionRelabels ?? []) {
        const key = `${rel.beforeType} -> ${rel.afterType}`;
        relabelCounts.set(key, (relabelCounts.get(key) ?? 0) + 1);
      }
    }
  }

  let totalCost = 0;
  let totalLint = 0;
  let lintCount = 0;
  const byModel = new Map<string, { runs: number; cost: number; lint: number; lintCount: number }>();

  for (const r of runList) {
    const cost = Number(r.estimated_cost_usd ?? 0);
    const lintScore = Number(r.initial_lint_report?.score ?? 0);
    totalCost += cost;
    if (lintScore > 0) {
      totalLint += lintScore;
      lintCount++;
    }
    const orch = r.models_used?.orchestrator || 'unknown';
    const entry = byModel.get(orch) ?? { runs: 0, cost: 0, lint: 0, lintCount: 0 };
    entry.runs++;
    entry.cost += cost;
    if (lintScore > 0) {
      entry.lint += lintScore;
      entry.lintCount++;
    }
    byModel.set(orch, entry);
  }

  return {
    supabaseConfigured: true,
    totalRuns: runList.length,
    totalFinalized: finalList.length,
    totalGold,
    totalHoldout,
    unanalyzedDiffs: unanalyzed,
    avgEditDistanceRatio: finalList.length ? Number((totalEdit / finalList.length).toFixed(4)) : 0,
    avgCostUsd: runList.length ? Number((totalCost / runList.length).toFixed(5)) : 0,
    avgLintScore: lintCount ? Number((totalLint / lintCount).toFixed(1)) : 0,
    topAddedInstruments: [...addedCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, count]) => ({ name, count })),
    topRemovedInstruments: [...removedCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, count]) => ({ name, count })),
    topRelabels: [...relabelCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([pair, count]) => {
        const [from, to] = pair.split(' -> ');
        return { from, to, count };
      }),
    modelScorecards: [...byModel.entries()].map(([model, stats]) => ({
      model,
      runs: stats.runs,
      avgCostUsd: Number((stats.cost / stats.runs).toFixed(5)),
      avgLintScore: stats.lintCount ? Number((stats.lint / stats.lintCount).toFixed(1)) : 0,
    })),
  };
}

export async function exportTrainingDatasetJsonl(format: 'sft' | 'dpo'): Promise<string> {
  const db = getSupabaseClient();
  if (!db) return '';
  const { data: finals, error } = await db
    .from('final_annotations')
    .select('id, run_id, track_name, audio_duration_sec, final_output, is_gold, edit_distance_ratio')
    .eq('is_gold', true)
    .order('created_at', { ascending: false })
    .limit(500);
  if (error || !Array.isArray(finals) || !finals.length) return '';

  const runIds = finals.map((f: any) => f.run_id).filter(Boolean);
  const runMap = new Map<string, any>();
  if (runIds.length) {
    for (const r of await initialRuns(db,runIds)) runMap.set(r.id, r);
  }

  const lines: string[] = [];
  for (const row of finals) {
    const run = row.run_id ? runMap.get(row.run_id) : null;
    if (format === 'sft') {
      lines.push(
        JSON.stringify({
          id: row.id,
          trackName: row.track_name,
          durationSec: row.audio_duration_sec,
          messages: [
            {
              role: 'user',
              content: JSON.stringify({
                guidance: run?.user_guidance || null,
                acousticFingerprint: run?.acoustic_fingerprint || null,
                specialistEvidence: run?.specialist_outputs || null,
              }),
            },
            {
              role: 'assistant',
              content: row.final_output,
            },
          ],
        }),
      );
    } else if (run?.initial_ai_output && run.initial_ai_output.trim() !== row.final_output.trim()) {
      lines.push(
        JSON.stringify({
          id: row.id,
          trackName: row.track_name,
          prompt: JSON.stringify({
            guidance: run.user_guidance || null,
            acousticFingerprint: run.acoustic_fingerprint || null,
            specialistEvidence: run.specialist_outputs || null,
          }),
          chosen: row.final_output,
          rejected: run.initial_ai_output,
          editDistanceRatio: Number(row.edit_distance_ratio ?? 0),
        }),
      );
    }
  }
  return lines.join('\n');
}
