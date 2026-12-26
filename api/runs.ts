import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { AnnotationDraftError, clearPendingAnnotation, getPendingAnnotation, getStoredPendingAnnotation } from '../server/annotationDraft.js';
import { listRunHistory, readRunCursor } from '../server/runHistory.js';
import { computeAnnotationDiff } from '../shared/annotationDiff.js';
import { cleanTimelineDescriptions, parseAnnotation } from '../shared/annotationParser.js';
import { GEMINI_KEY_HEADER, isGeminiKey } from '../shared/geminiKey.js';
import { paidGeminiApiKey } from '../server/apiKeys.js';
import { requireAdmin, requireSession, session } from '../server/auth.js';
import { buildEmbeddingSummary, embedText } from '../server/embeddings.js';
import { musicCacheAdmin, updateMusicCache } from '../server/musicCache.js';
import { sendStorageError } from '../server/storageErrors.js';
import {
  canFinalizeRun,
  finalizeRun,
  getFinalizationReceipt,
  getRunById,
  isSupabaseConfigured,
  listLibraryRuns,
  saveRevision,
  setGoldStatus,
} from '../server/supabase.js';

export const config = { maxDuration: 300 };

function splitCleanTags(value?: string): string[] {
  if (!value) return [];
  return [...new Set(value.split(',').map(s => s.trim()).filter(s => s && !/^(?:none|n\/a)$/i.test(s)))];
}

