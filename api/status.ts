import { GoogleGenAI } from '@google/genai';
import { GEMINI_KEY_HEADER, isGeminiKey } from '../shared/geminiKey.js';
import { GEMINI_NEON_MODEL, isSwarmMode, type SwarmMode } from '../shared/models.js';
import { geminiApiKeys, paidGeminiApiKey } from '../server/apiKeys.js';
import { requireAdmin, requireSession, session } from '../server/auth.js';
import { PAID_MODEL_DISABLED_MESSAGE } from '../server/modelAccess.js';
import { getPaidModelPolicy, setPaidModelPolicy } from '../server/paidModelPolicy.js';
import { isSupabaseConfigured } from '../server/supabase.js';

function buildPaidModelStatus(
  isAdmin: boolean,
  policy: { enabled: boolean; swarmMode?: SwarmMode; updatedAt?: string; updatedBy?: string },
) {
  const serverKeyConfigured = Boolean(paidGeminiApiKey());
  const allowed = isAdmin || policy.enabled;
  return {
    regularUsersEnabled: policy.enabled,
    allowed,
    serverKeyConfigured,
    serverNeonAvailable: allowed && serverKeyConfigured,
    swarmMode: policy.swarmMode ?? 'balanced',
    ...(isAdmin
      ? {
          updatedAt: policy.updatedAt ?? null,
          updatedBy: policy.updatedBy ?? null,
        }
      : {}),
  };
}

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (!requireSession(req, res)) return;

  if (req.method === 'GET') {
    const gemini = geminiApiKeys().length > 0;
    const openrouter = Boolean(process.env.OPENROUTER_API_KEY);
    const current = session(req);
    const isAdmin = current?.role === 'admin';
    const policy = await getPaidModelPolicy();
    return res.status(200).json({
      ready: gemini || openrouter,
      providers: { gemini, openrouter },
      primary: process.env.AI_PRIMARY_PROVIDER === 'openrouter' ? 'openrouter' : 'gemini',
      role: current?.role || 'user',
      supabaseConfigured: isSupabaseConfigured(),
      paidModel: buildPaidModelStatus(isAdmin, policy),
    });
  }

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const current = await getPaidModelPolicy();
    const hasEnabled = req.body?.regularUsersEnabled !== undefined;
    const hasSwarmMode = req.body?.swarmMode !== undefined;
    if (!hasEnabled && !hasSwarmMode) {
      return res.status(400).json({ error: 'Provide regularUsersEnabled or swarmMode.' });
    }
    if (hasEnabled && typeof req.body.regularUsersEnabled !== 'boolean') {
      return res.status(400).json({ error: 'Provide regularUsersEnabled as a boolean.' });
    }
    if (hasSwarmMode && !isSwarmMode(req.body.swarmMode)) {
      return res.status(400).json({ error: 'Provide swarmMode as balanced, budget, or legacy.' });
    }
    try {
      const updated = await setPaidModelPolicy({
        enabled: hasEnabled ? req.body.regularUsersEnabled : current.enabled,
        swarmMode: hasSwarmMode ? req.body.swarmMode : current.swarmMode,
        updatedBy: admin.name,
      });
      return res.status(200).json({
        paidModel: buildPaidModelStatus(true, updated),
      });
    } catch {
      return res.status(503).json({
        error: 'Could not save the paid model setting. Check Vercel Blob storage configuration and retry.',
      });
    }
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, PUT, PATCH');
    return res.status(405).json({ error: 'Use GET, POST, PUT, or PATCH.' });
  }

  const isAdmin = session(req)?.role === 'admin';
  if (!isAdmin) {
    const policy = await getPaidModelPolicy();
    if (!policy.enabled) {
      return res.status(403).json({ error: PAID_MODEL_DISABLED_MESSAGE });
    }
  }

  const apiKey = req.headers[GEMINI_KEY_HEADER];
  if (!isGeminiKey(apiKey)) return res.status(400).json({ error: 'Enter a valid Gemini API key.' });

  try {
    const ai = new GoogleGenAI({ apiKey });
    const httpOptions = { timeout: 6000 };
    let neon = false;
    try {
      const model = await ai.models.get({ model: GEMINI_NEON_MODEL, config: { httpOptions } });
      neon = Boolean(model.supportedActions?.includes('generateContent'));
    } catch (error) {
      const status = Number((error as { status?: number })?.status);
      if (status !== 403 && status !== 404) throw error;
      // Check the key separately when the project cannot access Neon.
      await ai.models.list({ config: { pageSize: 1, httpOptions } });
    }
    return res.status(200).json({ neon });
  } catch (error) {
    const status = Number((error as { status?: number })?.status);
    if ([400, 401, 403].includes(status)) {
      return res.status(400).json({
        error: 'Google rejected this Gemini API key. Check the key and its API permissions in Google AI Studio.',
      });
    }
    return res.status(502).json({ error: 'Could not check the key with Google. Try again shortly.' });
  }
}
