import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { CacheOperation, CacheReport, MusicCacheAdmin, MusicCacheSettings } from '../shared/musicCache.js';
import { GLOBAL_MATRIX_FIELDS, globalTags, unavailableFieldTags } from '../shared/globalMatrix.js';
import { parseAnnotation } from '../shared/annotationParser.js';
import { lintAnnotation } from '../shared/annotationLint.js';
import { attachResearch, safeSourceUrl, splitResearch, type ResearchReport } from '../shared/research.js';
import { geminiApiKeys, adminGeminiKeyContext, geminiKeyContext, paidGeminiApiKey } from './apiKeys.js';
import { CACHE_VERSIONS } from './musicCacheVersions.js';
import { emptyRunUsage, runUsage } from './runUsage.js';
import { getSupabaseClient, saveInitialRun } from './supabase.js';

export const CACHE_DEFAULTS: MusicCacheSettings = {
  enabled: true, evidence_days: 90, research_days: 90, result_days: 180, budget_bytes: 1_000_000_000,
};
type Kind = keyof typeof CACHE_VERSIONS;
type Row = {
  kind: Kind;
  audio_sha: string | null;
  source_run_id: string | null;
  payload: any;
  ready: boolean;
  created_at: string;
  expires_at: string;
  bytes: number;
};
type SourceRun = {
  id: string; initial_ai_output: string; specialist_outputs: any; cache_source_run_id: string | null;
  cache_report?: CacheReport | null; created_by: string; models_used?: Record<string, string>;
};
export type CachedEvidence = { pipeline: 'swarm' | 'legacy'; observations: Record<string, unknown> };
export type CacheContext = {
  account: string;
  project: string;
  settings: MusicCacheSettings | null;
  started: number;
  operation: CacheOperation;
  audio?: string;
  assignment?: string;
  force?: boolean;
  researchHint?: string;
  allowAudioReuse?: boolean;
  evidence?: CachedEvidence;
  evidenceKey?: string;
  evidenceProfile?: {guidance: string; assignment: string; filenameHint: string};
  cacheSeen?: boolean;
  researchFallback?: ResearchReport;
  reused: Set<string>;
  regenerated: Set<string>;
  origin?: Row;
  avoided?: number;
};

export const musicCacheContext = new AsyncLocalStorage<CacheContext>();
const dayMs = 86_400_000;

async function cacheRequest<T>(query: PromiseLike<T> | undefined, timeout = 1800): Promise<T | undefined> {
  if (!query) return undefined;
  const request = query as PromiseLike<T> & {abortSignal?:(signal:AbortSignal)=>PromiseLike<T>};
  return request.abortSignal ? await request.abortSignal(AbortSignal.timeout(timeout)) : await request;
}

export function hashAudio(data: string) {
  const hash = createHash('sha256');
  // Decode in base64-aligned chunks to avoid a second full-size audio buffer.
  for (let offset = 0; offset < data.length; offset += 262144) {
    hash.update(Buffer.from(data.slice(offset, offset + 262144), 'base64'));
  }
  return hash.digest('hex');
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, item]) => [key, stableValue(item)]));
}

export function cacheDigest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

export function identityHint(filename: string) {
  const title = filename.replace(/\.[a-z0-9]{2,5}$/i, '').trim().toLowerCase().replace(/\s+/g, ' ');
  // A generic renamed file is not an identity claim. Preserve explicit artist/title and version clues.
  return /\s[-–—]\s|\b(?:remix|remaster(?:ed)?|live|acoustic|edit|version|cover|instrumental)\b/.test(title) ? title : '';
}

export function providerIdentity(includeResearchPolicy = true) {
  const key = process.env.MUSIC_CACHE_SCOPE_SECRET || process.env.ADMIN_PASSWORD || process.env.USER_PASSWORD || 'local-music-cache';
  const identity = [geminiApiKeys(), paidGeminiApiKey(), geminiKeyContext.getStore(), process.env.OPENROUTER_API_KEY];
  return [
    process.env.AI_PRIMARY_PROVIDER || 'gemini', process.env.OPENROUTER_MODEL || '',
    Boolean(adminGeminiKeyContext.getStore()), includeResearchPolicy ? groundedReuseAllowed() : null,
    createHmac('sha256', key).update(JSON.stringify(identity)).digest('hex'),
  ];
}