async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.query?.view === 'exports') {
    const { default: handleExports } = await import('../server/annotationExports.js');
    return handleExports(req, res);
  }
  if (!requireSession(req, res)) return;

  if (req.query?.view === 'cache') {
    if (!requireAdmin(req,res)) return;
    if (req.method !== 'GET' && req.method !== 'PATCH') return res.status(405).json({error:'Use GET or PATCH for cache settings.'});
    try {
      if (req.method === 'PATCH' && !await updateMusicCache(req.body ?? {})) {
        return res.status(400).json({error:'Could not apply the requested cache change.'});
      }
      const admin = await musicCacheAdmin();
      if (admin) return res.status(200).json(admin);
    } catch { /* Cache administration is unavailable while storage is offline. */ }
    return res.status(503).json({error:'Cache administration is unavailable. Check the database migration and connection.'});
  }

  if (req.method === 'GET') {
    if (req.query?.view === 'pending') {
      try {
        return res.status(200).json({ pending: await getPendingAnnotation(session(req)!.name) });
      } catch (error) {
        if (error instanceof AnnotationDraftError) {
          if (error.storageUnavailable) return sendStorageError(res, error);
          return res.status(error.status).json({ error: error.message });
        }
        throw error;
      }
    }
    if (req.query?.view === 'history') {
      const user = session(req)!;
      const filter = req.query.account;
      if (filter !== undefined && (typeof filter !== 'string' || filter.length > 80)) return res.status(400).json({error:'Invalid account filter.'});
      if (user.role !== 'admin' && filter !== undefined && filter !== user.name) return res.status(403).json({error:'Administrator access is required.'});
      let cursor;
      try { cursor = readRunCursor(req.query.cursor); }
      catch { return res.status(400).json({error:'Invalid history cursor.'}); }
      try { return res.status(200).json(await listRunHistory(user.role === 'admin' ? filter || null : user.name, cursor)); }
      catch { return res.status(503).json({error: isSupabaseConfigured() ? 'Could not load annotation history.' : 'The annotation database is not connected.'}); }
    }
    const limit = Math.min(100, Math.max(1, Number(req.query?.limit ?? 50)));
    const goldOnly = req.query?.goldOnly === 'true' || req.query?.goldOnly === '1';
    const runs = await listLibraryRuns({ limit, goldOnly });
    return res.status(200).json({ supabaseConfigured: isSupabaseConfigured(), runs });
  }

  if (req.method === 'PATCH') {
    const admin = requireAdmin(req, res);
    if (!admin) return;
    const { id, isGold, isEvalHoldout } = req.body || {};
    if (typeof id !== 'string' || !id.trim()) {
      return res.status(400).json({ error: 'Provide a valid final annotation id.' });
    }
    const ok = await setGoldStatus(id, {
      isGold: typeof isGold === 'boolean' ? isGold : undefined,
      isEvalHoldout: typeof isEvalHoldout === 'boolean' ? isEvalHoldout : undefined,
    });
    if (!ok) return res.status(503).json({ error: 'Could not update Gold status. Check Supabase configuration.' });
    return res.status(200).json({ ok: true });
  }

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST, PATCH');
    return res.status(405).json({ error: 'Use GET, POST, or PATCH.' });
  }

  const b = req.body || {};
  const currentUser = session(req);

  if (b.action === 'log-revision') {
    const id = await saveRevision({
      runId: typeof b.runId === 'string' ? b.runId : null,
      createdBy: currentUser?.name ?? null,
      revisionType: typeof b.revisionType === 'string' ? b.revisionType.slice(0, 64) : 'manual_edit',
      fieldId: typeof b.fieldId === 'string' ? b.fieldId.slice(0, 32) : null,
      segmentIndex: Number.isInteger(b.segmentIndex) ? b.segmentIndex : null,
      instruction: typeof b.instruction === 'string' ? b.instruction : null,
      beforeText: typeof b.beforeText === 'string' ? b.beforeText : null,
      afterText: typeof b.afterText === 'string' ? b.afterText : null,
      fieldDiffs: b.fieldDiffs ?? null,
      accepted: typeof b.accepted === 'boolean' ? b.accepted : true,
      estimatedCostUsd: typeof b.estimatedCostUsd === 'number' ? b.estimatedCostUsd : 0,
    });
    return res.status(200).json({ logged: Boolean(id), id, supabaseConfigured: isSupabaseConfigured() });
  }

  if (b.action !== 'finalize') {
    return res.status(400).json({ error: 'Unsupported runs action.' });
  }

  if (typeof b.finalText !== 'string' || !b.finalText.trim() || b.finalText.length > 150000) {
    return res.status(400).json({ error: 'Provide the finalized annotation text.' });
  }

  const finalText = cleanTimelineDescriptions(b.finalText);
  const requestedRunId = typeof b.runId === 'string' && b.runId.trim() ? b.runId.trim() : null;
  const account = currentUser!.name;
  let draft: Awaited<ReturnType<typeof getStoredPendingAnnotation>> = null;
  let draftReadError: AnnotationDraftError | undefined;
  try {
    draft = await getStoredPendingAnnotation(account);
  } catch (error) {
    if (!(error instanceof AnnotationDraftError)) throw error;
    draftReadError = error;
  }
  if (typeof b.draftId === 'string' && draft?.id !== b.draftId) {
    const identity = { id: b.draftId, runId: requestedRunId };
    const saved = await getFinalizationReceipt(account, identity, finalText)
      ?? (finalText !== b.finalText ? await getFinalizationReceipt(account, identity, b.finalText) : null);
    if (saved) {
      return res.status(200).json({
        supabaseConfigured: true,
        finalId: saved.id,
        isGold: saved.is_gold,
        isEvalHoldout: saved.is_eval_holdout,
        diff: saved.structured_diff ?? computeAnnotationDiff(finalText, finalText),
      });
    }
  }
  if (draftReadError) {
    if (draftReadError.storageUnavailable) return sendStorageError(res, draftReadError);
    return res.status(draftReadError.status).json({ error: draftReadError.message });
  }
  if (b.draftId != null && (typeof b.draftId !== 'string' || draft?.id !== b.draftId)) {
    return res.status(409).json({ error: 'This draft is no longer pending. Reload Studio to check its status.' });
  }
  const matchesPending = draft && (
    b.draftId === draft.id ||
    (requestedRunId && requestedRunId === draft.runId) ||
    (!draft.runId && b.initialText === draft.text)
  );
  const pending = matchesPending ? draft : null;
  const runId = pending ? pending.runId : requestedRunId;
  try {
    if (runId && !await canFinalizeRun(runId, account, currentUser?.role === 'admin')) {
      return res.status(403).json({ error: 'This run is unavailable for finalization.' });
    }
  } catch {
    return res.status(503).json({ error: 'Could not verify permission to finalize this run.' });
  }
  let initialText = pending?.text ?? (typeof b.initialText === 'string' ? b.initialText : '');
  if (!initialText && runId) {
    const existing = await getRunById(runId, account);
    initialText = existing?.initial_ai_output ?? finalText;
  }
  if (!initialText) initialText = finalText;

  const parsed = parseAnnotation(finalText);
  const diff = computeAnnotationDiff(initialText, finalText);
  const genreTags = splitCleanTags(parsed.globalMetadata.genreEraSceneTags);
  const instrumentTags = [...new Set([
    ...splitCleanTags(parsed.globalMetadata.instrumentationTags),
    ...parsed.sections.flatMap(s => splitCleanTags(s.instruments)),
  ])].slice(0, 40);
  const vocalText = (parsed.globalMetadata.vocal || '').trim().toLowerCase();
  const isVocal = vocalText !== 'n/a' && (Boolean(parsed.globalMetadata.vocalTags?.trim()) || (vocalText !== '' && !/instrumental/.test(vocalText)));

  const headerKey = req.headers?.[GEMINI_KEY_HEADER];
  const fallbackEmbedKey = isGeminiKey(headerKey) ? headerKey : paidGeminiApiKey();

  const embedding = isSupabaseConfigured()
    ? await embedText(buildEmbeddingSummary(parsed), fallbackEmbedKey)
    : null;

  const isAdmin = currentUser?.role === 'admin';
  const database = isSupabaseConfigured();
  const requestedGold = Boolean(b.isGold);
  const requestedHoldout = isAdmin && Boolean(b.isEvalHoldout);

  try {
    const saved = await finalizeRun({
      runId,
      originalFilename: typeof b.originalFilename === 'string' && b.originalFilename.length <= 500 ? b.originalFilename.trim() : undefined,
      standaloneId: pending && !runId ? pending.id : undefined,
      finalizedBy: currentUser?.name ?? null,
      trackName: typeof b.trackName === 'string' && b.trackName.trim() ? b.trackName.trim() : parsed.globalMetadata.songTitle || 'Untitled track',
      audioDurationSec: typeof b.audioDuration === 'number' && Number.isFinite(b.audioDuration) ? b.audioDuration : 0,
      finalOutput: finalText,
      parsedSections: parsed.sections,
      parsedGlobal: parsed.globalMetadata,
      genreTags,
      instrumentTags,
      isVocal,
      isGold: requestedGold,
      isEvalHoldout: requestedHoldout,
      structuredDiff: diff,
      embedding,
    });
    if (database && !saved.id) throw new Error('The database did not confirm the final annotation. Please try again.');
    if (pending) {
      try {
        await clearPendingAnnotation(account, pending.id);
      } catch (error) {
        if (!saved.id) throw error;
        // The database receipt releases the generation gate even when the draft slot remains.
        console.warn('Final annotation saved, but pending draft cleanup failed.');
      }
    }

    return res.status(200).json({
      supabaseConfigured: database,
      finalId: saved.id,
      isGold: saved.isGold,
      isEvalHoldout: saved.isEvalHoldout,
      diff,
    });
  } catch (error) {
    if (error instanceof AnnotationDraftError) {
      if (error.storageUnavailable) return sendStorageError(res, error);
      return res.status(error.status).json({ error: error.message });
    }
    return res.status(502).json({ error: error instanceof Error ? error.message : 'Could not save finalized annotation.' });
  }
}

export default withAdminGeminiKey(handler, req => req.method === 'POST' && req.body?.action === 'finalize');
