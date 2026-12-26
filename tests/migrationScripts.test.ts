import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { inventoryStorage } from '../scripts/inventory-blob-storage.mjs';
import { migrateLegacyBlob } from '../scripts/migrate-blob-to-supabase-and-r2.mjs';
import { recoverStateForOwner } from '../scripts/recover-state-owner.mjs';
import { encryptKeySettings, storePathForAccount } from '../server/adminGeminiKeys.ts';

process.env.MUSIC_API_KEY_STORAGE_SECRET = 'migration-test-encryption-secret';

function createMemorySupabase(seed: Record<string, any[]> = {}) {
  const tables = new Map<string, any[]>(Object.entries(seed).map(([k, v]) => [k, v.map(r => ({ ...r }))]));
  const getRows = (t: string) => {
    if (!tables.has(t)) tables.set(t, []);
    return tables.get(t)!;
  };
  return {
    tables,
    from(table: string) {
      const filters: Array<[string, unknown]> = [];
      const notNullCols: string[] = [];
      let op: 'select' | 'insert' | 'upsert' = 'select';
      let payload: any = null;
      let conflictCols: string[] = [];
      let countMode = false;

      const exec = () => {
        const rows = getRows(table);
        if (op === 'select') {
          const matched = rows.filter(row =>
            filters.every(([k, v]) => row[k] === v) &&
            notNullCols.every(k => row[k] !== null && row[k] !== undefined),
          );
          if (countMode) return { data: null, count: matched.length, error: null };
          return { data: matched, error: null };
        }
        if (op === 'insert') {
          rows.push({ ...payload });
          return { data: [{ ...payload }], error: null };
        }
        if (op === 'upsert') {
          const idx = rows.findIndex(row => conflictCols.every(c => row[c] === payload[c]));
          if (idx >= 0) rows[idx] = { ...rows[idx], ...payload };
          else rows.push({ ...payload });
          return { data: [{ ...payload }], error: null };
        }
        return { data: [], error: null };
      };

      const b: any = {
        select(_cols = '*', opts?: { count?: string; head?: boolean }) { countMode = Boolean(opts?.count); return b; },
        eq(k: string, v: unknown) { filters.push([k, v]); return b; },
        not(k: string, _op: string, v: unknown) { if (v === null) notNullCols.push(k); return b; },
        order() { return b; },
        limit() { return b; },
        insert(p: any) { op = 'insert'; payload = p; return b; },
        upsert(p: any, opts?: { onConflict?: string }) { op = 'upsert'; payload = p; conflictCols = (opts?.onConflict ?? '').split(',').map(s => s.trim()).filter(Boolean); return b; },
        maybeSingle() { const r = exec(); return Promise.resolve({ data: r.data?.[0] ?? null, error: null }); },
        single() { const r = exec(); return Promise.resolve({ data: r.data?.[0] ?? null, error: r.data?.[0] ? null : { message: 'not found' } }); },
        then(ok: any, bad: any) { return Promise.resolve(exec()).then(ok, bad); },
      };
      return b;
    },
    async rpc(name: string, args: any) {
      if (name === 'cas_music_studio_policy') {
        const policies = getRows('music_studio_policies');
        const idx = policies.findIndex(r => r.scope === args.p_scope);
        if (args.p_expected_version === null && idx >= 0) return { data: { applied: false, conflict: true }, error: null };
        if (args.p_expected_version !== null && (idx < 0 || policies[idx].version !== args.p_expected_version)) {
          return { data: { applied: false, conflict: true }, error: null };
        }
        const row = {
          scope: args.p_scope,
          swarm_mode: args.p_swarm_mode,
          disabled_modes: args.p_disabled_modes,
          version: idx >= 0 ? policies[idx].version + 1 : 1,
          updated_at: new Date().toISOString(),
          updated_by: args.p_updated_by,
        };
        if (idx >= 0) policies[idx] = row;
        else policies.push(row);
        if (args.p_mark_ready) {
          const cut = getRows('music_state_cutover');
          const cIdx = cut.findIndex(r => r.scope === args.p_scope);
          const next = { scope: args.p_scope, policy_ready: true, admin_keys_ready: false, drafts_ready: false, cutover_source: 'owner_recovery', recovered_by: args.p_updated_by };
          if (cIdx >= 0) cut[cIdx] = { ...cut[cIdx], policy_ready: true };
          else cut.push(next);
        }
        return { data: { applied: true, ...row }, error: null };
      }
      return { data: null, error: { message: 'unknown rpc' } };
    },
  };
}

