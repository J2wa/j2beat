import { BlobPreconditionFailedError, get, put } from '@vercel/blob';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { adminGeminiKeyContext, geminiApiKeys } from './apiKeys.js';
import { sameOrigin, session } from './auth.js';
import { assertBlobCircuitClosed, isBlobCircuitOpen, recordBlobFailure, recordBlobSuccess } from './blobCircuitBreaker.js';
import { annotationScope } from './exportIdentity.js';
import { accountStateHash, allowLegacyBlobStateReads, requireStateCutoverReady, resolveStateBackend } from './storageConfig.js';
import { sendStorageError, StorageUnavailableError } from './storageErrors.js';
import { getSupabaseClient } from './supabase.js';

export type SavedKey = { id: string; label: string; key: string; neon: boolean };
export type KeySettings = { activeId: string | null; keys: SavedKey[] };
export type EncryptedKeyPayload = { iv: string; tag: string; data: string };
type KeyUpdate = { add: Omit<SavedKey, 'id'> } | { activeId: string | null };
type SettingsRead = { settings: KeySettings; etag?: string; version: number | null; fromLegacyBlob?: boolean };

const deriveKey = promisify(scrypt);
const STATUS_CACHE_TTL_MS = 60_000;
const localSettings = new Map<string, KeySettings>();
const statusKeyCache = new Map<string, { value: { id: string; neon: boolean } | null; expiresAt: number }>();
const inFlightStatusReads = new Map<string, Promise<{ id: string; neon: boolean } | undefined>>();
const statusGenerations = new Map<string, number>();

