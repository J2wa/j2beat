import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { DEFAULT_MODEL, GEMINI_NEON_MODEL, isModelId, type ModelId } from '../shared/models.js';
import { geminiApiKeys, geminiKeyContext, requestPaidGeminiKey } from '../server/apiKeys.js';
import { requireSession, session } from '../server/auth.js';
import { AnalysisError } from '../server/providers.js';
import { refineSingleSegment } from '../server/swarm/refineSegment.js';
import { buildCacheReport, cacheRevision, hashAudio, RevisionInProgress, withCacheUsage } from '../server/musicCache.js';

export const config = { maxDuration: 120 };

async function handler(req: any, res: any) {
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
  const currentSession = session(req);
  const paidKey = requestPaidGeminiKey(req);

  if (requestedModel === GEMINI_NEON_MODEL && !paidKey) {
    return res.status(403).json({
      error: 'Connect a paid Gemini API key with Gemini 4 Neon access in Studio.',
    });
  }
  if (!geminiApiKeys().length && !paidKey && !process.env.OPENROUTER_API_KEY) {
    return res.status(503).json({ error: 'Ask the project owner to configure a Gemini API key.' });
  }

  try {
    const result = await geminiKeyContext.run(paidKey, () =>
      withCacheUsage(currentSession!.name,'clip_revision',async context => {
      context.force = b.forceFresh === true;
      context.assignment = typeof b.assignmentScope === 'string' ? b.assignmentScope.slice(0,120) : undefined;
      context.audio = hashAudio(b.audioClip.data);
      const revised = await cacheRevision(context,[b.fullAnnotation,b.segmentIndex,b.feedback,
        b.totalDuration,b.audioClip.type,b.audioClip.clipStartSec,b.audioClip.clipEndSec,requestedModel],async () => {
        context.regenerated.add('Selected segment');
        return refineSingleSegment({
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
        });
      }, value=>Boolean(value.text?.trim() && value.updatedSection));
      return {...revised,estimatedCostUsd:context.reused.has('Identical revision') ? 0 : revised.estimatedCostUsd,cache:buildCacheReport(context)};
      }),
    );
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof RevisionInProgress) return res.status(409).json({ error:error.message });
    if (error instanceof AnalysisError) return res.status(error.status).json({ error: error.message });
    return res.status(502).json({ error: error instanceof Error ? error.message : 'Surgical segment refinement failed.' });
  }
}

export default withAdminGeminiKey(handler);