const scope = 'aces-music:test:production';
const now = Date.now();
const adminSalt = storePathForAccount('StudioAdmin');
const adminHash = createHash('sha256').update('StudioAdmin').digest('hex');
const encryptedKeys = await encryptKeySettings({
  activeId: 'k1',
  keys: [{ id: 'k1', label: 'Primary', key: 'AIzaTestSecretShouldNeverPrint123456', neon: true }],
}, adminSalt);
const aliceHash = createHash('sha256').update('Alice').digest('hex');
const draftId = randomUUID();
const importedPath = `music/${aliceHash.slice(0, 32)}/44444444-4444-4444-4444-444444444444.mp3`;
const audioBytes = Buffer.from('ID3-synthetic-mp3-data');

const blobItems = new Map<string, { body: Buffer; contentType: string; uploadedAt: Date; etag: string }>([
  ['config/paid-model-access.json', {
    body: Buffer.from(JSON.stringify({ swarmMode: 'a2', disabledModes: ['b1'], updatedAt: '2026-12-25T00:00:00Z', updatedBy: 'Owner' })),
    contentType: 'application/json',
    uploadedAt: new Date(now - 3600_000),
    etag: '"etag-policy"',
  }],
  [adminSalt, {
    body: Buffer.from(JSON.stringify(encryptedKeys)),
    contentType: 'application/json',
    uploadedAt: new Date(now - 3600_000),
    etag: '"etag-keys"',
  }],
  [`config/pending-annotations/production/${aliceHash}.json`, {
    body: Buffer.from(JSON.stringify({ kind: 'draft', annotation: { id: draftId, runId: null, trackName: 'Track.wav', duration: 10, text: 'Keep me' } })),
    contentType: 'application/json',
    uploadedAt: new Date(now - 3600_000),
    etag: '"etag-draft"',
  }],
  [importedPath, {
    body: audioBytes,
    contentType: 'audio/mpeg',
    uploadedAt: new Date(now - 60_000),
    etag: '"etag-audio"',
  }],
]);

const blobListFn = async () => ({
  blobs: [...blobItems.entries()].map(([pathname, meta]) => ({
    pathname, size: meta.body.byteLength, contentType: meta.contentType, uploadedAt: meta.uploadedAt, etag: meta.etag,
  })),
  hasMore: false,
});
const blobGetFn = async (pathname: string) => {
  const item = blobItems.get(pathname);
  if (!item) return null;
  return {
    statusCode: 200,
    stream: new Response(new Uint8Array(item.body)).body,
    blob: { pathname, size: item.body.byteLength, contentType: item.contentType, uploadedAt: item.uploadedAt, etag: item.etag },
  };
};

// 1. Inventory classifies suspended Blob cleanly without crashing
const suspendedInv = await inventoryStorage({
  scope,
  blobListFn: async () => { throw Object.assign(new Error('Store suspended'), { name: 'BlobStoreSuspendedError', status: 403 }); },
  supabaseClient: createMemorySupabase({
    annotation_runs: [{ id: 'run-open', created_by: 'Alice', track_name: 'Open.wav', audio_duration_sec: 12, status: 'draft', export_scope: scope }],
    final_annotations: [],
  }) as any,
});
assert.equal(suspendedInv.blob.status, 'suspended');
assert.equal(suspendedInv.supabase.unfinalizedDraftRuns.length, 1);

// 2. Inventory classifies all 4 legacy Blob object kinds accurately
const inv = await inventoryStorage({ scope, blobListFn, supabaseClient: createMemorySupabase() as any });
assert.equal(inv.blob.status, 'accessible');
assert.equal(inv.blob.totalObjects, 4);
assert.deepEqual(inv.blob.countsByKind, { policy: 1, admin_gemini_keys: 1, pending_draft: 1, imported_audio: 1 });

