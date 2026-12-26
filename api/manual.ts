import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { AnnotationDraftError, beginAnnotation, keepAnnotationDraft, releaseAnnotation } from '../server/annotationDraft.js';
import { recordAnnotation } from '../server/recordAnnotation.js';
import { INPUT_LANGUAGE_RULES } from '../shared/inputLanguage.js';
import { geminiApiKeys, geminiKeyContext } from '../server/apiKeys.js';
import { modelAccess } from '../server/modelAccess.js';
import { ModePolicyError, resolveEnabledSwarmMode } from '../server/paidModelPolicy.js';
import { requireSession, session } from '../server/auth.js';
import { AnalysisError, generateWithFallback } from '../server/providers.js';
import { DEFAULT_MODEL, GEMINI_FLASH_LITE_MODEL, isModelId } from '../shared/models.js';
import { MANUAL_MODE_PROMPT } from '../shared/manualMode.js';
import { completeGlobalMatrix } from '../server/completeGlobalMatrix.js';
import { finishGeneratedAnnotation } from '../shared/globalMatrix.js';
import { completeLyricalEvocationInDraft } from '../server/lyricalEvocation.js';
import { sendStorageError } from '../server/storageErrors.js';
import { researchInstruction, researchSong } from '../server/songResearch.js';
export const config = {maxDuration:180};
async function handler(req:any,res:any) {
 if (!requireSession(req,res)) return;
 if(req.method!=='POST'){res.setHeader('Allow','POST');return res.status(405).json({error:'Use POST.'});}
 const {text,model=DEFAULT_MODEL,songHint='',swarmMode}=req.body||{};
 if(typeof text!=='string'||!text.trim()||text.length>120000||!isModelId(model)||typeof songHint!=='string'||songHint.length>500)return res.status(400).json({error:'Provide a valid input sheet and song clue.'});
 if (swarmMode !== undefined) {
   try {
     await resolveEnabledSwarmMode(swarmMode);
   } catch (error) {
     if (error instanceof ModePolicyError) {
       if (error.storageUnavailable) return sendStorageError(res, error);
       return res.status(error.status).json({error: error.message});
     }
     throw error;
   }
 }
 const access = await modelAccess(req, res, model);
 if (!access) return;
 let claim: Awaited<ReturnType<typeof beginAnnotation>> | undefined;
 try {
 const instrumental = /^Instrumental: yes\s*$/im.test(text.split(/^SONG\s*$/m)[0]);
 const songFields = text.split(/^SONG\s*$/m)[1]?.split(/^SEGMENTS\s*$/m)[0] ?? '';
 const globalFields = text.split(/^GLOBAL\s*$/m).at(-1) ?? '';
 const suppliedTheme = /^Lyrical themes:[ \t]*([\s\S]*)$/im.exec(globalFields)?.[1].trim();
 const identity = songFields.match(/^[ \t]*(?:Title|Artist|Version):[ \t]*\S[^\r\n]*/gim) ?? [];
 const clues = [songHint && `Filename clue: ${songHint}`, ...identity].filter(Boolean).join('\n');
 const seconds = Number(req.body.audioDuration);
 const duration = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
 const account = session(req)!.name;
 claim = await beginAnnotation(account);
 const payload = await recordAnnotation(account, songHint, duration, 'manual', () => geminiKeyContext.run(access.geminiKey, async () => {
   const deadline = Date.now() + 170000;
   const research = await researchSong({model: geminiApiKeys().length ? GEMINI_FLASH_LITE_MODEL : model,
     contents: [{parts: [{text: clues}]}]}, {instrumental, suppliedTheme}, Date.now() + 25000);
   const result = await generateWithFallback({model,contents:[{parts:[{text}]}],
     config:{systemInstruction:MANUAL_MODE_PROMPT+'\n'+INPUT_LANGUAGE_RULES+researchInstruction(research)}},
     {deadline: deadline - 35000,copyeditOnly:true});
   if (!result.text?.includes('Global Musical Matrix')) throw Error('Incomplete write-up');
   const completed = completeLyricalEvocationInDraft(result.text, {
     instrumental, heard: { lyrics: suppliedTheme }, research, allowDraftWithoutEvidence: false,
   });
   return completeGlobalMatrix(finishGeneratedAnnotation(completed), {model, deadline, research, evidence: text});
 }));
 const draft = await keepAnnotationDraft(claim, {text: payload.text, runId: payload.runId, trackName: songHint || 'Untitled annotation', duration});
 return res.status(200).json({...payload, draftId: draft.id});
 } catch(error) {
   if (claim) await releaseAnnotation(claim).catch(() => {});
   if (error instanceof AnnotationDraftError) {
     if (error.storageUnavailable) return sendStorageError(res, error);
     return res.status(error.status).json({code: error.code, error: error.message});
   }
   if (error instanceof AnalysisError) return res.status(error.status).json({error: error.message});
   return res.status(502).json({error:'Writing failed. Your input sheet is unchanged. Please retry.'});
 }
}

export default withAdminGeminiKey(handler);
