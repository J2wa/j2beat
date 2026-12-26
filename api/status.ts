import { GoogleGenAI } from '@google/genai';
import { GEMINI_KEY_HEADER, isGeminiKey } from '../shared/geminiKey.js';
import { GEMINI_NEON_MODEL, normalizeStudioMode, normalizeSwarmMode } from '../shared/models.js';
import { AdminGeminiKeyError, getAdminGeminiKeyForStatus, getAdminGeminiKeySettings, updateAdminGeminiKeySettings } from '../server/adminGeminiKeys.js';
import { geminiApiKeys, paidGeminiApiKey } from '../server/apiKeys.js';
import { requireAdmin, requireSession, session } from '../server/auth.js';
import { getPaidModelPolicy, ModePolicyError, setPaidModelPolicy, type PaidModelPolicy } from '../server/paidModelPolicy.js';
import { resolveAudioBackend, resolveStateBackend } from '../server/storageConfig.js';
import { sendStorageError } from '../server/storageErrors.js';
import { isSupabaseConfigured } from '../server/supabase.js';

function buildPaidModelStatus(
  isAdmin: boolean,
  policy: PaidModelPolicy,
  neonAvailable = Boolean(paidGeminiApiKey()),
) {
  const serverKeyConfigured = Boolean(paidGeminiApiKey());
  return {
    serverKeyConfigured,
    serverNeonAvailable: neonAvailable,
    swarmMode: policy.swarmMode,
    disabledModes: policy.disabledModes,
    ...(isAdmin
      ? {
          updatedAt: policy.updatedAt ?? null,
          updatedBy: policy.updatedBy ?? null,
        }
      : {}),
  };
}

function buildStorageStatus() {
  const audioBackend = resolveAudioBackend();
  const stateBackend = resolveStateBackend();
  return {
    state: stateBackend === 'unconfigured' ? 'unavailable' : audioBackend === 'unconfigured' ? 'degraded' : 'ok',
    audioBackend,
    stateBackend,
  };
}

async function checkGeminiKey(apiKey: string) {
  try {
    const ai = new GoogleGenAI({ apiKey });
    const httpOptions = { timeout: 6000 };
    try {
      const model = await ai.models.get({ model: GEMINI_NEON_MODEL, config: { httpOptions } });
      return Boolean(model.supportedActions?.includes('generateContent'));
    } catch (error) {
      const status = Number((error as { status?: number })?.status);
      if (status !== 403 && status !== 404) throw error;
      await ai.models.list({ config: { pageSize: 1, httpOptions } });
      return false;
    }
  } catch (error) {
    const status = Number((error as { status?: number })?.status);
    if ([400, 401, 403].includes(status)) {
      throw new AdminGeminiKeyError(400, 'Google rejected this Gemini API key. Check the key and its API permissions in Google AI Studio.');
    }
    throw new AdminGeminiKeyError(502, 'Could not check the key with Google. Try again shortly.');
  }
}

async function handleAdminGeminiKeys(req: any, res: any) {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  try {
    if (req.method === 'GET') return res.status(200).json(await getAdminGeminiKeySettings(admin.name));
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return res.status(405).json({ error: 'Use GET or POST for Gemini key settings.' });
    }
    const { action, apiKey, label, activeId } = req.body ?? {};
    if (action === 'add') {
      const displayName = typeof label === 'string' ? label.trim() : '';
      if (!isGeminiKey(apiKey) || !displayName || displayName.length > 64 || displayName.includes(apiKey)) {
        return res.status(400).json({ error: 'Provide a display name and a valid Gemini API key.' });
      }
      const neon = await checkGeminiKey(apiKey);
      return res.status(200).json(await updateAdminGeminiKeySettings(admin.name, { add: { key: apiKey, label: displayName, neon } }));
    }
    if (action === 'select' && (activeId === null || typeof activeId === 'string')) {
      return res.status(200).json(await updateAdminGeminiKeySettings(admin.name, { activeId }));
    }
    return res.status(400).json({ error: 'Choose a key or provide a new Gemini key to save.' });
  } catch (error) {
    if (error instanceof AdminGeminiKeyError) {
      if (error.storageUnavailable) return sendStorageError(res, error);
      return res.status(error.status).json({ error: error.message });
    }
    throw error;
  }
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query?.settings === 'gemini-keys') return handleAdminGeminiKeys(req, res);
  if (!requireSession(req, res)) return;

  if (req.method === 'GET') {
    const gemini = geminiApiKeys().length > 0;
    const openrouter = Boolean(process.env.OPENROUTER_API_KEY);
    const current = session(req);
    const isAdmin = current?.role === 'admin';
    try {
      const [policy, selected] = await Promise.all([getPaidModelPolicy(), getAdminGeminiKeyForStatus(req)]);
      return res.status(200).json({
        ready: Boolean(selected) || gemini || openrouter,
        providers: { gemini: Boolean(selected) || gemini, openrouter },
        primary: process.env.AI_PRIMARY_PROVIDER === 'openrouter' ? 'openrouter' : 'gemini',
        role: current?.role || 'user',
        supabaseConfigured: isSupabaseConfigured(),
        paidModel: buildPaidModelStatus(isAdmin, policy, selected?.neon),
        storage: buildStorageStatus(),
      });
    } catch (error) {
      if (error instanceof AdminGeminiKeyError || error instanceof ModePolicyError) {
        if (error.storageUnavailable) return sendStorageError(res, error);
        return res.status(error.status).json({ error: error.message });
      }
      return sendStorageError(res, {
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        message: 'Could not load the Studio mode settings. Try again shortly.',
      });
    }
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const { swarmMode, modeAvailability } = req.body ?? {};
    const nextMode = normalizeSwarmMode(swarmMode);
    const modeId = normalizeStudioMode(modeAvailability?.id);
    if (modeAvailability === undefined ? !nextMode
      : swarmMode !== undefined || !modeId || typeof modeAvailability.enabled !== 'boolean') {
      return res.status(400).json({ error: 'Provide a default swarmMode or a modeAvailability change with a Studio mode ID and boolean enabled value.' });
    }
    try {
      const updated = await setPaidModelPolicy({
        swarmMode: nextMode,
        modeAvailability: modeId ? { id: modeId, enabled: modeAvailability.enabled } : undefined,
        updatedBy: admin.name,
      });
      const selected = await getAdminGeminiKeyForStatus(req).catch(() => undefined);
      return res.status(200).json({
        paidModel: buildPaidModelStatus(true, updated, selected?.neon),
        storage: buildStorageStatus(),
      });
    } catch (error) {
      if (error instanceof ModePolicyError) {
        if (error.storageUnavailable) return sendStorageError(res, error);
        return res.status(error.status).json({ error: error.message });
      }
      return sendStorageError(res, {
        status: 503,
        code: 'STORAGE_UNAVAILABLE',
        retryAfterSeconds: 60,
        message: 'Could not save the Studio mode settings. Try again shortly.',
      });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, PUT, PATCH');
    return res.status(405).json({ error: 'Use GET, POST, PUT, or PATCH.' });
  }

  const apiKey = req.headers[GEMINI_KEY_HEADER];
  if (!isGeminiKey(apiKey)) return res.status(400).json({ error: 'Enter a valid Gemini API key.' });

  try {
    return res.status(200).json({ neon: await checkGeminiKey(apiKey) });
  } catch (error) {
    if (error instanceof AdminGeminiKeyError) return res.status(error.status).json({ error: error.message });
    throw error;
  }
}
