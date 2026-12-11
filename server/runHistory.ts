import type { RunHistoryPage, RunHistoryRow } from '../shared/runHistory.js';
import { getSupabaseClient } from './supabase.js';

const pageSize = 40;
// Keep the database's sub-millisecond timestamp precision across pages.
export function readRunCursor(value: unknown) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > 150) throw Error('Invalid history cursor');
  const [date, id, extra] = value.split('|');
  if (extra !== undefined || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.test(date) ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id ?? '')) throw Error('Invalid history cursor');
  return {date, id};
}

export async function listRunHistory(account: string | null, cursor: ReturnType<typeof readRunCursor>): Promise<RunHistoryPage> {
  const db = getSupabaseClient();
  if (!db) throw Error('The annotation database is not connected.');
  const runQuery = (cacheColumn: boolean) => db.from('annotation_runs').select('id,created_at,created_by,track_name,swarm_mode,estimated_cost_usd,token_usage,status,final_annotations(finalized_by,track_name)' + (cacheColumn ? ',cache_report' : ''));
  let runs = runQuery(true);
  let legacy = runQuery(false);
  let finals = db.from('final_annotations').select('id,created_at,track_name,finalized_by').is('run_id', null);
  if (account !== null) {
    runs = runs.eq('created_by', account);
    legacy = legacy.eq('created_by', account);
    finals = finals.eq('finalized_by', account);
  }
  if (cursor) {
    const older = `created_at.lt.${cursor.date},and(created_at.eq.${cursor.date},id.lt.${cursor.id})`;
    runs = runs.or(older);
    legacy = legacy.or(older);
    finals = finals.or(older);
  }
  let [r, f] = await Promise.all([
    runs.order('created_at', {ascending:false}).order('id', {ascending:false}).limit(pageSize + 1),
    finals.order('created_at', {ascending:false}).order('id', {ascending:false}).limit(pageSize + 1),
  ]);
  if (r.error?.code === '42703' || r.error?.code === 'PGRST204') {
    r = await legacy.order('created_at',{ascending:false}).order('id',{ascending:false}).limit(pageSize+1);
  }
  if (r.error || f.error) throw Error('Could not load annotation history.');
  const rows: RunHistoryRow[] = (r.data ?? []).map((row: any) => {
    // A UNIQUE foreign key is a one-to-one embed in PostgREST.
    const final = Array.isArray(row.final_annotations) ? row.final_annotations[0] : row.final_annotations;
    const cost = Number(row.estimated_cost_usd);
    const metered = Number(row.token_usage?.inputTokens) > 0 || Number(row.token_usage?.outputTokens) > 0;
    return {id:row.id, createdAt:row.created_at, trackName:final?.track_name || row.track_name,
      account:row.created_by, finalizedBy:final?.finalized_by ?? null, mode:row.swarm_mode,
      finalized:Boolean(final) || row.status === 'finalized', partialCost:row.token_usage?.partial === true,
      cache:row.cache_report ?? undefined,
      estimatedCostUsd:row.estimated_cost_usd != null && Number.isFinite(cost) && (cost > 0 || metered || row.cache_report?.status === 'hit') ? cost : null};
  });
  for (const row of f.data ?? []) rows.push({id:row.id, createdAt:row.created_at, trackName:row.track_name,
    account:null, finalizedBy:row.finalized_by, mode:null, finalized:true, estimatedCostUsd:null, partialCost:false});
  rows.sort((a,b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  return {rows:page, next:last && rows.length > pageSize ? last.createdAt + '|' + last.id : null};
}
