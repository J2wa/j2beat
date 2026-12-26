import { BlobPreconditionFailedError, get, put } from '@vercel/blob';
import {
  availableStudioModes, DEFAULT_SWARM_MODE, normalizeStudioMode, normalizeSwarmMode, SWARM_MODE_OPTIONS,
  type StudioMode, type StudioModeChange, type SwarmMode,
} from '../shared/models.js';
import { paidGeminiApiKey } from './apiKeys.js';
import { assertBlobCircuitClosed, isBlobCircuitOpen, recordBlobFailure, recordBlobSuccess } from './blobCircuitBreaker.js';
import { annotationScope } from './exportIdentity.js';
import { allowLegacyBlobStateReads, requireStateCutoverReady, resolveStateBackend } from './storageConfig.js';
import { StorageUnavailableError } from './storageErrors.js';
import { getSupabaseClient } from './supabase.js';

export const PAID_MODEL_POLICY_PATH = 'config/paid-model-access.json';
const DISPLAY_CACHE_TTL_MS = 60_000;

export type PaidModelPolicy = {
  swarmMode: SwarmMode;
  disabledModes: StudioMode[];
  updatedAt?: string;
  updatedBy?: string;
  version?: number;
};

type PolicyRead = {
  value: PaidModelPolicy;
  etag?: string;
  version: number | null;
  cutoverReady?: boolean;
  fromLegacyBlob?: boolean;
};

let memoryPolicy: PaidModelPolicy | null = null;
let cachedPolicy: { value: PaidModelPolicy; expiresAt: number } | null = null;
let inFlightDisplayRead: Promise<PaidModelPolicy> | null = null;
let cacheGeneration = 0;

function defaultPolicy(): PaidModelPolicy {
  return {
    swarmMode: normalizeSwarmMode(process.env.SWARM_DEFAULT_MODE) ?? DEFAULT_SWARM_MODE,
    disabledModes: [],
  };
}

function normalizeDisabledModes(input: unknown): StudioMode[] {
  const list = Array.isArray(input) ? input : [];
  return SWARM_MODE_OPTIONS.map(mode => mode.id).filter(id => list.includes(id));
}

export class ModePolicyError extends Error {
  public readonly code?: string;
  public readonly retryAfterSeconds?: number;
  public readonly storageUnavailable?: boolean;

  constructor(
    public status: number,
    message: string,
    options?: { code?: string; retryAfterSeconds?: number; storageUnavailable?: boolean },
  ) {
    super(message);
    this.code = options?.code;
    this.retryAfterSeconds = options?.retryAfterSeconds;
    this.storageUnavailable = options?.storageUnavailable;
  }
}

function fromStorageError(error: StorageUnavailableError): ModePolicyError {
  return new ModePolicyError(error.status, error.message, {
    code: error.code,
    retryAfterSeconds: error.retryAfterSeconds,
    storageUnavailable: true,
  });
}

function recoveryRequiredError(): ModePolicyError {
  return new ModePolicyError(
    503,
    'Studio mode policy is awaiting migration or owner recovery. Ask the project owner to complete storage recovery.',
    { code: 'STATE_RECOVERY_REQUIRED', retryAfterSeconds: 300, storageUnavailable: true },
  );
}

async function readPolicyFromBlob(): Promise<PolicyRead> {
  assertBlobCircuitClosed();
  try {
    const stored = await get(PAID_MODEL_POLICY_PATH, { access: 'private', useCache: false });
    recordBlobSuccess();
    if (!stored) return { value: defaultPolicy(), version: null, fromLegacyBlob: true };
    if (stored.statusCode !== 200) throw new Error('Unexpected policy response.');
    const parsed = await new Response(stored.stream).json() as Partial<PaidModelPolicy>;
    return {
      etag: stored.blob.etag,
      version: null,
      fromLegacyBlob: true,
      value: {
        swarmMode: normalizeSwarmMode(parsed.swarmMode) ?? defaultPolicy().swarmMode,
        disabledModes: normalizeDisabledModes(parsed.disabledModes),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
        updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : undefined,
      },
    };
  } catch (error) {
    const wrapped = recordBlobFailure(error);
    throw fromStorageError(wrapped);
  }
}

