import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import {
  decryptKeySettings,
  encryptKeySettings,
  getAdminGeminiKey,
  getAdminGeminiKeyForStatus,
  getAdminGeminiKeySettings,
  resetAdminGeminiKeysForTests,
  storePathForAccount,
  updateAdminGeminiKeySettings,
} from '../server/adminGeminiKeys.ts';
import {
  beginAnnotation,
  clearPendingAnnotation,
  getPendingAnnotation,
  keepAnnotationDraft,
  releaseAnnotation,
  resetAnnotationDraftForTests,
} from '../server/annotationDraft.ts';
import { sessionCookie } from '../server/auth.ts';
import {
  assertBlobCircuitClosed,
  getBlobCircuitStats,
  isBlobCircuitOpen,
  recordBlobFailure,
  recordBlobSuccess,
  resetBlobCircuitForTests,
} from '../server/blobCircuitBreaker.ts';
import {
  getPaidModelPolicy,
  resetPaidModelPolicyForTests,
  resolveEnabledSwarmMode,
  setPaidModelPolicy,
} from '../server/paidModelPolicy.ts';
import { setSupabaseClientForTests } from '../server/supabase.ts';

const originalEnv = { ...process.env };
process.env.USER_PASSWORD = 'test-user-pw';
process.env.ADMIN_PASSWORD = 'test-admin-encryption-secret';
process.env.ACES_MUSIC_DATA_SCOPE = 'aces-music:test:production';
process.env.ACES_STATE_BACKEND = 'supabase';
process.env.ACES_STATE_REQUIRE_CUTOVER = 'true';
delete process.env.ACES_LEGACY_BLOB_STATE_READS;
delete process.env.ACES_LEGACY_BLOB_FALLBACK;

