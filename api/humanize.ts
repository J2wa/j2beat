import { withAdminGeminiKey } from '../server/adminGeminiKeys.js';
import { AnalysisError } from '../server/providers.js';
import { applyMusicEdits, musicProseFields } from '../shared/musicHumanizer.js';
import { requireSession, session } from '../server/auth.js';
import { geminiKeyContext } from '../server/apiKeys.js';
import { modelAccess } from '../server/modelAccess.js';
import { humanizeMusic } from '../server/musicHumanizer.js';
import { isModelId, DEFAULT_MODEL } from '../shared/models.js';
import { buildCacheReport, cacheRevision, evidenceForRevision, RevisionInProgress, withCacheUsage } from '../server/musicCache.js';
import { GLOBAL_MATRIX_FIELDS } from '../shared/globalMatrix.js';
export const config = {maxDuration: 120};
async function handler(req: any, res: any) {
  if (!requireSession(req,res)) return;
  if (req.method !== 'POST') {res.setHeader('Allow','POST'); return res.status(405).json({error:'Use POST to humanize wording.'});}
  const {text, model = DEFAULT_MODEL, fieldId, instruction, runId, forceFresh, assignmentScope, automatic} = req.body || {};
  if (typeof text !== 'string' || !text.trim() || text.length > 120000 || !isModelId(model)) return res.status(400).json({error:'Provide a music annotation up to 120,000 characters and a supported model.'});
  if ((fieldId !== undefined && (typeof fieldId !== 'string' || !/^f[0-9]+$/.test(fieldId) || !musicProseFields(text).some(field=>field.id===fieldId))) || (instruction !== undefined && (typeof instruction !== 'string' || instruction.length>2000))) return res.status(400).json({error:'Choose a description and provide revision instructions up to 2,000 characters.'});
  const access = await modelAccess(req, res, model);
  if (!access) return;
  try {
    if (automatic === true) {
      return res.status(200).json({text:await geminiKeyContext.run(access.geminiKey,()=>humanizeMusic(text,model,undefined,{fieldId,instruction}))});
    }
    const result = await geminiKeyContext.run(access.geminiKey, () =>
      withCacheUsage(session(req)!.name, fieldId ? 'field_revision' : 'full_revision', async context => {
        context.force = forceFresh === true;
        context.assignment = typeof assignmentScope === 'string' ? assignmentScope.slice(0,120) : undefined;
        if (fieldId) await evidenceForRevision(context, runId);
        const before = musicProseFields(text);
        const valid = ({edits}: {edits: {id:string;text:string}[]}) => {
          if (!Array.isArray(edits) || (fieldId && edits.some(edit=>edit.id!==fieldId))) return false;
          try { applyMusicEdits(text,edits); return true; } catch { return false; }
        };
        const {edits} = await cacheRevision(context,[text,model,fieldId,instruction,runId],async () => {
          context.regenerated.add(fieldId ? 'Selected description' : 'Wording');
          const current = before.find(field=>field.id===fieldId);
          const observations = context.evidence?.observations;
          const section = current && /^Section (\d+):/.exec(current.label)?.[1];
          const fieldKey = GLOBAL_MATRIX_FIELDS.find(field=>field.label===current?.label)?.descriptionKey;
          const notes = section
            ? (Array.isArray(observations?.instruments) ? observations.instruments[Number(section)-1] : undefined)
            : observations?.global && fieldKey
              ? (observations.global as Record<string,unknown>)[fieldKey]
              : undefined;
          if (notes) context.reused.add('Selected listening notes');
          const revised = await humanizeMusic(text,model,undefined,{fieldId,instruction,readOnlyEvidence:notes});
          const after = musicProseFields(revised);
          return {edits:after.flatMap((field,index)=>field.text===before[index]?.text ? [] : [{id:before[index].id,text:field.text}])};
        },valid);
        return {text:applyMusicEdits(text,edits),cache:buildCacheReport(context)};
      }));
    return res.status(200).json(result);
  } catch (error) {
    if (error instanceof RevisionInProgress) return res.status(409).json({error:error.message});
    if (error instanceof AnalysisError) return res.status(error.status).json({error:error.message});
    return res.status(502).json({error:'Could not produce a wording edit that passed validation. Your original is unchanged. Retry or choose another model.'});
  }
}

export default withAdminGeminiKey(handler);