export function groundedReuseAllowed() {
  // Enabled only for deployments whose Google agreement permits persistent reuse.
  return process.env.MUSIC_CACHE_ALLOW_GROUNDED_REUSE === 'true';
}

const dbKey = (hash: string) => '\\x' + hash;
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validUuid = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value);
export const musicCacheProject = () => `aces-music:${process.env.VERCEL_PROJECT_ID || 'j2beat'}:${process.env.VERCEL_ENV || (process.env.VERCEL ? 'production' : 'development')}`;

export async function cacheSettings(project = musicCacheProject()): Promise<MusicCacheSettings | null> {
  const db = getSupabaseClient();
  if (!db) return null;
  try {
    const { data, error } = await cacheRequest(db.from('music_cache_config').select('enabled,evidence_days,research_days,result_days,budget_bytes').eq('project', project).maybeSingle()) ?? {};
    return error ? null : {...CACHE_DEFAULTS, ...data};
  } catch { return null; }
}

export async function withCacheUsage<T>(account: string, operation: CacheOperation, run: (context: CacheContext) => Promise<T>) {
  const context: CacheContext = {
    account, project: musicCacheProject(), settings: null, operation, started: Date.now(), reused: new Set(), regenerated: new Set(),
  };
  context.settings = await cacheSettings(context.project);
  return musicCacheContext.run(context, () => runUsage.run(emptyRunUsage(), async () => {
      try { return await run(context); }
      finally {
        const report = buildCacheReport(context);
        const db = getSupabaseClient();
        if (context.settings && db) {
          try {
            await cacheRequest(db.rpc('record_music_cache_usage', {p_project: context.project, p_operation: context.operation,
              p_metrics: {...report, hit: context.reused.size ? 1 : 0}}));
          } catch { /* Metrics cannot block analysis. */ }
        }
      }
  }));
}

export function buildCacheReport(context: CacheContext): CacheReport {
  const usage = runUsage.getStore() ?? emptyRunUsage();
  const cached = Math.min(usage.tokens.inputTokens, usage.tokens.cachedInputTokens);
  const searchRate = Number(process.env.MUSIC_CACHE_SEARCH_USD_PER_1000);
  const storageRate = Number(process.env.MUSIC_CACHE_STORAGE_USD_PER_GB_MONTH);
  const days = context.origin ? Math.max(0, (Date.parse(context.origin.expires_at) - Date.now()) / dayMs) : 0;
  const status = context.force || context.settings?.enabled === false ? 'bypassed' : !context.settings ? 'unavailable'
    : context.reused.size ? (usage.modelCalls ? 'partial' : 'hit') : context.operation === 'new_audio' ? 'fresh' : 'miss';
  return {
    operation: context.operation, status, reused: [...context.reused], regenerated: [...context.regenerated],
    originalAt: context.origin?.created_at, expiresAt: context.origin?.expires_at, bytes: context.origin?.bytes,
    durationMs: Date.now() - context.started, modelCalls: usage.modelCalls, audioRequests: usage.audioRequests, searchRequests: usage.searchRequests,
    inputTokens: usage.tokens.inputTokens, cachedInputTokens: cached, uncachedInputTokens: usage.tokens.inputTokens - cached,
    outputTokens: usage.tokens.outputTokens, generationUsd: usage.cost, partialUsage: usage.partial || usage.unmetered > 0,
    searchUsd: Number.isFinite(searchRate) && searchRate >= 0 ? searchRate * usage.searchRequests / 1000 : undefined,
    storageUsd: context.origin && Number.isFinite(storageRate) && storageRate >= 0 ? context.origin.bytes / 1e9 * days / 30 * storageRate : undefined,
    avoidedUsd: context.avoided == null ? undefined : Math.max(0, context.avoided - usage.cost),
  };
}

const enabled = (context: CacheContext) => !!context.settings?.enabled && !context.force;
const fields = 'kind,audio_sha,source_run_id,payload,ready,created_at,expires_at,bytes';
function baseQuery(context: CacheContext) {
  return getSupabaseClient()?.from('music_cache_entries');
}

export function componentKey(context: CacheContext, kind: Kind, input: unknown) {
  return cacheDigest([kind, CACHE_VERSIONS[kind], context.assignment ?? '', input]);
}