export class AdminGeminiKeyError extends Error {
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

function fromStorageError(error: StorageUnavailableError): AdminGeminiKeyError {
  return new AdminGeminiKeyError(error.status, error.message, {
    code: error.code,
    retryAfterSeconds: error.retryAfterSeconds,
    storageUnavailable: true,
  });
}

function recoveryRequiredError(): AdminGeminiKeyError {
  return new AdminGeminiKeyError(
    503,
    'Admin Gemini key settings are awaiting migration or owner recovery.',
    { code: 'STATE_RECOVERY_REQUIRED', retryAfterSeconds: 300, storageUnavailable: true },
  );
}

export function accountHashForKeys(account: string): string {
  return accountStateHash(account);
}

export function storePathForAccount(account: string): string {
  return `config/admin-gemini-keys/${accountHashForKeys(account)}.json`;
}

async function encryptionKey(salt: string) {
  const secret = process.env.MUSIC_API_KEY_STORAGE_SECRET || process.env.ADMIN_PASSWORD;
  if (!secret) throw new Error('Missing API key storage secret.');
  return await deriveKey(secret, salt, 32) as Buffer;
}

export async function encryptKeySettings(settings: KeySettings, salt: string): Promise<EncryptedKeyPayload> {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await encryptionKey(salt), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

export async function decryptKeySettings(payload: string | EncryptedKeyPayload, salt: string): Promise<KeySettings> {
  const { iv, tag, data } = typeof payload === 'string' ? JSON.parse(payload) as EncryptedKeyPayload : payload;
  const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(salt), Buffer.from(iv, 'base64'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
}

function invalidateStatusCache(account: string) {
  statusGenerations.set(account, (statusGenerations.get(account) ?? 0) + 1);
  statusKeyCache.delete(account);
  inFlightStatusReads.delete(account);
}

async function readSettingsFromBlob(account: string): Promise<SettingsRead> {
  const empty: KeySettings = { activeId: null, keys: [] };
  const path = storePathForAccount(account);
  assertBlobCircuitClosed();
  try {
    const stored = await get(path, { access: 'private', useCache: false });
    recordBlobSuccess();
    if (!stored) return { settings: empty, version: null, fromLegacyBlob: true };
    if (stored.statusCode !== 200) throw new Error('Unexpected credential store response.');
    const body = await new Response(stored.stream).text();
    return { settings: await decryptKeySettings(body, path), etag: stored.blob.etag, version: null, fromLegacyBlob: true };
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && /Missing API key storage secret|Unsupported state or unable to authenticate data/.test(error.message))) {
      throw new AdminGeminiKeyError(503, 'Could not load your Gemini key settings. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
    throw fromStorageError(recordBlobFailure(error));
  }
}

async function readSettingsFromSupabase(account: string): Promise<SettingsRead> {
  const empty: KeySettings = { activeId: null, keys: [] };
  const db = getSupabaseClient();
  if (!db) {
    throw new AdminGeminiKeyError(503, 'Could not connect to the Gemini key settings database. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }
  const scope = annotationScope();
  const accountHash = accountHashForKeys(account);
  const { data, error } = await db
    .from('music_admin_gemini_keys')
    .select('encryption_salt, ciphertext, version')
    .eq('scope', scope)
    .eq('account_hash', accountHash)
    .maybeSingle();

  if (error) {
    throw new AdminGeminiKeyError(503, 'Could not load your Gemini key settings. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }

  if (data) {
    try {
      const settings = await decryptKeySettings(data.ciphertext as EncryptedKeyPayload, String(data.encryption_salt));
      return { settings, version: Number(data.version) };
    } catch {
      throw new AdminGeminiKeyError(503, 'Could not decrypt your Gemini key settings. Verify MUSIC_API_KEY_STORAGE_SECRET or ADMIN_PASSWORD.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
  }

  const cutover = await db
    .from('music_state_cutover')
    .select('admin_keys_ready')
    .eq('scope', scope)
    .maybeSingle();
  if (cutover.error) {
    throw new AdminGeminiKeyError(503, 'Could not verify Gemini key migration state. Try again shortly.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }
  if (cutover.data?.admin_keys_ready === true || !requireStateCutoverReady()) {
    return { settings: empty, version: null };
  }
  if (allowLegacyBlobStateReads() && !isBlobCircuitOpen()) {
    return await readSettingsFromBlob(account);
  }
  throw recoveryRequiredError();
}

async function readSettings(account: string): Promise<SettingsRead> {
  const empty: KeySettings = { activeId: null, keys: [] };
  const backend = resolveStateBackend();
  if (backend === 'memory') return { settings: localSettings.get(account) ?? empty, version: null };
  if (backend === 'supabase') return readSettingsFromSupabase(account);
  if (backend === 'blob') return readSettingsFromBlob(account);
  throw new AdminGeminiKeyError(503, 'Admin Gemini key storage is not configured. Configure Supabase durable state.', {
    code: 'STORAGE_UNAVAILABLE',
    retryAfterSeconds: 60,
    storageUnavailable: true,
  });
}

function summarize(settings: KeySettings) {
  return {
    activeId: settings.activeId,
    defaultConfigured: geminiApiKeys().length > 0,
    keys: settings.keys.map(({ id, label, neon }) => ({ id, label, neon })),
  };
}

export async function getAdminGeminiKeySettings(account: string) {
  return summarize((await readSettings(account)).settings);
}

export async function updateAdminGeminiKeySettings(account: string, change: KeyUpdate) {
  const backend = resolveStateBackend();
  if (backend === 'unconfigured') {
    throw new AdminGeminiKeyError(503, 'Admin Gemini key storage is not configured. Configure Supabase durable state.', {
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      storageUnavailable: true,
    });
  }
  const { settings, etag, version, fromLegacyBlob } = await readSettings(account);
  if (backend === 'supabase' && fromLegacyBlob) {
    throw recoveryRequiredError();
  }

  let next: KeySettings;
  if ('add' in change) {
    if (settings.keys.some(saved => saved.key === change.add.key)) {
      throw new AdminGeminiKeyError(409, 'This Gemini key is already saved.');
    }
    next = { ...settings, keys: [...settings.keys, { ...change.add, id: randomUUID() }] };
  } else {
    if (change.activeId !== null && !settings.keys.some(key => key.id === change.activeId)) {
      throw new AdminGeminiKeyError(400, 'Choose Vercel default or one of your saved Gemini API keys.');
    }
    next = { ...settings, activeId: change.activeId };
  }

  const salt = storePathForAccount(account);
  if (backend === 'supabase') {
    const db = getSupabaseClient();
    if (!db) {
      throw new AdminGeminiKeyError(503, 'Could not save your Gemini key settings. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
    let ciphertext: EncryptedKeyPayload;
    try {
      ciphertext = await encryptKeySettings(next, salt);
    } catch {
      throw new AdminGeminiKeyError(503, 'Could not save your Gemini key settings. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
    const { data, error } = await db.rpc('cas_music_admin_gemini_keys', {
      p_scope: annotationScope(),
      p_account_hash: accountHashForKeys(account),
      p_expected_version: version,
      p_encryption_salt: salt,
      p_ciphertext: ciphertext,
      p_key_count: next.keys.length,
    });
    if (error) {
      throw new AdminGeminiKeyError(503, 'Could not save your Gemini key settings. Try again shortly.', {
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        storageUnavailable: true,
      });
    }
    if (!data?.applied) {
      throw new AdminGeminiKeyError(409, 'Your key settings changed in another tab. Try again.');
    }
  } else if (backend === 'blob') {
    assertBlobCircuitClosed();
    try {
      await put(salt, JSON.stringify(await encryptKeySettings(next, salt)), {
        access: 'private',
        addRandomSuffix: false,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
        contentType: 'application/json',
      });
      recordBlobSuccess();
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) {
        throw new AdminGeminiKeyError(409, 'Your key settings changed in another tab. Try again.');
      }
      throw fromStorageError(recordBlobFailure(error));
    }
  } else {
    localSettings.set(account, next);
  }

  invalidateStatusCache(account);
  return summarize(next);
}

export async function getAdminGeminiKey(req: any) {
  const current = sameOrigin(req) ? session(req) : null;
  if (current?.role !== 'admin') return undefined;
  const { settings } = await readSettings(current.name);
  return settings.keys.find(key => key.id === settings.activeId);
}

export async function getAdminGeminiKeyForStatus(req: any): Promise<{ id: string; neon: boolean } | undefined> {
  const current = sameOrigin(req) ? session(req) : null;
  if (current?.role !== 'admin') return undefined;
  const account = current.name;
  const cached = statusKeyCache.get(account);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value ?? undefined;
  }
  const existing = inFlightStatusReads.get(account);
  if (existing) return existing;

  const generation = statusGenerations.get(account) ?? 0;
  const pending = readSettings(account)
    .then(({ settings }) => {
      const active = settings.keys.find(key => key.id === settings.activeId);
      const summary = active ? { id: active.id, neon: active.neon } : null;
      if ((statusGenerations.get(account) ?? 0) === generation) {
        statusKeyCache.set(account, { value: summary, expiresAt: Date.now() + STATUS_CACHE_TTL_MS });
      }
      return summary ?? undefined;
    })
    .finally(() => {
      if (inFlightStatusReads.get(account) === pending) inFlightStatusReads.delete(account);
    });

  inFlightStatusReads.set(account, pending);
  return pending;
}

export function withAdminGeminiKey(
  handler: (req: any, res: any) => Promise<unknown>,
  appliesTo: (req: any) => boolean = req => req.method === 'POST',
) {
  return async (req: any, res: any) => {
    if (!appliesTo(req)) return handler(req, res);
    try {
      const selected = await getAdminGeminiKey(req);
      if (!selected) return handler(req, res);
      return adminGeminiKeyContext.run(selected, () => handler(req, res));
    } catch (error) {
      if (error instanceof AdminGeminiKeyError) {
        if (error.storageUnavailable) {
          return sendStorageError(res, error);
        }
        res.setHeader('Cache-Control', 'no-store');
        return res.status(error.status).json({ error: error.message });
      }
      throw error;
    }
  };
}

export function resetAdminGeminiKeysForTests() {
  localSettings.clear();
  statusKeyCache.clear();
  inFlightStatusReads.clear();
  statusGenerations.clear();
}
