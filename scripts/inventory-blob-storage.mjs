import { createClient } from '@supabase/supabase-js';
import { list as blobList } from '@vercel/blob';
import { fileURLToPath } from 'node:url';

const POLICY_PATH = 'config/paid-model-access.json';
const ADMIN_KEYS_RE = /^config\/admin-gemini-keys\/([a-f0-9]{64})\.json$/;
const PENDING_DRAFT_RE = /^config\/pending-annotations\/([^/]+)\/([a-f0-9]{64})\.json$/;
const IMPORTED_AUDIO_RE = /^music\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.mp3$/;
const DIRECT_UPLOAD_RE = /^audio\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.[a-z0-9]{2,5}$/;

export function classifyBlobPathname(pathname) {
  if (pathname === POLICY_PATH) return 'policy';
  if (ADMIN_KEYS_RE.test(pathname)) return 'admin_gemini_keys';
  if (PENDING_DRAFT_RE.test(pathname)) return 'pending_draft';
  if (IMPORTED_AUDIO_RE.test(pathname)) return 'imported_audio';
  if (DIRECT_UPLOAD_RE.test(pathname)) return 'direct_upload';
  return 'unknown';
}

function isSuspensionError(error) {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name ?? '') : '';
  const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? 0);
  const message = error instanceof Error ? error.message : String(error ?? '');
  return status === 402 || status === 403 || status === 429 || /BlobStoreSuspendedError|BlobAccessError|TooManyRequests/i.test(name) || /suspend|quota|limit|rate.?limit/i.test(message);
}

export async function inventoryStorage(options = {}) {
  const env = options.env ?? process.env;
  const scope = options.scope || env.ACES_MUSIC_DATA_SCOPE || `aces-music:${env.VERCEL_PROJECT_ID || 'j2beat'}:production`;
  const listFn = options.blobListFn ?? blobList;
  const report = {
    generatedAt: new Date().toISOString(),
    scope,
    blob: { status: 'unconfigured', totalObjects: 0, totalBytes: 0, objects: [], countsByKind: {} },
    supabase: { status: 'unconfigured', unfinalizedDraftRuns: [], tables: {}, cutover: null },
  };

  if (options.blobListFn || env.BLOB_READ_WRITE_TOKEN) {
    try {
      let cursor;
      const objects = [];
      const countsByKind = {};
      let totalBytes = 0;
      do {
        const page = await listFn({ cursor, limit: 500 });
        for (const item of page.blobs ?? []) {
          const kind = classifyBlobPathname(item.pathname);
          countsByKind[kind] = (countsByKind[kind] ?? 0) + 1;
          totalBytes += Number(item.size ?? 0);
          objects.push({
            pathname: item.pathname,
            kind,
            size: Number(item.size ?? 0),
            contentType: item.contentType ?? null,
            uploadedAt: item.uploadedAt ? new Date(item.uploadedAt).toISOString() : null,
            etag: item.etag ?? null,
          });
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      report.blob = {
        status: 'accessible',
        totalObjects: objects.length,
        totalBytes,
        objects,
        countsByKind,
      };
    } catch (error) {
      report.blob = {
        status: isSuspensionError(error) ? 'suspended' : 'error',
        error: error instanceof Error ? error.message.slice(0, 200) : 'Failed to list Blob store.',
        totalObjects: 0,
        totalBytes: 0,
        objects: [],
        countsByKind: {},
      };
    }
  }

  const db = options.supabaseClient ?? (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    : null);

  if (db) {
    report.supabase.status = 'connected';
    try {
      const runs = await db
        .from('annotation_runs')
        .select('id, created_by, track_name, audio_duration_sec, created_at, export_scope, status')
        .eq('status', 'draft')
        .order('created_at', { ascending: false })
        .limit(500);
      const finals = await db
        .from('final_annotations')
        .select('run_id')
        .not('run_id', 'is', null)
        .limit(2000);
      const finalizedRunIds = new Set((finals.data ?? []).map(row => row.run_id));
      report.supabase.unfinalizedDraftRuns = (runs.data ?? [])
        .filter(run => !finalizedRunIds.has(run.id))
        .map(run => ({
          id: run.id,
          createdBy: run.created_by,
          trackName: run.track_name,
          duration: run.audio_duration_sec,
          createdAt: run.created_at,
          scope: run.export_scope,
        }));

      for (const table of ['music_state_cutover', 'music_studio_policies', 'music_admin_gemini_keys', 'music_annotation_drafts']) {
        const res = await db.from(table).select('*', { count: 'exact', head: true }).eq('scope', scope);
        report.supabase.tables[table] = res.error ? { status: 'missing_or_error' } : { count: res.count ?? 0 };
      }

      const cutover = await db.from('music_state_cutover').select('*').eq('scope', scope).maybeSingle();
      report.supabase.cutover = cutover.error ? null : cutover.data;
    } catch (error) {
      report.supabase.status = 'error';
      report.supabase.error = error instanceof Error ? error.message.slice(0, 200) : 'Supabase query failed.';
    }
  }

  return report;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const scopeIdx = args.indexOf('--scope');
  const scope = scopeIdx >= 0 ? args[scopeIdx + 1] : undefined;
  const report = await inventoryStorage({ scope });
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`Inventory scope: ${report.scope}`);
    console.log(`Vercel Blob: ${report.blob.status} (${report.blob.totalObjects} objects, ${report.blob.totalBytes} bytes)`);
    if (Object.keys(report.blob.countsByKind).length) {
      console.log('  Counts by kind:', JSON.stringify(report.blob.countsByKind));
    }
    if (report.blob.error) console.log(`  Note: ${report.blob.error}`);
    console.log(`Supabase: ${report.supabase.status}`);
    console.log(`  Unfinalized draft runs: ${report.supabase.unfinalizedDraftRuns.length}`);
    console.log('  Durable state tables:', JSON.stringify(report.supabase.tables));
    console.log('  Cutover row:', JSON.stringify(report.supabase.cutover));
  }
  if (report.blob.status === 'suspended' || report.blob.status === 'error') {
    process.exitCode = 2;
  }
}