export async function readCache(context: CacheContext, kind: Kind, key: string): Promise<Row | null> {
  if (!enabled(context)) return null;
  try {
    const { data, error } = await cacheRequest(baseQuery(context)?.select(fields).eq('project', context.project).eq('account', context.account)
      .eq('cache_key', dbKey(key)).eq('kind', kind).eq('version', CACHE_VERSIONS[kind]).eq('ready', true)
      .gt('expires_at', new Date().toISOString()).maybeSingle()) ?? {};
    return error || !data ? null : data as Row;
  } catch { return null; }
}

async function touchCache(context: CacheContext, kind: Kind, key: string) {
  try {
    await baseQuery(context)?.update({accessed_at: new Date().toISOString()})
      .eq('project', context.project).eq('account', context.account).eq('cache_key', dbKey(key)).eq('kind', kind);
  } catch { /* Non-blocking LRU timestamp. */ }
}

export async function markReuse(context: CacheContext, kind: Kind, key: string, row: Row, label: string) {
  context.reused.add(label);
  context.origin ??= row;
  await touchCache(context,kind,key);
}

function expires(days: number) { return new Date(Date.now() + days * dayMs).toISOString(); }

export async function writeCache(context: CacheContext, kind: Kind, key: string, days: number, options: {payload?: unknown; runId?: string | null}) {
  if (!enabled(context)) return;
  const payload = options.payload ?? null;
  if (Buffer.byteLength(JSON.stringify(payload)) > 200_000) return;
  try {
    const now = new Date().toISOString();
    await baseQuery(context)?.upsert({
      project: context.project, account: context.account, cache_key: dbKey(key), kind, version: CACHE_VERSIONS[kind],
      audio_sha: context.audio ? dbKey(context.audio) : null, source_run_id: options.runId ?? null, payload,
      created_at: now, accessed_at: now, expires_at: expires(days), ready: true,
    }, {onConflict:'project,account,cache_key'});
  } catch { /* Non-blocking cache write. */ }
}

export async function ownedSource(context: CacheContext, runId: string): Promise<SourceRun | null> {
  if (!validUuid(runId)) return null;
  const db = getSupabaseClient();
  if (!db) return null;
  try {
    const get = (id: string) => db.from('annotation_runs')
      .select('id,created_by,initial_ai_output,specialist_outputs,cache_source_run_id,models_used,cache_report')
      .eq('id', id).eq('created_by', context.account).maybeSingle();
    const {data,error} = await get(runId);
    if (error || !data) return null;
    if (!data.cache_source_run_id) return data as SourceRun;
    const source = await get(data.cache_source_run_id);
    return !source.error && source.data ? source.data as SourceRun : null;
  } catch { return null; }
}

export function verifiedResearch(report: ResearchReport | undefined): report is ResearchReport {
  return report?.status === 'grounded' && Boolean(report.summary.trim()) && Boolean(report.sources.length)
    && report.sources.every(source => Boolean(safeSourceUrl(source.url)));
}

export function reusableResult(text: string, duration: number, audioOnly = false) {
  const { annotation, research, audioQaIncomplete } = splitResearch(text);
  if (audioQaIncomplete || (audioOnly ? research?.status === 'grounded' : !verifiedResearch(research))) return false;
  const parsed = parseAnnotation(annotation);
  if (!parsed.sections.length || GLOBAL_MATRIX_FIELDS.some(field => !parsed.globalMetadata[field.descriptionKey]?.trim())) return false;
  return GLOBAL_MATRIX_FIELDS.every(({descriptionKey,tagKey}) =>
    globalTags(parsed.globalMetadata[tagKey]).length > 0 || unavailableFieldTags(descriptionKey, parsed.globalMetadata[descriptionKey])) &&
    !lintAnnotation(text, duration).issues.some(issue => issue.severity === 'error' || issue.code === 'GLOBAL_TAG_NOT_EXPLAINED');
}

export async function corpusVersion() {
  const db = getSupabaseClient();
  if (!db) return null;
  try {
    const [playbook, gold] = await Promise.all([
      db.from('swarm_playbooks').select('version,updated_at:approved_at,learned_rules,cliche_blocklist,instrument_confusions,role_routing')
        .eq('status', 'active').order('version', {ascending:false}).limit(1).maybeSingle(),
      db.from('final_annotations').select('updated_at', {count:'exact'}).eq('is_gold', true)
        .eq('is_eval_holdout', false).order('updated_at', {ascending:false}).limit(1),
    ]);
    return playbook.error || gold.error ? null : cacheDigest([playbook.data, gold.count, gold.data]);
  } catch { return null; }
}

