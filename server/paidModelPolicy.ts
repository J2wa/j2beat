import { BlobPreconditionFailedError, get, put } from '@vercel/blob';
import {
  availableStudioModes, DEFAULT_SWARM_MODE, normalizeStudioMode, normalizeSwarmMode, SWARM_MODE_OPTIONS,
  type StudioMode, type StudioModeChange, type SwarmMode,
} from '../shared/models.js';
import { paidGeminiApiKey } from './apiKeys.js';

export const PAID_MODEL_POLICY_PATH = 'config/paid-model-access.json';
const CACHE_TTL_MS = 5000;

export type PaidModelPolicy = {
  swarmMode: SwarmMode;
  disabledModes: StudioMode[];
  updatedAt?: string;
  updatedBy?: string;
};

let memoryPolicy: PaidModelPolicy | null = null;
let cachedPolicy: { value: PaidModelPolicy; expiresAt: number } | null = null;

function defaultPolicy(): PaidModelPolicy {
  return {
    swarmMode: normalizeSwarmMode(process.env.SWARM_DEFAULT_MODE) ?? DEFAULT_SWARM_MODE,
    disabledModes: [],
  };
}

function hasBlobBackend() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL);
}

export class ModePolicyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function readPolicy(): Promise<{ value: PaidModelPolicy; etag?: string }> {
  if (!hasBlobBackend()) return { value: memoryPolicy ?? defaultPolicy() };

  try {
    const stored = await get(PAID_MODEL_POLICY_PATH, { access: 'private', useCache: false });
    if (!stored) return { value: defaultPolicy() };
    if (stored.statusCode !== 200) throw new Error('Unexpected policy response.');
    const parsed = await new Response(stored.stream).json() as Partial<PaidModelPolicy>;
    const disabled = Array.isArray(parsed.disabledModes) ? parsed.disabledModes : [];
    return {
      etag: stored.blob.etag,
      value: {
        swarmMode: normalizeSwarmMode(parsed.swarmMode) ?? defaultPolicy().swarmMode,
        disabledModes: SWARM_MODE_OPTIONS.map(mode => mode.id).filter(id => disabled.includes(id)),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
        updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : undefined,
      },
    };
  } catch {
    throw new ModePolicyError(503, 'Could not load the Studio mode settings. Try again shortly.');
  }
}

export async function getPaidModelPolicy(): Promise<PaidModelPolicy> {
  if (cachedPolicy && cachedPolicy.expiresAt > Date.now()) return cachedPolicy.value;
  const beforeRead = cachedPolicy;
  const { value } = await readPolicy();
  if (cachedPolicy && cachedPolicy !== beforeRead) return cachedPolicy.value;
  cachedPolicy = { value, expiresAt: Date.now() + CACHE_TTL_MS };
  return value;
}

export async function resolveEnabledSwarmMode(requested: unknown, useDefault = false): Promise<SwarmMode> {
  const { value: policy } = await readPolicy();
  const mode = useDefault
    ? normalizeSwarmMode(requested) ?? policy.swarmMode
    : normalizeStudioMode(requested);
  if (!mode) throw new ModePolicyError(400, 'Choose a supported analysis mode.');

  const studioMode = SWARM_MODE_OPTIONS.find(option => option.id === mode);
  if (studioMode && policy.disabledModes.includes(studioMode.id)) {
    throw new ModePolicyError(403, `${studioMode.label} is disabled by a Studio admin. Choose an enabled analysis mode.`);
  }
  return mode;
}

export async function setPaidModelPolicy(input: {
  swarmMode?: SwarmMode;
  modeAvailability?: StudioModeChange;
  updatedBy: string;
}): Promise<PaidModelPolicy> {
  const persistent = hasBlobBackend();
  const { value: current, etag } = persistent
    ? await readPolicy()
    : { value: memoryPolicy ?? defaultPolicy(), etag: undefined };
  const disabledModes = new Set(current.disabledModes);
  let swarmMode = input.swarmMode ?? current.swarmMode;
  if (input.modeAvailability) {
    const { id, enabled } = input.modeAvailability;
    if (enabled) disabledModes.delete(id);
    else disabledModes.add(id);
    if (swarmMode !== 'legacy' && disabledModes.has(swarmMode)) {
      const [fallback] = availableStudioModes([...disabledModes], Boolean(paidGeminiApiKey()));
      if (fallback) swarmMode = fallback.id;
    }
  } else if (swarmMode !== 'legacy' && disabledModes.has(swarmMode)) {
    throw new ModePolicyError(400, 'Enable this mode before setting it as the default.');
  }

  const next: PaidModelPolicy = {
    swarmMode,
    disabledModes: [...disabledModes],
    updatedAt: new Date().toISOString(),
    updatedBy: input.updatedBy.slice(0, 80),
  };

  if (persistent) {
    try {
      await put(PAID_MODEL_POLICY_PATH, JSON.stringify(next), {
        access: 'private',
        addRandomSuffix: false,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
        contentType: 'application/json',
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) {
        cachedPolicy = null;
        throw new ModePolicyError(409, 'Another admin updated the mode settings. Try the change again.');
      }
      throw error;
    }
  }

  memoryPolicy = next;
  cachedPolicy = { value: next, expiresAt: Date.now() + CACHE_TTL_MS };
  return next;
}

export function resetPaidModelPolicyForTests() {
  memoryPolicy = null;
  cachedPolicy = null;
}

