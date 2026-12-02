import { INPUT_LANGUAGE_RULES } from '../shared/inputLanguage.js';
import { geminiKeyContext } from '../server/apiKeys.js';
import { modelAccess } from '../server/modelAccess.js';
import { requireSession } from '../server/auth.js';
import { AnalysisError, generateWithFallback } from '../server/providers.js';
import { DEFAULT_MODEL, isModelId } from '../shared/models.js';
import { MANUAL_MODE_PROMPT } from '../shared/manualMode.js';
export const config = {maxDuration:120};
export default async function handler(req:any,res:any) {
 if (!requireSession(req,res)) return;
 if(req.method!=='POST'){res.setHeader('Allow','POST');return res.status(405).json({error:'Use POST.'});}
 const {text,model=DEFAULT_MODEL}=req.body||{};
 if(typeof text!=='string'||!text.trim()||text.length>120000||!isModelId(model))return res.status(400).json({error:'Provide an input sheet up to 120,000 characters.'});
 const access = await modelAccess(req, res, model);
 if (!access) return;
 try {
 const result=await geminiKeyContext.run(access.geminiKey, () => generateWithFallback({model,contents:[{parts:[{text}]}],config:{systemInstruction:MANUAL_MODE_PROMPT+'\n'+INPUT_LANGUAGE_RULES}}, {deadline:Date.now()+110000,copyeditOnly:true}));
 if(!result.text?.trim() || !result.text.includes('Global Musical Matrix'))throw Error('Empty or incomplete response');
 return res.status(200).json({text:result.text});
 }catch(error){if (error instanceof AnalysisError) return res.status(error.status).json({error:error.message}); return res.status(502).json({error:'Writing failed. Your input sheet is unchanged. Please retry.'});}
}
