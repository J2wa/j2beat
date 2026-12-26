import { annotationUpload } from '../server/exportIdentity.js';
import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { AnnotationDraftError, beginAnnotation, keepAnnotationDraft, releaseAnnotation } from '../server/annotationDraft.js';
import { recordAnnotation } from '../server/recordAnnotation.js';
import { DIRECT_UPLOAD_AUDIO_PATH, directUploadExpiresAt } from '../shared/importExpiry.js';
import { suggestGlobalMusic, suggestMusic } from '../server/musicSuggestions.js';
import { geminiApiKeys, geminiKeyContext, requestPaidGeminiKey } from '../server/apiKeys.js';
import { modelAccess } from '../server/modelAccess.js';
import { ModePolicyError, resolveEnabledSwarmMode } from '../server/paidModelPolicy.js';
import { analysisDeadline, progressContext } from '../server/progress.js';
import { AnalysisError } from '../server/providers.js';
import { DEFAULT_MODEL, GEMINI_NEON_MODEL, isModelId, type ModelId, type SwarmMode } from '../shared/models.js';
import { requireSession, session } from '../server/auth.js';
import {
  ALLOWED_AUDIO_MIME,
  deletePrivateAudioObject,
  getPrivateAudioObject,
  isAuthorizedAudioPath,
  MAX_AUDIO_BYTES,
  normalizeAudioMime,
} from '../server/audioStorage.js';
import { sendStorageError, StorageUnavailableError } from '../server/storageErrors.js';
import { annotateAudio, refineAnnotation } from '../server/annotation.js';
import { runSwarmAnnotation } from '../server/swarm/pipeline.js';
import { buildCacheReport, cacheDigest, cacheRevision, evidenceForRevision, groundedReuseAllowed, hashAudio, identityHint,
  prepareAudio, retainAudioCache, reuseCompleteRun, RevisionInProgress, withCacheUsage } from '../server/musicCache.js';
