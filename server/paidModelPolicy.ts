import { get, put } from '@vercel/blob';
import { DEFAULT_SWARM_MODE, normalizeSwarmMode, type SwarmMode } from '../shared/models.js';

export const PAID_MODEL_POLICY_PATH = 'config/paid-model-access.json';
const CACHE_TTL_MS = 5000;

export type PaidModelPolicy = {
  swarmMode: SwarmMode;
  updatedAt?: string;
  updatedBy?: string;
};

let memoryPolicy: PaidModelPolicy | null = null;
let cachedPolicy: { value: PaidModelPolicy; expiresAt: number } | null = null;

function defaultPolicy(): PaidModelPolicy {
  return {
    swarmMode: normalizeSwarmMode(process.env.SWARM_DEFAULT_MODE) ?? DEFAULT_SWARM_MODE,
  };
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
        const normalized = normalizeSwarmMode(parsed.swarmMode);
        if (normalized) {
          const policy: PaidModelPolicy = {
            swarmMode: normalized,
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
  swarmMode: SwarmMode;
  updatedBy: string;
}): Promise<PaidModelPolicy> {
  const next: PaidModelPolicy = {
    swarmMode: normalizeSwarmMode(input.swarmMode) ?? DEFAULT_SWARM_MODE,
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

