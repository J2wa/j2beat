import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const db = new PGlite();
const migration = (filename: string) => readFileSync(new URL('../supabase/migrations/' + filename, import.meta.url), 'utf8');
const scope = 'aces-music:test:production';
const hash = (name: string) => createHash('sha256').update(name).digest('hex');

try {
  await db.exec('create role anon; create role authenticated; create role service_role bypassrls');
  const base = migration('001_swarm_learning.sql')
    .split('-- Vector similarity search')[0]
    .replace(/CREATE EXTENSION IF NOT EXISTS vector;/, '')
    .replace(/embedding vector\(768\)/, 'embedding float[]')
    .replace(/^CREATE INDEX.*hnsw.*$/m, '');
  await db.exec(base);
  await db.exec('grant select, insert, update on annotation_runs, final_annotations to service_role');
  await db.exec(migration('20261211200210_selective_music_cache.sql'));
  await db.exec(migration('20261211204000_batch_annotation_export.sql'));
  await db.exec(migration('20261226180000_durable_state_storage.sql'));

  // 1. RLS enabled on all 4 new tables
  const rls = await db.query<{ tablename: string; rowsecurity: boolean }>(
    `select tablename, rowsecurity from pg_tables
     where schemaname = 'public'
       and tablename in ('music_state_cutover','music_studio_policies','music_admin_gemini_keys','music_annotation_drafts')
     order by tablename`,
  );
  assert.equal(rls.rows.length, 4);
  for (const row of rls.rows) assert.equal(row.rowsecurity, true, `${row.tablename} must have RLS enabled`);

  // 2. anon and authenticated denied on all 4 tables and all 6 RPCs
  for (const role of ['anon', 'authenticated']) {
    await db.exec(`set role ${role}`);
    for (const table of ['music_state_cutover', 'music_studio_policies', 'music_admin_gemini_keys', 'music_annotation_drafts']) {
      await assert.rejects(db.query(`select * from public.${table}`), /permission denied/);
    }
    await assert.rejects(db.query(`select public.cas_music_studio_policy($1, null, 'a2', '{}', 'x', false)`, [scope]), /permission denied/);
    await assert.rejects(
      db.query(`select public.cas_music_admin_gemini_keys($1, $2, null, 'salt', '{"iv":"a","tag":"b","data":"c"}'::jsonb, 1)`, [scope, hash('Admin')]),
      /permission denied/,
    );
    await assert.rejects(
      db.query(`select public.claim_music_annotation_slot($1, $2, 'User', $3, 60000, null)`, [scope, hash('User'), randomUUID()]),
      /permission denied/,
    );
    await assert.rejects(
      db.query(`select public.save_music_annotation_draft($1, $2, $3, 1, '{"id":"x"}'::jsonb)`, [scope, hash('User'), randomUUID()]),
      /permission denied/,
    );
    await assert.rejects(
      db.query(`select public.release_music_annotation_slot($1, $2, $3, 1)`, [scope, hash('User'), randomUUID()]),
      /permission denied/,
    );
    await assert.rejects(
      db.query(`select public.clear_music_annotation_draft($1, $2, $3)`, [scope, hash('User'), randomUUID()]),
      /permission denied/,
    );
    await db.exec('reset role');
  }

  // 3. service_role CAS tests for studio policy
  await db.exec('set role service_role');
  const p1 = (await db.query<{ r: any }>(
    `select public.cas_music_studio_policy($1, null, 'a2', array['b1'], 'Owner', true) as r`,
    [scope],
  )).rows[0].r;
  assert.equal(p1.applied, true);
  assert.equal(p1.version, 1);
  assert.equal(p1.swarm_mode, 'a2');

  // Duplicate insert fails with conflict
  const pDup = (await db.query<{ r: any }>(
    `select public.cas_music_studio_policy($1, null, 'b1', '{}', 'Other', false) as r`,
    [scope],
  )).rows[0].r;
  assert.equal(pDup.applied, false);
  assert.equal(pDup.conflict, true);

  // Stale version update fails with conflict
  const pStale = (await db.query<{ r: any }>(
    `select public.cas_music_studio_policy($1, 99, 'a1', '{}', 'Other', false) as r`,
    [scope],
  )).rows[0].r;
  assert.equal(pStale.conflict, true);

  // Matching version update advances version
  const p2 = (await db.query<{ r: any }>(
    `select public.cas_music_studio_policy($1, 1, 'a1', array['b1'], 'Admin', false) as r`,
    [scope],
  )).rows[0].r;
  assert.equal(p2.applied, true);
  assert.equal(p2.version, 2);

  // Cutover row marked ready
  const cutover = (await db.query<{ policy_ready: boolean; cutover_source: string }>(
    `select policy_ready, cutover_source from public.music_state_cutover where scope = $1`,
    [scope],
  )).rows[0];
  assert.equal(cutover.policy_ready, true);
  assert.equal(cutover.cutover_source, 'owner_recovery');

  // 4. CAS tests for encrypted admin keys + cross-account/scope isolation
  const adminHash = hash('Admin');
  const k1 = (await db.query<{ r: any }>(
    `select public.cas_music_admin_gemini_keys($1, $2, null, 'config/admin-gemini-keys/salt', '{"iv":"iv1","tag":"tag1","data":"d1"}'::jsonb, 1) as r`,
    [scope, adminHash],
  )).rows[0].r;
  assert.equal(k1.applied, true);
  assert.equal(k1.version, 1);
  const kConflict = (await db.query<{ r: any }>(
    `select public.cas_music_admin_gemini_keys($1, $2, null, 'salt', '{"iv":"iv2","tag":"tag2","data":"d2"}'::jsonb, 1) as r`,
    [scope, adminHash],
  )).rows[0].r;
  assert.equal(kConflict.conflict, true);
  const k2 = (await db.query<{ r: any }>(
    `select public.cas_music_admin_gemini_keys($1, $2, 1, 'config/admin-gemini-keys/salt', '{"iv":"iv2","tag":"tag2","data":"d2"}'::jsonb, 2) as r`,
    [scope, adminHash],
  )).rows[0].r;
  assert.equal(k2.applied, true);
  assert.equal(k2.version, 2);

  // Different scope does not collide
  const kOtherScope = (await db.query<{ r: any }>(
    `select public.cas_music_admin_gemini_keys('other-scope', $1, null, 'salt', '{"iv":"x","tag":"y","data":"z"}'::jsonb, 1) as r`,
    [adminHash],
  )).rows[0].r;
  assert.equal(kOtherScope.applied, true);

  // 5. Claim, conflict, save draft, clear draft, expired lease recovery
  const userHash = hash('Alice');
  const slot1 = randomUUID();
  const slot2 = randomUUID();
  const c1 = (await db.query<{ r: any }>(
    `select public.claim_music_annotation_slot($1, $2, 'Alice', $3, 60000, null) as r`,
    [scope, userHash, slot1],
  )).rows[0].r;
  assert.equal(c1.claimed, true);
  assert.equal(c1.version, 1);

  // Concurrent claim rejected while lease is active
  const cBlocked = (await db.query<{ r: any }>(
    `select public.claim_music_annotation_slot($1, $2, 'Alice', $3, 60000, null) as r`,
    [scope, userHash, slot2],
  )).rows[0].r;
  assert.equal(cBlocked.claimed, false);
  assert.equal(cBlocked.existing_kind, 'generation');
  assert.equal(cBlocked.existing_slot_id, slot1);

  // Stale version cannot save draft
  const badSave = (await db.query<{ r: any }>(
    `select public.save_music_annotation_draft($1, $2, $3, 99, '{"id":"bad"}'::jsonb) as r`,
    [scope, userHash, slot1],
  )).rows[0].r;
  assert.equal(badSave.saved, false);

  // Valid claim saves draft
  const draftPayload = { id: slot1, runId: null, trackName: 'Synth.wav', duration: 12, text: 'Draft text' };
  const saved = (await db.query<{ r: any }>(
    `select public.save_music_annotation_draft($1, $2, $3, 1, $4::jsonb) as r`,
    [scope, userHash, slot1, JSON.stringify(draftPayload)],
  )).rows[0].r;
  assert.equal(saved.saved, true);
  assert.equal(saved.version, 2);

  // Cannot claim over unfinalized draft without matching replace id
  const overDraft = (await db.query<{ r: any }>(
    `select public.claim_music_annotation_slot($1, $2, 'Alice', $3, 60000, null) as r`,
    [scope, userHash, slot2],
  )).rows[0].r;
  assert.equal(overDraft.claimed, false);
  assert.equal(overDraft.existing_kind, 'draft');

  // Allowed to replace finalized draft by exact ID
  const replaced = (await db.query<{ r: any }>(
    `select public.claim_music_annotation_slot($1, $2, 'Alice', $3, 60000, $4) as r`,
    [scope, userHash, slot2, slot1],
  )).rows[0].r;
  assert.equal(replaced.claimed, true);
  assert.equal(replaced.version, 3);

  // Release with wrong version does nothing; release with right version deletes
  assert.equal((await db.query<{ r: boolean }>(
    `select public.release_music_annotation_slot($1, $2, $3, 99) as r`,
    [scope, userHash, slot2],
  )).rows[0].r, false);
  assert.equal((await db.query<{ r: boolean }>(
    `select public.release_music_annotation_slot($1, $2, $3, 3) as r`,
    [scope, userHash, slot2],
  )).rows[0].r, true);

  // Expired lease can be reclaimed
  const expiredId = randomUUID();
  await db.query(
    `insert into public.music_annotation_drafts(scope, account_hash, slot_kind, slot_id, lease_expires_at, version)
     values ($1, $2, 'generation', $3, clock_timestamp() - interval '1 minute', 1)`,
    [scope, userHash, expiredId],
  );
  const reclaimed = (await db.query<{ r: any }>(
    `select public.claim_music_annotation_slot($1, $2, 'Alice', $3, 60000, null) as r`,
    [scope, userHash, randomUUID()],
  )).rows[0].r;
  assert.equal(reclaimed.claimed, true);
  assert.equal(reclaimed.version, 2);

  // Clear draft removes only matching draft ID
  const draftId = randomUUID();
  await db.query(
    `insert into public.music_annotation_drafts(scope, account_hash, slot_kind, slot_id, draft_payload, version)
     values ($1, $2, 'draft', $3, $4::jsonb, 1)
     on conflict (scope, account_hash) do update set slot_kind = 'draft', lease_expires_at = null, slot_id = $3, draft_payload = $4::jsonb, version = 1`,
    [scope, userHash, draftId, JSON.stringify({ id: draftId, runId: null, trackName: 'Clear.wav', duration: 5, text: 'Ok' })],
  );
  assert.equal((await db.query<{ r: boolean }>(
    `select public.clear_music_annotation_draft($1, $2, $3) as r`,
    [scope, userHash, randomUUID()],
  )).rows[0].r, false);
  assert.equal((await db.query<{ r: boolean }>(
    `select public.clear_music_annotation_draft($1, $2, $3) as r`,
    [scope, userHash, draftId],
  )).rows[0].r, true);

  console.log('Passed durable state SQL migration, RLS denial, scope isolation, CAS conflicts, and lease/draft lifecycle.');
} finally {
  await db.close();
}
