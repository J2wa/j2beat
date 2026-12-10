import { get, put } from '@vercel/blob';
import { isSwarmMode, type SwarmMode } from '../shared/models.js';
import { adminConfigured } from './auth.js';

export const PAID_MODEL_POLICY_PATH = 'config/paid-model-access.json';
const CACHE_TTL_MS = 5000;

export type PaidModelPolicy = {
  enabled: boolean;
  swarmMode?: SwarmMode;
  updatedAt?: string;
  updatedBy?: string;
};

let memoryPolicy: PaidModelPolicy | null = null;
let cachedPolicy: { value: PaidModelPolicy; expiresAt: number } | null = null;

function parseEnvDefault(): boolean | undefined {
  const raw = process.env.PAID_MODEL_REGULAR_USERS_DEFAULT?.trim().toLowerCase();
  if (!raw) return undefined;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  return undefined;
}

function defaultPolicy(): PaidModelPolicy {
  const envDefault = parseEnvDefault();
  const swarmDefault = isSwarmMode(process.env.SWARM_DEFAULT_MODE) ? process.env.SWARM_DEFAULT_MODE : 'balanced';
  if (envDefault !== undefined) return { enabled: envDefault, swarmMode: swarmDefault };
  // Safe default when admin governance is configured: OFF until an admin turns it ON.
  // When ADMIN_PASSWORD is not configured, keep existing behavior enabled.
  return { enabled: !adminConfigured(), swarmMode: swarmDefault };
}

function hasBlobBackend() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL);
}

export async function getPaidModelPolicy(options?: { bypassCache?: boolean }): Promise<PaidModelPolicy> {
  const now = Date.now();
  if (!options?.bypassCache && cachedPolicy && cachedPolicy.expiresAt > now) {
    return cachedPolicy.value;
  }

  if (hasBlobBackend()) {
    try {
      const stored = await get(PAID_MODEL_POLICY_PATH, { access: 'private' });
      if (stored && stored.statusCode === 200) {
        const parsed = JSON.parse(await new Response(stored.stream).text()) as Partial<PaidModelPolicy>;
        if (typeof parsed.enabled === 'boolean') {
          const policy: PaidModelPolicy = {
            enabled: parsed.enabled,
            swarmMode: isSwarmMode(parsed.swarmMode) ? parsed.swarmMode : 'balanced',
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
            updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : undefined,
          };
          cachedPolicy = { value: policy, expiresAt: now + CACHE_TTL_MS };
          return policy;
        }
      }
    } catch {
      // Missing config blob or transient lookup falls back to memory/default below.
    }
  }

  const fallback = memoryPolicy ?? defaultPolicy();
  cachedPolicy = { value: fallback, expiresAt: now + CACHE_TTL_MS };
  return fallback;
}

export async function setPaidModelPolicy(input: {
  enabled: boolean;
  swarmMode?: SwarmMode;
  updatedBy: string;
}): Promise<PaidModelPolicy> {
  const current = await getPaidModelPolicy({ bypassCache: true }).catch(() => defaultPolicy());
  const next: PaidModelPolicy = {
    enabled: Boolean(input.enabled),
    swarmMode: isSwarmMode(input.swarmMode) ? input.swarmMode : current.swarmMode ?? 'balanced',
    updatedAt: new Date().toISOString(),
    updatedBy: input.updatedBy.slice(0, 80),
  };

  if (hasBlobBackend()) {
    await put(PAID_MODEL_POLICY_PATH, JSON.stringify(next), {
      access: 'private',
      addRandomSuffix: false,
      allowOverwrite: true,
      contentType: 'application/json',
    });
  }

  memoryPolicy = next;
  cachedPolicy = { value: next, expiresAt: Date.now() + CACHE_TTL_MS };
  return next;
}

export function resetPaidModelPolicyForTests() {
  memoryPolicy = null;
  cachedPolicy = null;
}
