import { GEMINI_KEY_HEADER, isGeminiKey } from '../shared/geminiKey.js';
import { DEFAULT_MODEL, GEMINI_NEON_MODEL, isModelId, type ModelId } from '../shared/models.js';
import { geminiApiKeys, geminiKeyContext, paidGeminiApiKey } from '../server/apiKeys.js';
import { requireSession, session } from '../server/auth.js';
import { getPaidModelPolicy } from '../server/paidModelPolicy.js';
import { AnalysisError } from '../server/providers.js';
import { refineSingleSegment } from '../server/swarm/refineSegment.js';

export const config = { maxDuration: 120 };

export default async function handler(req: any, res: any) {
  if (!requireSession(req, res)) return;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST for segment refinement.' });
  }

  const b = req.body || {};
  if (
    typeof b.fullAnnotation !== 'string' ||
    !b.fullAnnotation.trim() ||
    b.fullAnnotation.length > 150000 ||
    !Number.isInteger(b.segmentIndex) ||
    b.segmentIndex < 0 ||
    typeof b.feedback !== 'string' ||
    !b.feedback.trim() ||
    b.feedback.length > 4000 ||
    !b.audioClip ||
    typeof b.audioClip.data !== 'string' ||
    b.audioClip.data.length > 4194304 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(b.audioClip.data) ||
    typeof b.audioClip.type !== 'string' ||
    !/^audio\/[a-z0-9.+-]+$/i.test(b.audioClip.type)
  ) {
    return res.status(400).json({ error: 'Provide a valid audio clip, annotation, segment index, and correction instructions.' });
  }

  const requestedModel: ModelId = isModelId(b.model) ? b.model : DEFAULT_MODEL;
  const policy = await getPaidModelPolicy();
  const currentSession = session(req);
  const isAdmin = currentSession?.role === 'admin';
  const allowed = isAdmin || policy.enabled;
  const headerKey = req.headers?.[GEMINI_KEY_HEADER];
  const paidKey = allowed ? (isGeminiKey(headerKey) ? headerKey : paidGeminiApiKey()) : undefined;

  if (requestedModel === GEMINI_NEON_MODEL && !paidKey) {
    return res.status(403).json({
      error: allowed
        ? 'Connect a paid Gemini API key with Gemini 4 Neon access in Studio.'
        : 'Paid model API is currently turned off for regular users by an administrator.',
    });
  }
  if (!geminiApiKeys().length && !paidKey && !process.env.OPENROUTER_API_KEY) {
    return res.status(503).json({ error: 'Ask the project owner to configure a Gemini API key.' });
  }

  try {
    const result = await geminiKeyContext.run(paidKey, () =>
      refineSingleSegment({
        runId: typeof b.runId === 'string' ? b.runId : null,
        fullAnnotation: b.fullAnnotation,
        segmentIndex: b.segmentIndex,
        totalDuration: typeof b.totalDuration === 'number' && Number.isFinite(b.totalDuration) ? b.totalDuration : 0,
        audioClip: {
          data: b.audioClip.data,
          type: b.audioClip.type,
          clipStartSec: Number(b.audioClip.clipStartSec ?? 0),
          clipEndSec: Number(b.audioClip.clipEndSec ?? 0),
        },
        feedback: b.feedback,
        requestedModel,
        createdBy: currentSession?.name ?? null,
      }),
    );
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof AnalysisError) return res.status(error.status).json({ error: error.message });
    return res.status(502).json({ error: error instanceof Error ? error.message : 'Surgical segment refinement failed.' });
  }
}
