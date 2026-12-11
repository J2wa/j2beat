import { BlobPreconditionFailedError, get, put } from '@vercel/blob';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt } from 'node:crypto';
import { promisify } from 'node:util';
import { adminGeminiKeyContext, geminiApiKeys, paidGeminiApiKey } from './apiKeys.js';
import { sameOrigin, session } from './auth.js';

type SavedKey = { id: string; label: string; key: string; neon: boolean };
type KeySettings = { activeId: string | null; keys: SavedKey[] };
type KeyUpdate = { add: Omit<SavedKey, 'id'> } | { activeId: string | null };

const deriveKey = promisify(scrypt);
const localSettings = new Map<string, KeySettings>();

export class AdminGeminiKeyError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function storePath(account: string) {
  const id = createHash('sha256').update(account).digest('hex');
  return `config/admin-gemini-keys/${id}.json`;
}

async function encryptionKey(path: string) {
  const secret = process.env.MUSIC_API_KEY_STORAGE_SECRET || process.env.ADMIN_PASSWORD;
  if (!secret) throw new Error('Missing API key storage secret.');
  return await deriveKey(secret, path, 32) as Buffer;
}

async function encrypt(settings: KeySettings, path: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', await encryptionKey(path), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
}

async function decrypt(body: string, path: string): Promise<KeySettings> {
  const { iv, tag, data } = JSON.parse(body);
  const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(path), Buffer.from(iv, 'base64'), { authTagLength: 16 });
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8'));
}

function hasBlobBackend() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL);
}

async function readSettings(account: string): Promise<{ settings: KeySettings; etag?: string }> {
  const empty: KeySettings = { activeId: null, keys: [] };
  if (!hasBlobBackend()) return { settings: localSettings.get(account) ?? empty };
  const path = storePath(account);
  try {
    const stored = await get(path, { access: 'private', useCache: false });
    if (!stored) return { settings: empty };
    if (stored.statusCode !== 200) throw new Error('Unexpected credential store response.');
    return { settings: await decrypt(await new Response(stored.stream).text(), path), etag: stored.blob.etag };
  } catch {
    throw new AdminGeminiKeyError(503, 'Could not load your Gemini key settings. Try again shortly.');
  }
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
  const { settings, etag } = await readSettings(account);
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
  if (hasBlobBackend()) {
    try {
      const path = storePath(account);
      await put(path, await encrypt(next, path), {
        access: 'private',
        addRandomSuffix: false,
        ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
        contentType: 'application/json',
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) {
        throw new AdminGeminiKeyError(409, 'Your key settings changed in another tab. Try again.');
      }
      throw new AdminGeminiKeyError(503, 'Could not save your Gemini key settings. Try again shortly.');
    }
  } else {
    localSettings.set(account, next);
  }
  return summarize(next);
}

export async function getAdminGeminiKey(req: any) {
  const current = sameOrigin(req) ? session(req) : null;
  if (current?.role !== 'admin') return undefined;
  const { settings } = await readSettings(current.name);
  return settings.keys.find(key => key.id === settings.activeId);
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
        res.setHeader('Cache-Control', 'no-store');
        return res.status(error.status).json({ error: error.message });
      }
      throw error;
    }
  };
}