export async function prepareAudio(context: CacheContext, audio: string, options: {
  mode: string; model: string; guidance: string; filename: string; duration: number; simplified: boolean; accurate: boolean;
  fingerprint?: unknown; force?: boolean; assignment?: string; mimeType?: string;
}) {
  context.audio = audio;
  context.force = options.force;
  context.assignment = options.assignment;
  context.researchHint = cacheDigest([identityHint(options.filename),options.guidance]);
  context.evidenceProfile = {
    guidance:cacheDigest(options.guidance), assignment:cacheDigest(options.assignment ?? ''), filenameHint:identityHint(options.filename),
  };
  if (!enabled(context)) return null;
  try {
    const {data,error} = await baseQuery(context)?.select('kind,source_run_id').eq('project', context.project).eq('account', context.account)
      .eq('audio_sha', dbKey(audio)).eq('ready', true).gt('expires_at', new Date().toISOString()).limit(12) ?? {};
    if (error) return null;
    context.cacheSeen = !!data?.length;
    context.allowAudioReuse = context.cacheSeen;
    if (context.cacheSeen) context.operation = data?.some(row => row.kind === 'result') ? 'duplicate_audio' : 'retry_audio';
  } catch { return null; }
  const {mode, model, guidance, duration, simplified, accurate, fingerprint} = options;
  const identity = [audio, mode, model, guidance, duration, context.researchHint, options.mimeType];
  context.evidenceKey = componentKey(context, 'evidence', [identity, providerIdentity(false), mode === 'legacy' ? [simplified,accurate] : null, fingerprint]);
  const listening = context.cacheSeen ? await readCache(context, 'evidence', context.evidenceKey) : null;
  if (listening) {
    const source = listening.source_run_id ? await ownedSource(context, listening.source_run_id) : null;
    const observations = listening.payload?.observations ?? source?.specialist_outputs;
    if (observations && listening.payload?.pipeline) {
      context.evidence = {pipeline: listening.payload.pipeline, observations};
      context.researchFallback = source && splitResearch(source.initial_ai_output).research;
      context.origin = listening;
      await touchCache(context,'evidence',context.evidenceKey);
    }
  }
  const corpus = mode === 'legacy' ? 'legacy' : await corpusVersion();
  const resultKey = corpus ? componentKey(context, 'result', [identity, providerIdentity(), simplified, accurate, fingerprint, corpus]) : null;
  return resultKey;
}

export async function reuseCompleteRun(context: CacheContext, key: string, trackName: string, duration: number, mode: any) {
  if (!context.cacheSeen) return null;
  const row = await readCache(context, 'result', key);
  if (!row?.source_run_id || !row.payload?.complete || Date.now() - Date.parse(row.created_at) >= context.settings!.research_days * dayMs) return null;
  const source = await ownedSource(context, row.source_run_id);
  if (!source) return null;
  const report = splitResearch(source.initial_ai_output).research;
  const audioOnly = row.payload.audioOnly === true && source.cache_report?.searchRequests === 0;
  if (!reusableResult(source.initial_ai_output,duration,audioOnly)) return null;
  if (!audioOnly && (!groundedReuseAllowed() || !report?.researchedAt ||
    Date.now() - Date.parse(report.researchedAt) >= context.settings!.research_days * dayMs)) return null;
  context.avoided = source.cache_report?.generationUsd;
  context.origin = row;
  await markReuse(context, 'result', key, row, 'Completed annotation');
  if (!audioOnly) context.reused.add('Verified research');
  const runId = await saveInitialRun({
    createdBy: context.account, trackName, audioDurationSec: duration, swarmMode: mode, initialAiOutput: source.initial_ai_output,
    initialLintReport: lintAnnotation(source.initial_ai_output, duration), segmentConfidence: [], playbookVersion: 1,
    modelsUsed: source.models_used ?? {}, tokenUsage: {inputTokens:0,cachedInputTokens:0,outputTokens:0}, estimatedCostUsd: 0,
    cacheSourceRunId: source.id, cacheReport: buildCacheReport(context),
  });
  if (!runId) {
    context.reused.clear();
    context.avoided = undefined;
    return null;
  }
  return {text: audioOnly ? source.initial_ai_output : attachResearch(source.initial_ai_output,{...report!,fromCache:true}), runId};
}

