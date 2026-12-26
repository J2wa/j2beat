import { createHash } from 'node:crypto';
import type { AudioBackend, StateBackend } from '../shared/storageStatus.js';
import { isR2Configured } from './r2Storage.js';
import { getSupabaseClient } from './supabase.js';

export function hasLegacyBlobConfig(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL);
}

export function resolveStateBackend(): StateBackend {
  const mode = (process.env.ACES_STATE_BACKEND || 'auto').trim().toLowerCase();
  if (mode === 'supabase') return 'supabase';
  if (mode === 'blob') return 'blob';
  if (mode === 'memory') return 'memory';

  const db = getSupabaseClient();
  if (db && typeof (db as { rpc?: unknown }).rpc === 'function') return 'supabase';
  if (process.env.ACES_LEGACY_BLOB_FALLBACK === 'true' && hasLegacyBlobConfig()) return 'blob';
  if (process.env.VERCEL) return 'unconfigured';
  return 'memory';
}

export function resolveAudioBackend(): AudioBackend {
  const mode = (process.env.ACES_AUDIO_BACKEND || 'auto').trim().toLowerCase();
  if (mode === 'r2') return isR2Configured() ? 'r2' : 'unconfigured';
  if (mode === 'blob') return hasLegacyBlobConfig() ? 'blob' : 'unconfigured';

  if (isR2Configured()) return 'r2';
  if (process.env.ACES_LEGACY_BLOB_FALLBACK === 'true' && hasLegacyBlobConfig()) return 'blob';
  return 'unconfigured';
}

export function allowLegacyBlobStateReads(): boolean {
  return process.env.ACES_LEGACY_BLOB_STATE_READS === 'true';
}

export function requireStateCutoverReady(): boolean {
  return process.env.ACES_STATE_REQUIRE_CUTOVER !== 'false';
}

export function allowLegacyBlobAudioReads(): boolean {
  return process.env.ACES_LEGACY_BLOB_AUDIO_READ === 'true';
}

export function allowR2CronCleanup(): boolean {
  return process.env.ACES_R2_CRON_CLEANUP === 'true';
}

export function allowLegacyBlobCronCleanup(): boolean {
  return process.env.ACES_LEGACY_BLOB_CLEANUP === 'true';
}

export function accountAudioScope(account: string): string {
  return createHash('sha256').update(account).digest('hex').slice(0, 32);
}

export function accountStateHash(account: string): string {
  return createHash('sha256').update(account).digest('hex');
}