// 3. Dry-run migration performs zero writes and zero deletes
const dryDb = createMemorySupabase();
const r2Store = new Map<string, { bytes: Buffer; contentType: string }>();
const r2Client = {
  async put(path: string, bytes: Buffer, contentType: string) { r2Store.set(path, { bytes: Buffer.from(bytes), contentType }); },
  async readSha256(path: string, etag: string) {
    assert.equal(etag, '"r2-etag"');
    return createHash('sha256').update(r2Store.get(path)!.bytes).digest('hex');
  },
  async head(path: string) {
    const obj = r2Store.get(path);
    if (!obj) throw new Error('missing');
    return { size: obj.bytes.byteLength, contentType: obj.contentType, etag: '"r2-etag"' };
  },
};
const dry = await migrateLegacyBlob({
  apply: false, scope, verifyDecryption: true, blobListFn, blobGetFn, supabaseClient: dryDb as any, r2Client, now,
  env: { MUSIC_API_KEY_STORAGE_SECRET: process.env.MUSIC_API_KEY_STORAGE_SECRET },
});
assert.equal(dry.deletedFromBlob, 0);
assert.equal(dry.policy.found, true);
assert.equal(dry.policy.migrated, false);
assert.equal(r2Store.size, 0);
assert.equal(dryDb.tables.get('music_studio_policies')?.length ?? 0, 0);

// 4. Apply migration copies + verifies all objects and never deletes Blob objects
const applied = await migrateLegacyBlob({
  apply: true, scope, verifyDecryption: true, blobListFn, blobGetFn, supabaseClient: dryDb as any, r2Client, now,
  env: { MUSIC_API_KEY_STORAGE_SECRET: process.env.MUSIC_API_KEY_STORAGE_SECRET },
});
assert.equal(applied.deletedFromBlob, 0);
assert.equal(applied.policy.verified, true);
assert.equal(applied.adminKeys.verified, 1);
assert.equal(applied.drafts.verified, 1);
assert.equal(applied.audio.verified, 1);
assert.equal(applied.cutoverUpdated, true);
assert.ok(!JSON.stringify(applied).includes('AIzaTestSecretShouldNeverPrint123456'));
assert.deepEqual(r2Store.get(importedPath)?.bytes, audioBytes);
assert.equal(dryDb.tables.get('music_admin_gemini_keys')?.[0].account_hash, adminHash);
assert.equal(dryDb.tables.get('music_annotation_drafts')?.[0].slot_id, draftId);
assert.equal(blobItems.size, 4, 'Legacy Blob objects must never be deleted by migration');

// Same-length corruption must fail before marking state ready, even with a matching HEAD.
const corruptDb = createMemorySupabase();
const corruptR2 = {
  ...r2Client,
  async put(path: string, bytes: Buffer, contentType: string) {
    const damaged = Buffer.from(bytes);
    damaged[0] ^= 1;
    await r2Client.put(path, damaged, contentType);
  },
};
await assert.rejects(
  migrateLegacyBlob({
    apply: true, scope, verifyDecryption: true, blobListFn, blobGetFn,
    supabaseClient: corruptDb as any, r2Client: corruptR2, now,
    env: { MUSIC_API_KEY_STORAGE_SECRET: process.env.MUSIC_API_KEY_STORAGE_SECRET },
  }),
  /R2 SHA-256 verification failed/,
);
assert.equal(corruptDb.tables.get('music_state_cutover')?.length ?? 0, 0);
assert.equal(blobItems.size, 4);
assert.deepEqual(blobItems.get(importedPath)?.body, audioBytes);

// 5. Explicit owner recovery refuses missing disabledModes and seeds only unfinalized draft runs
await assert.rejects(
  recoverStateForOwner({ apply: false, owner: 'Owner', swarmMode: 'a2' }),
  /disabled-modes/,
);
const recDb = createMemorySupabase({
  annotation_runs: [
    { id: 'run-open', created_by: 'Alice', track_name: 'Open.wav', audio_duration_sec: 12, initial_ai_output: 'Draft body', status: 'draft', export_scope: scope },
    { id: 'run-done', created_by: 'Bob', track_name: 'Done.wav', audio_duration_sec: 15, initial_ai_output: 'Old draft', status: 'draft', export_scope: scope },
  ],
  final_annotations: [{ id: 'fin-1', run_id: 'run-done' }],
});
const rec = await recoverStateForOwner({
  apply: true,
  owner: 'Owner',
  scope,
  swarmMode: 'a2',
  disabledModes: 'b1',
  seedDraftsFromRuns: true,
  markAdminKeysReady: true,
  supabaseClient: recDb as any,
});
assert.equal(rec.policy.applied, true);
assert.equal(rec.seededDrafts.length, 1);
assert.equal(rec.seededDrafts[0].runId, 'run-open');
assert.equal(rec.adminKeysReadyMarked, true);
assert.equal(rec.cutoverUpdated, true);

console.log('Passed inventory, dry-run/apply Blob migration with verification, zero Blob deletions, and explicit owner recovery.');