export async function retainAudioCache(context: CacheContext, key: string | null, result?: {text: string; runId: string | null}, duration = 0) {
  if (!enabled(context) || !context.settings) return;
  if (context.evidence && context.evidenceKey && !context.reused.has('Listening evidence')) {
    const snapshot = {pipeline: context.evidence.pipeline, profile:context.evidenceProfile,
      ...(result?.runId ? {} : {observations: context.evidence.observations})};
    await writeCache(context, 'evidence', context.evidenceKey, context.settings.evidence_days, {payload:snapshot, runId:result?.runId});
  }
  if (key && result?.runId) {
    const audioOnly = runUsage.getStore()?.searchRequests === 0 && !geminiApiKeys().length && !geminiKeyContext.getStore() && !groundedReuseAllowed();
    const complete = (audioOnly || groundedReuseAllowed()) && reusableResult(result.text,duration,audioOnly);
    await writeCache(context, 'result', key, context.settings.result_days, {runId:result.runId, payload:{complete,audioOnly}});
  }
}

export async function evidenceForRevision(context: CacheContext, runId: unknown, audio?: string, options?: {
  currentText?:string; guidance?:string; filename?:string;
}) {
  context.audio = audio;
  if (!enabled(context)) return;
  const source = validUuid(runId) ? await ownedSource(context, runId) : null;
  if (!source && !audio) return;
  try {
    let query = baseQuery(context)?.select(fields).eq('project', context.project).eq('account', context.account)
      .eq('kind','evidence').eq('version', CACHE_VERSIONS.evidence).eq('ready',true).gt('expires_at',new Date().toISOString());
    if (source) query = query?.eq('source_run_id', source.id);
    if (audio) query = query?.eq('audio_sha',dbKey(audio));
    const {data,error} = await query?.order('created_at',{ascending:false}).limit(1).maybeSingle() ?? {};
    if (error || !data) return;
    const row = data as Row;
    const profile = row.payload?.profile;
    const hint = identityHint(options?.filename ?? '');
    if (profile && (profile.assignment !== cacheDigest(context.assignment ?? '') ||
      (options?.guidance && profile.guidance !== cacheDigest(options.guidance)) ||
      (hint && hint !== profile.filenameHint))) return;
    const record = source ?? (row.source_run_id ? await ownedSource(context, row.source_run_id) : null);
    const observations = row.payload?.observations ?? record?.specialist_outputs;
    if (!observations || !row.payload?.pipeline) return;
    context.audio = row.audio_sha?.slice(2);
    context.evidence = {pipeline:row.payload.pipeline, observations};
    const report = record && splitResearch(record.initial_ai_output).research;
    const songIdentity = (text: string) => {
      const {songBy,songTitle} = parseAnnotation(text).globalMetadata;
      return [songTitle,songBy].map(part=>part?.trim().toLowerCase() ?? '').join('\0');
    };
    const currentText = options?.currentText;
    const identityChanged = record && currentText && songIdentity(currentText) !== songIdentity(record.initial_ai_output);
    if (identityChanged) {
      context.researchHint = cacheDigest([context.researchHint,songIdentity(currentText)]);
      context.allowAudioReuse = false;
      return;
    }
    if (groundedReuseAllowed() && report?.researchedAt &&
      Date.now() - Date.parse(report.researchedAt) <= context.settings!.research_days * dayMs && verifiedResearch(report)) context.researchFallback = report;
    context.origin = row;
    context.allowAudioReuse = true;
  } catch { /* Scoped revisions can use the original audio. */ }
}