function createPgliteAdapter(db: PGlite, counters: { policySelects: number; keySelects: number }) {
  const from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let columns = '*';
    let op: 'select' | 'insert' | 'upsert' | 'update' = 'select';
    let payload: Record<string, unknown> = {};
    let conflictCols = '';
    const isNullCols: string[] = [];

    const execute = async () => {
      if (op === 'select') {
        if (table === 'music_studio_policies') counters.policySelects++;
        if (table === 'music_admin_gemini_keys') counters.keySelects++;
        const clauses: string[] = [];
        const params: unknown[] = [];
        for (const [k, v] of filters) {
          params.push(v);
          clauses.push(`${k} = $${params.length}`);
        }
        for (const k of isNullCols) clauses.push(`${k} is null`);
        const where = clauses.length ? ` where ${clauses.join(' and ')}` : '';
        const res = await db.query(`select ${columns} from public.${table}${where}`, params);
        return { data: res.rows, error: null };
      }
      if (op === 'insert' || op === 'upsert') {
        const keys = Object.keys(payload);
        const vals = keys.map(k => payload[k]);
        const placeholders = keys.map((_, i) => `$${i + 1}`);
        const conflict = op === 'upsert' && conflictCols
          ? ` on conflict (${conflictCols}) do update set ${keys.map(k => `${k} = excluded.${k}`).join(', ')}`
          : '';
        const res = await db.query(
          `insert into public.${table} (${keys.join(', ')}) values (${placeholders.join(', ')})${conflict} returning *`,
          vals,
        );
        return { data: res.rows, error: null };
      }
      return { data: [], error: null };
    };

    const builder: any = {
      select(c = '*') { columns = c; return builder; },
      eq(k: string, v: unknown) { filters.push([k, v]); return builder; },
      is(k: string, v: null) { if (v === null) isNullCols.push(k); return builder; },
      insert(p: Record<string, unknown>) { op = 'insert'; payload = p; return builder; },
      upsert(p: Record<string, unknown>, opts?: { onConflict?: string }) { op = 'upsert'; payload = p; conflictCols = opts?.onConflict ?? ''; return builder; },
      async maybeSingle() {
        const res = await execute();
        return { data: res.data[0] ?? null, error: res.error };
      },
      async single() {
        const res = await execute();
        return { data: res.data[0] ?? null, error: res.error };
      },
      then(onFulfilled: any, onRejected: any) {
        return execute().then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  return {
    from,
    async rpc(name: string, args: Record<string, unknown>) {
      try {
        if (name === 'cas_music_studio_policy') {
          const res = await db.query<{ r: any }>(
            `select public.cas_music_studio_policy($1, $2, $3, $4, $5, $6) as r`,
            [args.p_scope, args.p_expected_version, args.p_swarm_mode, args.p_disabled_modes, args.p_updated_by, args.p_mark_ready],
          );
          return { data: res.rows[0].r, error: null };
        }
        if (name === 'cas_music_admin_gemini_keys') {
          const res = await db.query<{ r: any }>(
            `select public.cas_music_admin_gemini_keys($1, $2, $3, $4, $5::jsonb, $6) as r`,
            [args.p_scope, args.p_account_hash, args.p_expected_version, args.p_encryption_salt, JSON.stringify(args.p_ciphertext), args.p_key_count],
          );
          return { data: res.rows[0].r, error: null };
        }
        if (name === 'claim_music_annotation_slot') {
          const res = await db.query<{ r: any }>(
            `select public.claim_music_annotation_slot($1, $2, $3, $4, $5, $6) as r`,
            [args.p_scope, args.p_account_hash, args.p_account_name, args.p_slot_id, args.p_lease_ms, args.p_allow_replace_draft_id],
          );
          return { data: res.rows[0].r, error: null };
        }
        if (name === 'save_music_annotation_draft') {
          const res = await db.query<{ r: any }>(
            `select public.save_music_annotation_draft($1, $2, $3, $4, $5::jsonb) as r`,
            [args.p_scope, args.p_account_hash, args.p_slot_id, args.p_expected_version, JSON.stringify(args.p_draft_payload)],
          );
          return { data: res.rows[0].r, error: null };
        }
        if (name === 'release_music_annotation_slot') {
          const res = await db.query<{ r: boolean }>(
            `select public.release_music_annotation_slot($1, $2, $3, $4) as r`,
            [args.p_scope, args.p_account_hash, args.p_slot_id, args.p_expected_version],
          );
          return { data: res.rows[0].r, error: null };
        }
        if (name === 'clear_music_annotation_draft') {
          const res = await db.query<{ r: boolean }>(
            `select public.clear_music_annotation_draft($1, $2, $3) as r`,
            [args.p_scope, args.p_account_hash, args.p_draft_id],
          );
          return { data: res.rows[0].r, error: null };
        }
        throw new Error(`Unknown RPC: ${name}`);
      } catch (error) {
        return { data: null, error };
      }
    },
  };
}

const db = new PGlite();
const migration = (f: string) => readFileSync(new URL('../supabase/migrations/' + f, import.meta.url), 'utf8');
const counters = { policySelects: 0, keySelects: 0 };

try {
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  const base = migration('001_swarm_learning.sql')
    .split('-- Vector similarity search')[0]
    .replace(/CREATE EXTENSION IF NOT EXISTS vector;/, '')
    .replace(/embedding vector\(768\)/, 'embedding float[]')
    .replace(/^CREATE INDEX.*hnsw.*$/m, '');
  await db.exec(base);
  await db.exec(migration('20261211200210_selective_music_cache.sql'));
  await db.exec(migration('20261211204000_batch_annotation_export.sql'));
  await db.exec(migration('20261226180000_durable_state_storage.sql'));

  setSupabaseClientForTests(createPgliteAdapter(db, counters) as any);
  resetPaidModelPolicyForTests();
  resetAdminGeminiKeysForTests();
  resetAnnotationDraftForTests();
  resetBlobCircuitForTests();

  // 1. Fail-closed before cutover for policy, admin keys, and pending drafts
  await assert.rejects(getPaidModelPolicy(), { code: 'STATE_RECOVERY_REQUIRED', status: 503 });
  await assert.rejects(resolveEnabledSwarmMode('a1', true), { code: 'STATE_RECOVERY_REQUIRED', status: 503 });
  await assert.rejects(getAdminGeminiKeySettings('StudioAdmin'), { code: 'STATE_RECOVERY_REQUIRED', status: 503 });
  await assert.rejects(getPendingAnnotation('Annotator'), { code: 'ANNOTATION_STORAGE_RECOVERY', status: 503 });

  // Normal update without confirmPolicyRecovery also fails closed
  await assert.rejects(
    setPaidModelPolicy({ swarmMode: 'b1', updatedBy: 'StudioAdmin' }),
    { code: 'STATE_RECOVERY_REQUIRED', status: 503 },
  );

  // 2. Explicit owner recovery marks policy ready with explicit disabledModes
  const recovered = await setPaidModelPolicy({
    swarmMode: 'b1',
    disabledModes: ['a1', 'a2'],
    confirmPolicyRecovery: true,
    updatedBy: 'StudioAdmin',
  });
  assert.equal(recovered.swarmMode, 'b1');
  assert.deepEqual(recovered.disabledModes, ['a1', 'a2']);
  assert.equal(recovered.version, 1);

  // 3. 60s display cache + single-flight deduplication vs authoritative fresh reads
  counters.policySelects = 0;
  resetPaidModelPolicyForTests();
  const [d1, d2, d3] = await Promise.all([getPaidModelPolicy(), getPaidModelPolicy(), getPaidModelPolicy()]);
  for (const policy of [d1, d2, d3]) assert.equal(policy.swarmMode, 'b1');
  assert.equal(counters.policySelects, 1, 'Concurrent status reads must coalesce into a single DB query');
  await getPaidModelPolicy();
  assert.equal(counters.policySelects, 1, 'Cached status read must reuse value within 60s');

  // Authoritative policy check bypasses cache
  assert.equal(await resolveEnabledSwarmMode('b1'), 'b1');
  assert.equal(counters.policySelects, 2, 'resolveEnabledSwarmMode must always hit DB authoritatively');

  // An external pause must block B1 immediately, even while the display cache is warm.
  await db.query(
    `update public.music_studio_policies set disabled_modes = array['a2','b1'], version = 2 where scope = $1`,
    [process.env.ACES_MUSIC_DATA_SCOPE],
  );
  await assert.rejects(resolveEnabledSwarmMode('b1'), { status: 403 });
  await db.query(
    `update public.music_studio_policies set swarm_mode = 'a1', disabled_modes = '{}', version = 3 where scope = $1`,
    [process.env.ACES_MUSIC_DATA_SCOPE],
  );
  await assert.rejects(resolveEnabledSwarmMode(undefined, true), { status: 403 });
  await assert.rejects(resolveEnabledSwarmMode('a1'), { status: 403 });

  // 4. Encrypted admin Gemini keys byte-for-byte compatibility + status-only cache vs fresh AI read
  await db.query(
    `update public.music_state_cutover set admin_keys_ready = true, drafts_ready = true where scope = $1`,
    [process.env.ACES_MUSIC_DATA_SCOPE],
  );
  const legacySalt = storePathForAccount('StudioAdmin');
  const legacyPayload = await encryptKeySettings({
    activeId: 'k-legacy',
    keys: [{ id: 'k-legacy', label: 'Legacy Key', key: 'AIzaLegacyTestSecretKey1234567890', neon: true }],
  }, legacySalt);
  assert.deepEqual(
    await decryptKeySettings(JSON.stringify(legacyPayload), legacySalt),
    { activeId: 'k-legacy', keys: [{ id: 'k-legacy', label: 'Legacy Key', key: 'AIzaLegacyTestSecretKey1234567890', neon: true }] },
  );
  const added = await updateAdminGeminiKeySettings('StudioAdmin', {
    add: { label: 'Primary', key: 'AIzaPrimaryTestSecretKey1234567890', neon: false },
  });
  assert.equal(added.keys.length, 1);
  assert.ok(!JSON.stringify(added).includes('AIzaPrimaryTestSecretKey1234567890'));
  const selected = await updateAdminGeminiKeySettings('StudioAdmin', { activeId: added.keys[0].id });
  assert.equal(selected.activeId, added.keys[0].id);

  // Cross-account isolation
  const otherSummary = await getAdminGeminiKeySettings('OtherAdmin');
  assert.equal(otherSummary.keys.length, 0);

  // Status display cache deduplicates & never stores raw key
  const adminReq = { headers: { host: 'localhost', cookie: sessionCookie('StudioAdmin', undefined, 'admin').split(';')[0] } };
  counters.keySelects = 0;
  const [s1, s2] = await Promise.all([getAdminGeminiKeyForStatus(adminReq), getAdminGeminiKeyForStatus(adminReq)]);
  assert.equal(s1?.neon, false);
  assert.equal(s2?.neon, false);
  assert.equal('key' in (s1 ?? {}), false);
  assert.equal(counters.keySelects, 1);

  // Authoritative getAdminGeminiKey returns raw key fresh
  const fullKey = await getAdminGeminiKey(adminReq);
  assert.equal(fullKey?.key, 'AIzaPrimaryTestSecretKey1234567890');
  assert.equal(counters.keySelects, 2);

  // 5. Concurrent draft claims, persistence, finalization & cleanup
  const claim = await beginAnnotation('Alice');
  await assert.rejects(beginAnnotation('Alice'), { code: 'ANNOTATION_GENERATING' });
  const savedDraft = await keepAnnotationDraft(claim, {
    runId: null, trackName: 'Synthetic.wav', duration: 15, text: 'Draft notes',
  });
  assert.equal((await getPendingAnnotation('Alice'))?.id, savedDraft.id);
  assert.equal(await getPendingAnnotation('Bob'), null);
  await assert.rejects(beginAnnotation('Alice'), { code: 'ANNOTATION_PENDING' });
  await clearPendingAnnotation('Alice', savedDraft.id);
  assert.equal(await getPendingAnnotation('Alice'), null);

  const claim2 = await beginAnnotation('Alice');
  await releaseAnnotation(claim2);
  assert.equal(await getPendingAnnotation('Alice'), null);

  // 6. Blob circuit breaker trips once and suppresses repeated calls during cooldown
  resetBlobCircuitForTests();
  const baseTime = 1_000_000;
  assertBlobCircuitClosed(baseTime);
  const tripped = recordBlobFailure(Object.assign(new Error('Blob store suspended'), { name: 'BlobStoreSuspendedError', status: 403 }), baseTime);
  assert.equal(tripped.code, 'STORAGE_SUSPENDED');
  assert.equal(isBlobCircuitOpen(baseTime + 1000), true);
  assert.throws(() => assertBlobCircuitClosed(baseTime + 1000), { code: 'STORAGE_SUSPENDED' });
  assert.throws(() => assertBlobCircuitClosed(baseTime + 2000), { code: 'STORAGE_SUSPENDED' });
  assert.equal(getBlobCircuitStats().suppressedCalls, 2);
  assert.equal(getBlobCircuitStats().attemptedCalls, 1);
  recordBlobSuccess();
  assert.equal(isBlobCircuitOpen(baseTime + 1000), false);

  console.log('Passed durable state fail-closed cutover, 60s display cache, authoritative checks, encrypted key parity, draft CAS, and Blob circuit breaker.');
} finally {
  setSupabaseClientForTests(undefined);
  resetPaidModelPolicyForTests();
  resetAdminGeminiKeysForTests();
  resetAnnotationDraftForTests();
  resetBlobCircuitForTests();
  await db.close();
  for (const k of Object.keys(process.env)) if (!(k in originalEnv)) delete process.env[k];
  Object.assign(process.env, originalEnv);
}
