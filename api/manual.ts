import { INPUT_LANGUAGE_RULES } from '../shared/inputLanguage.js';
import { geminiApiKeys, geminiKeyContext } from '../server/apiKeys.js';
import { modelAccess } from '../server/modelAccess.js';
import { requireSession } from '../server/auth.js';
import { AnalysisError, generateWithFallback } from '../server/providers.js';
import { DEFAULT_MODEL, GEMINI_FLASH_LITE_MODEL, isModelId } from '../shared/models.js';
import { MANUAL_MODE_PROMPT } from '../shared/manualMode.js';
import { hasLyricalTheme } from '../shared/goldenAnnotation.js';
import { attachResearch } from '../shared/research.js';
import { finishGeneratedAnnotation } from '../shared/globalMatrix.js';
import { completeLyricalEvocationInDraft } from '../server/lyricalEvocation.js';
import { researchSong } from '../server/songResearch.js';
export const config = {maxDuration:120};
export default async function handler(req:any,res:any) {
 if (!requireSession(req,res)) return;
 if(req.method!=='POST'){res.setHeader('Allow','POST');return res.status(405).json({error:'Use POST.'});}
 const {text,model=DEFAULT_MODEL,songHint=''}=req.body||{};
 if(typeof text!=='string'||!text.trim()||text.length>120000||!isModelId(model)||typeof songHint!=='string'||songHint.length>500)return res.status(400).json({error:'Provide a valid input sheet and song clue.'});
 const access = await modelAccess(req, res, model);
 if (!access) return;
 try {
 const instrumental = /^Instrumental: yes\s*$/im.test(text.split(/^SONG\s*$/m)[0]);
 const songFields = text.split(/^SONG\s*$/m)[1]?.split(/^SEGMENTS\s*$/m)[0] ?? '';
 const globalFields = text.split(/^GLOBAL\s*$/m).at(-1) ?? '';
 const suppliedTheme = /^Lyrical themes:[ \t]*([\s\S]*)$/im.exec(globalFields)?.[1].trim();
 const identity = songFields.match(/^[ \t]*(?:Title|Artist|Version):[ \t]*\S[^\r\n]*/gim) ?? [];
 const clues = [songHint && `Filename clue: ${songHint}`, ...identity].filter(Boolean).join('\n');
 const [result, research] = await geminiKeyContext.run(access.geminiKey, () => Promise.all([
   generateWithFallback({model,contents:[{parts:[{text}]}],config:{systemInstruction:MANUAL_MODE_PROMPT+'\n'+INPUT_LANGUAGE_RULES}}, {deadline:Date.now()+110000,copyeditOnly:true}),
   !instrumental && !hasLyricalTheme(suppliedTheme) && clues
     ? researchSong({model: geminiApiKeys().length ? GEMINI_FLASH_LITE_MODEL : model, contents: [{parts: [{text: clues}]}]}, null, Date.now()+25000)
     : undefined,
 ]));
 if(!result.text?.trim() || !result.text.includes('Global Musical Matrix'))throw Error('Empty or incomplete response');
 const lyricResearch = research?.lyricalTheme ? research : undefined;
 const completed = completeLyricalEvocationInDraft(result.text, {
   instrumental,
   heard: { lyrics: suppliedTheme },
   research: lyricResearch,
   allowDraftWithoutEvidence: false,
 });
 return res.status(200).json({text:attachResearch(finishGeneratedAnnotation(completed), lyricResearch)});
 }catch(error){if (error instanceof AnalysisError) return res.status(error.status).json({error:error.message}); return res.status(502).json({error:'Writing failed. Your input sheet is unchanged. Please retry.'});}
}