export class RevisionInProgress extends Error {}
export async function cacheRevision<T extends object>(context: CacheContext, identity: unknown, generate: () => Promise<T>, valid: (value: T) => boolean) {
  if (!enabled(context) || !context.settings) return generate();
  const key = componentKey(context,'revision',[providerIdentity(),context.audio,identity]);
  let invalid = false;
  const cached = async () => {
    const hit = await readCache(context,'revision',key);
    if (!hit) return null;
    const value = hit.payload.value as T;
    try { invalid = !value || !valid(value); } catch { invalid = true; }
    if (invalid) return null;
    context.avoided = hit.payload.generationUsd;
    await markReuse(context,'revision',key,hit,'Identical revision');
    return value;
  };
  const hit = await cached();
  if (hit) return hit;
  if (invalid) return generate();
  const db = getSupabaseClient();
  const lease = randomUUID();
  let claimed: boolean;
  try {
    const result = await cacheRequest(db?.rpc('claim_music_revision',{
      p_project:context.project,p_account:context.account,p_key:dbKey(key),p_audio:context.audio ? dbKey(context.audio) : null,
      p_version:CACHE_VERSIONS.revision,p_lease:lease,
    }));
    if (!result || result.error) return generate();
    claimed = result.data === true;
  } catch { return generate(); }
  if (!claimed) {
    for (let i=0; i<5; i++) {
      await new Promise(resolve=>setTimeout(resolve,400));
      const value = await cached();
      if (value) return value;
      if (invalid) return generate();
    }
    throw new RevisionInProgress('An identical revision is pending. Retry shortly, or choose a fresh revision.');
  }
  const owned = () => baseQuery(context)?.update({expires_at:new Date().toISOString()})
    .eq('project',context.project).eq('account',context.account).eq('cache_key',dbKey(key)).eq('lease',lease);
  let published = false;
  try {
    const value = await generate();
    if (valid(value)) {
      const payload = {value,generationUsd:runUsage.getStore()?.cost ?? 0};
      if (Buffer.byteLength(JSON.stringify(payload)) <= 200_000) {
        try {
          const result = await baseQuery(context)?.update({payload,ready:true,lease:null,expires_at:expires(context.settings.evidence_days)})
            .eq('project',context.project).eq('account',context.account).eq('cache_key',dbKey(key)).eq('lease',lease);
          published = !!result && !result.error;
        } catch { /* Revision is usable without a cache write. */ }
      }
    }
    return value;
  } finally {
    if (!published) await Promise.resolve(owned()).catch(() => {});
  }
}

export async function cleanMusicCache(expiredOnly = false) {
  const result = await getSupabaseClient()?.rpc('clean_music_cache',{
    p_project:musicCacheProject(),p_versions:CACHE_VERSIONS,p_expired_only:expiredOnly,
  });
  return result && !result.error ? Number(result.data) : null;
}

export async function musicCacheAdmin(): Promise<MusicCacheAdmin | null> {
  const db = getSupabaseClient();
  const project = musicCacheProject();
  const settings = await cacheSettings(project);
  if (!db || !settings) return null;
  const [stats, songs] = await Promise.all([
    db.rpc('music_cache_stats',{p_project:project}),
    db.from('music_cache_entries').select('account,audio_sha,source_run_id,expires_at,annotation_runs(track_name)')
      .eq('project',project).eq('kind','result').eq('ready',true).gt('expires_at',new Date().toISOString())
      .order('created_at',{ascending:false}).limit(50),
  ]);
  if (stats.error || songs.error) return null;
  return {settings,stats:stats.data,songs:(songs.data ?? []).map(row=>({
    account:row.account,trackName:(Array.isArray(row.annotation_runs) ? row.annotation_runs[0] : row.annotation_runs)?.track_name || 'Untitled',
    audioHash:row.audio_sha?.slice(2),runId:row.source_run_id,expiresAt:row.expires_at,
  })).filter(row=>row.audioHash && row.runId)};
}

export async function updateMusicCache(params: any) {
  const db = getSupabaseClient();
  const project = musicCacheProject();
  if (!db) return false;
  if (params.action === 'invalidate' && validHash(params.audioHash) && typeof params.account === 'string' && params.account.length <= 80) {
    const {error} = await db.from('music_cache_entries').delete().eq('project',project).eq('account',params.account).eq('audio_sha',dbKey(params.audioHash));
    return !error;
  }
  if (params.action === 'cleanup') return (await cleanMusicCache(true)) !== null;
  if (params.action !== 'settings') return false;
  const {enabled,evidence_days,research_days,result_days,budget_bytes} = params;
  const between = (value: number,min:number,max:number) => Number.isInteger(value) && value >= min && value <= max;
  if (typeof enabled !== 'boolean' || !between(evidence_days,1,365) || !between(research_days,1,90) ||
    !between(result_days,1,365) || !between(budget_bytes,1_000_000,10_000_000_000)) return false;
  const {error} = await db.from('music_cache_config').upsert({project,enabled,evidence_days,research_days,result_days,budget_bytes});
  if (error) return false;
  // Apply shorter retention to existing material and roll the budget back on the maintenance schedule.
  for (const [kinds,days] of [[['research'],research_days],[['evidence','revision'],evidence_days],[['result'],result_days]] as const) {
    for (const kind of kinds) {
      // SQL applies a per-row cap based on the original creation date.
      await db.rpc('shorten_music_cache_retention',{p_project:project,p_kind:kind,p_days:days});
    }
  }
  return true;
}
