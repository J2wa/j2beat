import { createClient } from '@supabase/supabase-js';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const VALID_SWARM_MODES = new Set(['a1', 'a2', 'b1', 'legacy']);
const VALID_STUDIO_MODES = new Set(['a1', 'a2', 'b1']);

export function parseDisabledModes(raw) {
  if (raw === undefined || raw === null) {
    throw new Error('Explicit --disabled-modes is required (pass "none" or a comma-separated list of a1,a2,b1).');
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!VALID_STUDIO_MODES.has(item)) throw new Error(`Invalid Studio mode in disabledModes: ${item}`);
    }
    return [...new Set(raw)];
  }
  const value = String(raw).trim().toLowerCase();
  if (!value) throw new Error('Explicit --disabled-modes is required (pass "none" or a comma-separated list of a1,a2,b1).');
  if (value === 'none') return [];
  const list = value.split(',').map(s => s.trim()).filter(Boolean);
  for (const item of list) {
    if (!VALID_STUDIO_MODES.has(item)) throw new Error(`Invalid Studio mode in --disabled-modes: ${item}`);
  }
  return [...new Set(list)];
}

export async function recoverStateForOwner(options = {}) {
  const env = options.env ?? process.env;
  const apply = Boolean(options.apply);
  const owner = String(options.owner ?? '').trim().slice(0, 80);
  const swarmMode = String(options.swarmMode ?? '').trim().toLowerCase();
  const disabledModes = parseDisabledModes(options.disabledModes);
  const scope = options.scope || env.ACES_MUSIC_DATA_SCOPE || `aces-music:${env.VERCEL_PROJECT_ID || 'j2beat'}:production`;
  const seedDraftsFromRuns = Boolean(options.seedDraftsFromRuns);
  const markAdminKeysReady = Boolean(options.markAdminKeysReady);

  if (!owner) throw new Error('--owner <name> is required.');
  if (!VALID_SWARM_MODES.has(swarmMode)) throw new Error('--swarm-mode <a1|a2|b1|legacy> is required.');
  if (swarmMode !== 'legacy' && disabledModes.includes(swarmMode)) {
    throw new Error(`Cannot set disabled mode "${swarmMode}" as default swarm mode.`);
  }

  const db = options.supabaseClient ?? (env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
    : null);

  if (apply && !db) throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for --apply.');

  const summary = {
    apply,
    scope,
    owner,
    policy: { swarmMode, disabledModes, applied: false },
    seededDrafts: [],
    adminKeysReadyMarked: false,
    cutoverUpdated: false,
  };

  if (!db) return summary;

  const existingPolicy = await db.from('music_studio_policies').select('version').eq('scope', scope).maybeSingle();
  if (existingPolicy.error) throw new Error(existingPolicy.error.message);

  if (apply) {
    const rpc = await db.rpc('cas_music_studio_policy', {
      p_scope: scope,
      p_expected_version: existingPolicy.data ? Number(existingPolicy.data.version) : null,
      p_swarm_mode: swarmMode,
      p_disabled_modes: disabledModes,
      p_updated_by: owner,
      p_mark_ready: true,
    });
    if (rpc.error || !rpc.data?.applied) {
      throw new Error(rpc.error?.message || 'Policy recovery conflicted with a concurrent update.');
    }
    summary.policy.applied = true;
  }

  if (seedDraftsFromRuns) {
    const runs = await db
      .from('annotation_runs')
      .select('id, created_by, track_name, audio_duration_sec, initial_ai_output, created_at, export_scope')
      .eq('status', 'draft')
      .order('created_at', { ascending: false })
      .limit(500);
    if (runs.error) throw new Error(runs.error.message);

    const finals = await db.from('final_annotations').select('run_id').not('run_id', 'is', null).limit(2000);
    if (finals.error) throw new Error(finals.error.message);
    const finalizedRunIds = new Set((finals.data ?? []).map(row => row.run_id));

    const latestByAccount = new Map();
    for (const run of runs.data ?? []) {
      if (finalizedRunIds.has(run.id)) continue;
      if (run.export_scope && run.export_scope !== scope) continue;
      if (!run.created_by || !run.initial_ai_output) continue;
      if (!latestByAccount.has(run.created_by)) {
        latestByAccount.set(run.created_by, run);
      }
    }

    for (const [account, run] of latestByAccount.entries()) {
      const accountHash = createHash('sha256').update(account).digest('hex');
      const existingDraft = await db
        .from('music_annotation_drafts')
        .select('slot_kind, slot_id')
        .eq('scope', scope)
        .eq('account_hash', accountHash)
        .maybeSingle();
      if (existingDraft.error) throw new Error(existingDraft.error.message);
      if (existingDraft.data) continue;

      const draft = {
        id: randomUUID(),
        runId: run.id,
        trackName: run.track_name || 'Recovered draft',
        duration: Number(run.audio_duration_sec ?? 0),
        text: run.initial_ai_output,
      };
      summary.seededDrafts.push({ account, runId: run.id, trackName: draft.trackName });
      if (apply) {
        const ins = await db.from('music_annotation_drafts').insert({
          scope,
          account_hash: accountHash,
          account_name: account.slice(0, 80),
          slot_kind: 'draft',
          slot_id: draft.id,
          lease_expires_at: null,
          draft_payload: draft,
          version: 1,
          updated_at: new Date().toISOString(),
        });
        if (ins.error) throw new Error(`Could not seed draft for ${account}: ${ins.error.message}`);
      }
    }
  }

  if (apply && (markAdminKeysReady || seedDraftsFromRuns)) {
    const existingCutover = await db.from('music_state_cutover').select('*').eq('scope', scope).maybeSingle();
    if (existingCutover.error) throw new Error(existingCutover.error.message);
    const nextCutover = {
      scope,
      policy_ready: true,
      admin_keys_ready: markAdminKeysReady ? true : Boolean(existingCutover.data?.admin_keys_ready),
      drafts_ready: seedDraftsFromRuns ? true : Boolean(existingCutover.data?.drafts_ready),
      cutover_source: existingCutover.data?.cutover_source === 'blob_migration' ? 'blob_migration' : 'owner_recovery',
      recovered_by: existingCutover.data?.recovered_by || owner,
      recovered_at: existingCutover.data?.recovered_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    const up = await db.from('music_state_cutover').upsert(nextCutover, { onConflict: 'scope' });
    if (up.error) throw new Error(up.error.message);
    summary.cutoverUpdated = true;
    summary.adminKeysReadyMarked = nextCutover.admin_keys_ready;
  }

  return summary;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const getFlag = name => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const result = await recoverStateForOwner({
    apply: args.includes('--apply'),
    owner: getFlag('--owner'),
    swarmMode: getFlag('--swarm-mode'),
    disabledModes: getFlag('--disabled-modes'),
    scope: getFlag('--scope'),
    seedDraftsFromRuns: args.includes('--seed-drafts-from-runs'),
    markAdminKeysReady: args.includes('--mark-admin-keys-ready'),
  });
  console.log(JSON.stringify(result, null, 2));
}