import { reviseSelectedMusicFields } from '../server/scopedMusicRevision.js';
import type { CacheOperation } from '../shared/musicCache.js';
import { cleanTimelineDescriptions } from '../shared/annotationParser.js';
import { splitResearch } from '../shared/research.js';
export const config = { maxDuration: 300 };
async function handler(req: any, res: any) {
 if (!requireSession(req, res)) return;
 res.setHeader('Cache-Control', 'no-store');
 if (req.method !== 'POST') { res.setHeader('Allow','POST'); return res.status(405).json({error:'Use POST for analysis.'}); }
 const b = req.body;
 if (b?.model !== undefined && !isModelId(b.model)) return res.status(400).json({error:'Choose a supported analysis model.'});
 const requestedModel: ModelId = b?.model ?? DEFAULT_MODEL;
 const isSwarmAction = b?.action === 'swarm-annotate';
 let access: { geminiKey?: string } | undefined;
 let resolvedSwarmMode: SwarmMode = 'legacy';
 if (isSwarmAction || b?.swarmMode !== undefined) {
  try {
   resolvedSwarmMode = await resolveEnabledSwarmMode(b.swarmMode, isSwarmAction);
  } catch (error) {
   if (error instanceof ModePolicyError) {
    if (error.storageUnavailable) return sendStorageError(res, error);
    return res.status(error.status).json({error: error.message});
   }
   throw error;
  }
 }
 if (isSwarmAction) {
  if (resolvedSwarmMode === 'legacy') {
   access = await modelAccess(req, res, requestedModel);
   if (!access) return;
  } else {
   const paidKey = requestPaidGeminiKey(req);
   if (resolvedSwarmMode === 'b1' && !paidKey) {
    return res.status(403).json({
     error: 'Mode 3 (B1) requires studio setup. Ask the project owner to enable it.',
    });
   }
   if (!geminiApiKeys().length && !paidKey && !process.env.OPENROUTER_API_KEY) {
    return res.status(503).json({ error: 'Ask the project owner to configure a Gemini or OpenRouter key for this model.' });
   }
   access = { geminiKey: paidKey };
  }
 } else {
  access = await modelAccess(req, res, requestedModel);
  if (!access) return;
 }
 const account = session(req)!.name;
 if(b?.audio?.path) {
  const path=b.audio.path;
  if(typeof path!=='string'||!DIRECT_UPLOAD_AUDIO_PATH.test(path))return res.status(400).json({error:'Invalid audio reference.'});
  if(!isAuthorizedAudioPath(path, account))return res.status(403).json({error:'You do not have access to this audio upload.'});
  try {
   const stored=await getPrivateAudioObject(path,{allowLegacyBlobFallback:false});
   if(!stored || stored.size>MAX_AUDIO_BYTES)throw new Error('Invalid upload');
   const expiresAt = directUploadExpiresAt(stored.uploadedAt);
   if(Number.isFinite(expiresAt) && Date.now() >= expiresAt){
    await stored.body.cancel().catch(()=>{});
    return res.status(410).json({code:'UPLOAD_URL_EXPIRED',error:'This audio upload expired. Please upload again.'});
   }
   const mime = normalizeAudioMime(stored.contentType);
   if(mime && !ALLOWED_AUDIO_MIME.test(mime)){
    await stored.body.cancel().catch(()=>{});
    return res.status(400).json({error:'Provide a valid audio file.'});
   }
   const buffer = Buffer.from(await new Response(stored.body as any).arrayBuffer());
   if(buffer.byteLength === 0 || buffer.byteLength > MAX_AUDIO_BYTES)throw new Error('Invalid upload');
   b.audio.data=buffer.toString('base64');
  }catch(error){
   if(error instanceof StorageUnavailableError)return sendStorageError(res,error);
   return res.status(400).json({error:'Could not read the audio upload. Please upload again.'});
  }
  finally{await deletePrivateAudioObject(path).catch(()=>{});}
 }
 const revisionScope = b?.revisionScope;
 if (revisionScope !== undefined && (b?.action !== 'refine' || !['matrix','sections'].includes(revisionScope))) return res.status(400).json({error:'Choose a supported revision scope.'});
 const needsAudio = !revisionScope || b?.audio != null;
 if (!b || !['annotate','swarm-annotate','refine','suggest','suggest-global'].includes(b.action) || (needsAudio &&
   (!b.audio || typeof b.audio.data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b.audio.data) || typeof b.audio.type !== 'string' || !/^audio\/[a-z0-9.+-]+$/i.test(b.audio.type)))) return res.status(400).json({error:'Provide a valid audio file.'});
 if (b.audio && !b.audio.path && b.audio.data.length > 4194304) return res.status(413).json({error:'Use the direct upload flow for this file.'});
 if (b.assignmentScope !== undefined && (typeof b.assignmentScope !== 'string' || b.assignmentScope.length > 120)) return res.status(400).json({error:'Invalid assignment scope.'});
 if (b.songHint !== undefined && (typeof b.songHint !== 'string' || b.songHint.length > 500)) return res.status(400).json({error:'Invalid song filename clue.'});
 if (![b.creativeGuidance,b.feedback,b.previousResult].every(v => v === undefined || (typeof v === 'string' && v.length <= 120000))) return res.status(400).json({error:'The supplied text is invalid or too long.'});
 if (b.action === 'refine' && (!b.previousResult || !b.feedback?.trim())) return res.status(400).json({error:'Provide an annotation and correction instructions.'});
 // Legacy profile fields from cached clients are accepted but no longer affect writing.
 if (typeof b.audioDuration !== 'number' || !Number.isFinite(b.audioDuration) || b.audioDuration < 0) return res.status(400).json({error:'Invalid analysis settings.'});
 if (b.action === 'suggest-global' && b.audioDuration < 1) return res.status(400).json({error:'Load a track with a measured duration to suggest whole-song answers.'});
 if(b.action==='suggest' && (!(b.audioDuration>1) || (b.suggestionStarts!==undefined && (!Array.isArray(b.suggestionStarts)||!b.suggestionStarts.length||b.suggestionStarts.length>200||b.suggestionStarts.some((n:any,i:number)=>typeof n!=='number'||!Number.isFinite(n)||n<0||n>=Math.floor(b.audioDuration)||(i>0&&n<=b.suggestionStarts[i-1]))))))return res.status(400).json({error:'Provide valid section starts and audio duration.'});
 let claim: Awaited<ReturnType<typeof beginAnnotation>> | undefined;
 if (b.action === 'annotate' || isSwarmAction) {
  try {
   claim = await beginAnnotation(account);
  } catch (error) {
   if (error instanceof AnnotationDraftError) {
    if (error.storageUnavailable) return sendStorageError(res, error);
    return res.status(error.status).json({code: error.code, error: error.message});
   }
   throw error;
  }
 }
 const trackName = b.songHint || 'Untitled annotation';
 let latestPreview = '';
 const streaming = req.headers.accept === 'application/x-ndjson';
 const emit = (event:any) => { if (!res.destroyed && !res.writableEnded) res.write(JSON.stringify(event)+'\n'); };
 if(streaming) { res.setHeader('Content-Type','application/x-ndjson'); res.setHeader('X-Accel-Buffering','no'); res.flushHeaders(); emit({stage:'Preparing AI analysis'}); }
 try {
   const args = [b.audio, !!b.isSimplified, !!b.isHighAccuracy, b.creativeGuidance || '', b.audioDuration, requestedModel, b.songHint || ''] as const;
   const payload = await geminiKeyContext.run(access.geminiKey, () => progressContext.run((stage, preview) => {
    if (preview && (claim || b.action === 'refine')) preview = cleanTimelineDescriptions(preview);
    if (claim && preview) latestPreview = preview;
    if (streaming) emit({stage, preview});
   }, async () => {
    if (b.action === 'suggest') return { text: await suggestMusic(b.audio,b.audioDuration,requestedModel,b.suggestionStarts) };
    if (b.action === 'suggest-global') return { text: await suggestGlobalMusic(b.audio,b.audioDuration,requestedModel,undefined,b.songHint) };
    const revision = b.action === 'refine';
    const operation: CacheOperation = !revision ? 'new_audio' : revisionScope === 'matrix' ? 'matrix_revision'
      : revisionScope === 'sections' ? 'section_revision' : 'full_revision';
    const audioSha = b.audio ? hashAudio(b.audio.data) : undefined;
    const upload = !revision && audioSha ? { audioSha256: audioSha, originalFilename: b.songHint || undefined } : undefined;
    return annotationUpload.run(upload, () => withCacheUsage(account, operation, async context => {
     if (revision) {
      context.force = b.forceFresh === true;
      context.assignment = b.assignmentScope;
      context.researchHint = cacheDigest(revisionScope
       ? [identityHint(b.songHint || ''),b.creativeGuidance || '']
       : [identityHint(b.songHint || ''),b.creativeGuidance || '',b.feedback]);
      await evidenceForRevision(context,b.runId,audioSha,{currentText:b.previousResult,guidance:b.creativeGuidance,filename:b.songHint});
      const text = revisionScope ? await reviseSelectedMusicFields({
       context,scope:revisionScope,source:b.previousResult,instructions:b.feedback,guidance:b.creativeGuidance || '',
       audio:b.audio,duration:b.audioDuration,model:requestedModel,filename:b.songHint || '',simplified:!!b.isSimplified,accurate:!!b.isHighAccuracy,
      }) : (await cacheRevision(context, [b.previousResult,b.feedback,b.creativeGuidance,b.songHint,requestedModel,
       b.audio.type,b.audioDuration,!!b.isSimplified,!!b.isHighAccuracy,b.preserveSectionStarts === true],
       async () => {
        context.regenerated.add('Annotation refinement');
        return {text:await refineAnnotation(b.audio,b.previousResult,b.feedback,...args.slice(1) as [boolean,boolean,string,number,ModelId,string], ...(b.preserveSectionStarts === true ? [true] as const : []))};
       }, value => Boolean(value.text?.trim()) && (b.preserveSectionStarts === true ||
        (groundedReuseAllowed() && splitResearch(value.text).research?.status === 'grounded')))).text;
      return {text,cache:buildCacheReport(context),scoped:!!revisionScope};
     }
     const mode = isSwarmAction ? resolvedSwarmMode : 'legacy';
     const fingerprint = b.acousticFingerprint && typeof b.acousticFingerprint === 'object' ? b.acousticFingerprint : null;
     const key = await prepareAudio(context,audioSha!,{
      mode,model:requestedModel,filename:b.songHint || '',guidance:b.creativeGuidance || '',duration:b.audioDuration,
      simplified:!!b.isSimplified,accurate:!!b.isHighAccuracy,fingerprint,mimeType:b.audio.type,
      force:b.forceFresh === true,assignment:b.assignmentScope,
     });
     const cached = key && await reuseCompleteRun(context,key,trackName,b.audioDuration,mode);
     if (cached) {
      if (streaming) emit({stage:'Reusing completed annotation'});
      return {...cached,cache:buildCacheReport(context)};
     }
     try {
      const result = mode === 'legacy'
       ? await recordAnnotation(account, b.songHint || '', b.audioDuration, 'legacy', () => annotateAudio(...args))
       : await runSwarmAnnotation({
       audio: b.audio,
       duration: b.audioDuration,
       swarmMode: mode,
       requestedModel,
       isSimplified: !!b.isSimplified,
       creativeGuidance: b.creativeGuidance || '',
       songHint: b.songHint || '',
       fingerprint,
       createdBy: account,
      });
      await retainAudioCache(context,key,result,b.audioDuration);
      return {...result,cache:buildCacheReport(context)};
     } catch (error) {
      await retainAudioCache(context,key);
      throw error;
     }
    }));
   }));
   if (claim || b.action === 'refine') payload.text = cleanTimelineDescriptions(payload.text);
   const draft = claim && await keepAnnotationDraft(claim, {
    text: payload.text, runId: 'runId' in payload ? payload.runId : null, trackName, duration: b.audioDuration,
   });
   const result = draft ? {...payload, draftId: draft.id} : payload;
   if(streaming) {emit(result); return res.end();}
   return res.status(200).json(result);
 } catch (error) {
   const timeout = error instanceof AnalysisError && ['AI_TIMEOUT','AI_AUDIO_TIMEOUT'].includes(error.code);
   if (timeout) console.warn('Annotation timed out', {mode:resolvedSwarmMode, message:error.message, hasDraft:Boolean(latestPreview)});
   if (claim && latestPreview && !(error instanceof AnnotationDraftError)) {
    const draft = await keepAnnotationDraft(claim, {text: latestPreview, runId: null, trackName, duration: b.audioDuration}).catch(() => null);
    if (draft) {
     const recovered = {text: draft.text, runId: null, draftId: draft.id, incomplete: true, recoveryReason: timeout ? error.message.split(' Retry the same track')[0] : undefined};
     if (streaming) { emit(recovered); return res.end(); }
     return res.status(200).json(recovered);
    }
   }
   if (claim) await releaseAnnotation(claim).catch(() => {});
   if (error instanceof RevisionInProgress) {
    const failure = {code:'REVISION_IN_PROGRESS',error:error.message};
    if (streaming) { emit(failure); return res.end(); }
    return res.status(409).json(failure);
   }
   if (error instanceof AnalysisError || error instanceof AnnotationDraftError) {
    if (error instanceof AnnotationDraftError && error.storageUnavailable && !streaming) {
     return sendStorageError(res, error);
    }
    const failure = {
     code: error.code,
     error: error instanceof AnalysisError ? error.message + ' Your input has been preserved.' : error.message,
     ...(error instanceof AnnotationDraftError && error.storageUnavailable
      ? {
         storageUnavailable: true,
         ...(error.retryAfterSeconds ? { retryAfterSeconds: Math.ceil(error.retryAfterSeconds) } : {}),
         ...(error.code === 'ANNOTATION_STORAGE_RECOVERY' ? { recoveryRequired: true } : {}),
        }
      : {}),
    };
    if (streaming) { emit(failure); return res.end(); }
    return res.status(error.status).json(failure);
   }
   if (streaming) { emit({error:'AI analysis failed. Your input is preserved. Please retry.'}); return res.end(); }
   return res.status(502).json({error:'The AI provider could not complete the analysis. Please retry, or ask the project owner to check the API key and model availability. Your input has been preserved.'});
 }
}

const authorized = withAdminGeminiKey(handler);
export default function annotate(req: any, res: any) {
 return analysisDeadline.run(Date.now() + (config.maxDuration - 20) * 1000, () => authorized(req, res));
}