async function readPolicyFromSupabase(): Promise<PolicyRead> {
  const db = getSupabaseClient();
  if (!db) {
    throw new ModePolicyError(503, 'Could not connect to the Studio mode database. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }
  const scope = annotationScope();
  const { data, error } = await db
    .from('music_studio_policies')
    .select('swarm_mode, disabled_modes, version, updated_at, updated_by')
    .eq('scope', scope)
    .maybeSingle();

  if (error) {
    throw new ModePolicyError(503, 'Could not load the Studio mode settings. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }

  if (data) {
    return {
      version: Number(data.version),
      cutoverReady: true,
      value: {
        swarmMode: normalizeSwarmMode(data.swarm_mode) ?? defaultPolicy().swarmMode,
        disabledModes: normalizeDisabledModes(data.disabled_modes),
        updatedAt: typeof data.updated_at === 'string' ? data.updated_at : undefined,
        updatedBy: typeof data.updated_by === 'string' ? data.updated_by : undefined,
        version: Number(data.version),
      },
    };
  }

  const cutover = await db
    .from('music_state_cutover')
    .select('policy_ready')
    .eq('scope', scope)
    .maybeSingle();
  if (cutover.error) {
    throw new ModePolicyError(503, 'Could not verify Studio mode migration state. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }
  if (cutover.data?.policy_ready === true || !requireStateCutoverReady()) {
    return { value: defaultPolicy(), version: null, cutoverReady: true };
  }
  if (allowLegacyBlobStateReads() && !isBlobCircuitOpen()) {
    return await readPolicyFromBlob();
  }
  throw recoveryRequiredError();
}

async function readPolicy(): Promise<PolicyRead> {
  const backend = resolveStateBackend();
  if (backend === 'memory') return { value: memoryPolicy ?? defaultPolicy(), version: memoryPolicy?.version ?? null, cutoverReady: true };
  if (backend === 'supabase') return readPolicyFromSupabase();
  if (backend === 'blob') return readPolicyFromBlob();
  throw new ModePolicyError(503, 'Studio mode storage is not configured. Configure Supabase durable state.', {
    code: 'STORAGE_UNAVAILABLE',
    retryAfterSeconds: 60,
    storageUnavailable: true,
  });
}

export async function getPaidModelPolicy(): Promise<PaidModelPolicy> {
  if (cachedPolicy && cachedPolicy.expiresAt > Date.now()) return cachedPolicy.value;
  if (inFlightDisplayRead) return inFlightDisplayRead;

  const generation = cacheGeneration;
  const pending = readPolicy()
    .then(({ value }) => {
      if (generation === cacheGeneration) {
        cachedPolicy = { value, expiresAt: Date.now() + DISPLAY_CACHE_TTL_MS };
      }
      return cachedPolicy && generation === cacheGeneration ? cachedPolicy.value : value;
    })
    .finally(() => {
      if (inFlightDisplayRead === pending) inFlightDisplayRead = null;
    });

  inFlightDisplayRead = pending;
  return pending;
}

export async function resolveEnabledSwarmMode(requested: unknown, useDefault = false): Promise<SwarmMode> {
  // Authorization checks always bypass the display cache and perform an authoritative read.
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
  disabledModes?: StudioMode[];
  confirmPolicyRecovery?: boolean;
  updatedBy: string;
}): Promise<PaidModelPolicy> {
  const backend = resolveStateBackend();
  const updatedBy = input.updatedBy.slice(0, 80);

  if (backend === 'supabase') {
    const db = getSupabaseClient();
    if (!db) {
      throw new ModePolicyError(503, 'Could not connect to the Studio mode database. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }

    let expectedVersion: number | null = null;
    let nextDisabled: Set<StudioMode>;
    let swarmMode: SwarmMode;
    let markReady = false;

    if (input.confirmPolicyRecovery) {
      if (!input.swarmMode || !Array.isArray(input.disabledModes)) {
        throw new ModePolicyError(400, 'Provide both swarmMode and disabledModes to confirm owner policy recovery.');
      }
      const existing = await db
        .from('music_studio_policies')
        .select('version')
        .eq('scope', annotationScope())
        .maybeSingle();
      if (existing.error) {
        throw new ModePolicyError(503, 'Could not inspect the existing mode policy.', {
          code: 'STORAGE_UNAVAILABLE',
          retryAfterSeconds: 60,
          storageUnavailable: true,
        });
      }
      expectedVersion = existing.data ? Number(existing.data.version) : null;
      nextDisabled = new Set(normalizeDisabledModes(input.disabledModes));
      swarmMode = input.swarmMode;
      if (swarmMode !== 'legacy' && nextDisabled.has(swarmMode)) {
        throw new ModePolicyError(400, 'Enable this mode before setting it as the default.');
      }
      markReady = true;
    } else {
      const currentRead = await readPolicyFromSupabase();
      if (currentRead.fromLegacyBlob) {
        throw recoveryRequiredError();
      }
      expectedVersion = currentRead.version;
      nextDisabled = new Set(currentRead.value.disabledModes);
      swarmMode = input.swarmMode ?? currentRead.value.swarmMode;
      if (input.modeAvailability) {
        const { id, enabled } = input.modeAvailability;
        if (enabled) nextDisabled.delete(id);
        else nextDisabled.add(id);
        if (swarmMode !== 'legacy' && nextDisabled.has(swarmMode)) {
          const [fallback] = availableStudioModes([...nextDisabled], Boolean(paidGeminiApiKey()));
          if (fallback) swarmMode = fallback.id;
        }
      } else if (swarmMode !== 'legacy' && nextDisabled.has(swarmMode)) {
        throw new ModePolicyError(400, 'Enable this mode before setting it as the default.');
      }
    }

    const { data, error } = await db.rpc('cas_music_studio_policy', {
      p_scope: annotationScope(),
      p_expected_version: expectedVersion,
      p_swarm_mode: swarmMode,
      p_disabled_modes: [...nextDisabled],
      p_updated_by: updatedBy,
      p_mark_ready: markReady,
    });
    if (error) {
      throw new ModePolicyError(503, 'Could not save the Studio mode settings. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
    if (!data?.applied) {
      cacheGeneration++;
      cachedPolicy = null;
      throw new ModePolicyError(409, 'Another admin updated the mode settings. Try the change again.');
    }

    const next: PaidModelPolicy = {
      swarmMode: normalizeSwarmMode(data.swarm_mode) ?? swarmMode,
      disabledModes: normalizeDisabledModes(data.disabled_modes),
      updatedAt: typeof data.updated_at === 'string' ? data.updated_at : new Date().toISOString(),
      updatedBy: typeof data.updated_by === 'string' ? data.updated_by : updatedBy,
      version: Number(data.version),
    };
    cacheGeneration++;
    memoryPolicy = next;
    cachedPolicy = { value: next, expiresAt: Date.now() + DISPLAY_CACHE_TTL_MS };
    return next;
  }

  if (backend === 'unconfigured') {
    throw new ModePolicyError(503, 'Studio mode storage is not configured. Configure Supabase durable state.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }

  const { value: current, etag } = backend === 'blob'
    ? await readPolicyFromBlob()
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
    updatedBy,
  };

  if (backend === 'blob') {
    assertBlobCircuitClosed();
    try {
      await put(PAID_MODEL_POLICY_PATH, JSON.stringify(next), {
        access: 'private',
        addRandomSuffix: false,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
        contentType: 'application/json',
      });
      recordBlobSuccess();
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) {
        cacheGeneration++;
        cachedPolicy = null;
        throw new ModePolicyError(409, 'Another admin updated the mode settings. Try the change again.');
      }
      throw fromStorageError(recordBlobFailure(error));
    }
  }

  cacheGeneration++;
  memoryPolicy = next;
  cachedPolicy = { value: next, expiresAt: Date.now() + DISPLAY_CACHE_TTL_MS };
  return next;
}

export function resetPaidModelPolicyForTests() {
  cacheGeneration++;
  memoryPolicy = null;
  cachedPolicy = null;
  inFlightDisplayRead = null;
}
