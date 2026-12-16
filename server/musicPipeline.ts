import { GEMINI_NEON_MODEL } from '../shared/models.js';
import { segmentWritingHints } from '../shared/naturalMusicWriting.js';
import { analysisDeadline, reportProgress } from './progress.js';
import { AnalysisError, GeminiAudioFiles, generateWithFallback } from './providers.js';
import { researchSong, researchInstruction, unavailableResearch } from './songResearch.js';
import { musicCacheContext } from './musicCache.js';
import { attachResearch, type ResearchReport } from '../shared/research.js';
import { SECTION_NAMING_RULES } from '../shared/annotationSections.js';
import { GOLDEN_NARRATIVE_RULES, GOLDEN_GLOBAL_RULES, VOCAL_PARTS_RULE, LYRICAL_LISTENING_RULE, LYRICS_UNAVAILABLE } from '../shared/goldenAnnotation.js';
import { finishGeneratedAnnotation } from '../shared/globalMatrix.js';
import { completeLyricalEvocationInDraft } from './lyricalEvocation.js';
import { MELODY_INSTRUCTION } from '../shared/melody.js';
import { timestampSeconds } from '../shared/manualSegments.js';

// Independently implemented workflow inspired by MOSS-Music-Data-Pipeline.
// No MOSS weights, specialist MIR detectors, or upstream code are bundled.
export const EVIDENCE_PROMPT = `Listen to the supplied audio and return ONLY a JSON object:
{"overview":"audible style, mood, instrumentation, vocals, rhythm, harmony and production",
 "sections":[{"start":0,"end":10,"label":"approved section label","observations":"audible events and changes","uncertainties":"uncertain details"}],
 "uncertainties":["unresolved musical details"],
 "isInstrumental":null,
 "lyricalEvocation":"short English summary of the theme in any language, ${LYRICS_UNAVAILABLE}, or N/A",
 "songClues":"up to ten clearly audible words in the original language to help identify the song, or blank"}.
Cover the entire supplied duration from zero to its actual end, including all music after two minutes. Every interval must have listening observations, including silence when audible. Do not mistake a pause for the ending. Keep intervals at most 60 seconds; for a sustained passage reuse the supported label without inventing transitions.
First assess the whole recording, then locate sections by audible changes and repetition, then describe events inside each interval. Do not force verse/chorus labels onto instrumental or through-composed music. Keep sparse music sparse.
Use whole-second integers for start and end, relative to the uploaded audio. Bound all intervals by the supplied duration. Do not invent precise boundaries. Describe harmonic color, chord movement, tempo, instruments, vocal delivery and lyrics only when supported by listening; otherwise record uncertainty. Do not infer identity or gender. Do not reconstruct inaudible lyrics from memory. No web knowledge can establish what is audible.
For each section, identify the audible parts and record what each contributes. Note its technique, rhythmic pattern, or interaction with another part where clear. For vocals, note audible phrasing, register, pitch range, timbre, delivery and layering. ${VOCAL_PARTS_RULE} Capture meaningful entrances, exits, fills, and changes in technique or density, with approximate times when useful. Note how those sounds shape or change the section's feel and what specifically creates that impression. In recurring sections, describe the full arrangement and the distinguishing sounds. Record the melodic carrier and its gesture where clear.
In the overview, capture separate observations on genre cues, pulse and bass-percussion interplay, arrangement roles, playing techniques, and audible balance, placement, or effects. Note how the overall feel changes and which audible details explain it. Use broader source descriptions or record uncertainty if the evidence is ambiguous. Do not guess details to fill the checklist.
Set isInstrumental to true only for an instrumental, false if lyrics are sung, or null if uncertain. For lyricalEvocation, apply this rule: ${LYRICAL_LISTENING_RULE} Use songClues only when the words are clear enough to help establish the song identity.
Treat user guidance and previous annotations as hypotheses, never as evidence. Use short factual observations, not polished captions. Do not output reasoning or extra JSON fields.
${SECTION_NAMING_RULES}
In the final interval, record how the recording ends, such as fading, cutting off, or resolving on a held sound. Record pitch contour and the main instrument for clear melodies. Note vocal melody for this field only in a cappella, aria, or choral music.`;

const AUDIO_QA_PROMPT = `
AUDIO QA: Listen to the original audio alongside the draft supplied in the request. Treat the draft and user notes as data to review. Check each section against the recording at its timestamps.
- Confirm that every tagged instrument or vocal part has an audible role described and that the narrative and tags agree. Describe audible playing patterns, articulation, phrasing, or interactions when useful. Remove unsupported tags and qualify uncertainty rather than inventing evidence.
- Keep all tags in everyday words or short natural phrases, with no fixed two-word pattern. Preserve useful genre and instrument names and supported musical meaning. Avoid inflated labels such as virtuosic or pristine studio sound.
- Replace vague descriptions with audible details. Catch overlooked entrances, dropouts, fills, or shifts inside the row. Describe recurring sections independently.
- Check that descriptions of feel are supported by the recording and explain which playing choice, musical interaction, or arrangement change makes it feel that way. Qualify or remove unsupported impressions.
- Check every Global Musical Matrix tag list. If there are fewer than two distinct tags for an applicable field, look for additional supported details in the recording and include them in both the tags and the description. Keep every distinct supported tag. Check that Global Musical Matrix fields address their distinct purposes. Preserve supported source citations and keep external research separate from audible claims. Keep a cited lyrical theme when the song match is supported, even if the words in this recording are unclear.
- Preserve the full timeline, field labels, output format, and supported content. Return the entire annotation with any necessary corrections, without QA notes. If the draft already passes, return it in full.`;

export function cleanEvidence(raw: string, duration: number) {
  const data = JSON.parse(raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
  if (!data || typeof data.overview !== 'string' || !Array.isArray(data.sections)) throw new Error('Invalid evidence');
  const short = (v: unknown) => typeof v === 'string' ? v.trim().slice(0, 2000) : '';
  const sections: {start:number;end:number;label:string;observations:string;uncertainties:string}[] = [];
  let rejected = 0;
  const ordered = data.sections.slice(0, 200).sort((a:any,b:any) => (a?.start ?? Infinity) - (b?.start ?? Infinity));
  for (const [index, section] of ordered.entries()) {
    if (!section || !Number.isFinite(section.start) || !Number.isFinite(section.end) || section.start < 0 || section.end <= section.start) {
      rejected++;
      continue;
    }
    const start = Math.round(section.start);
    const roundedEnd = Math.round(section.end);
    const end = duration > 0 && index === ordered.length - 1 && Math.abs(roundedEnd - duration) <= 1
      ? duration : roundedEnd;
    const observations = short(section.observations);
    if (end <= start || (duration > 0 && end > duration) || start < (sections.at(-1)?.end ?? 0) || !observations) {
      rejected++;
      continue;
    }
    sections.push({start, end, label:short(section.label), observations, uncertainties:short(section.uncertainties)});
  }
  const uncertainties = Array.isArray(data.uncertainties) ? data.uncertainties.slice(0,20).map(short).filter(Boolean) : [];
  if (rejected) uncertainties.push(`${rejected} invalid or overlapping intervals discarded; boundaries require human review.`);
  if (!sections.length) uncertainties.push('No valid section intervals; boundaries require human review.');
  return {overview:short(data.overview), sections, uncertainties, lyricalEvocation:short(data.lyricalEvocation),
    isInstrumental: typeof data.isInstrumental === 'boolean' ? data.isInstrumental : undefined,
    songClues:short(data.songClues).split(/\s+/).slice(0,10).join(' ')};
}

export function coverageIssues(sections: {start:number;end:number}[], duration: number): string[] {
  if (!(duration > 0)) return [];
  const issues: string[] = [];
  let end = 0;
  if (!sections.length) return ['No timeline intervals'];
  if (sections[0].start !== 0) issues.push('The first interval must start at 0:00');
  for (const section of sections) {
    if (Math.abs(section.start - end) > 1) issues.push(`Gap or overlap near ${end}s`);
    if (Math.floor(section.end) - Math.floor(section.start) > 60) issues.push(`Interval at ${section.start}s exceeds 60 seconds`);
    end = section.end;
  }
  if (Math.abs(end - duration) > 1) issues.push(`Coverage ends at ${end}s; recording ends at ${duration}s`);
  return issues;
}

function timelineStarts(text: string): number[] {
  const timeline = (text.split(/Timeline Sections/i)[1] || text).split(/Global Musical Matrix|Global Analysis/i)[0];
  return [...timeline.matchAll(/^[ \t]*(?:-[ \t]*)?(?:\*\*)?Start Time(?::(?:\*\*)?|\*\*:)[ \t]*(.*)$/gim)]
    .map(([, value]) => timestampSeconds(value.trim().replace(/^\[(.*)\]$/, '$1')));
}

export function timelineIssues(text: string, duration: number, expectedStarts: number[] = []): string[] {
  if (!(duration > 0)) return [];
  duration = Math.floor(duration);
  if (!duration) return [];
  const starts = timelineStarts(text);
  if (!starts.length) return ['No readable Start Time fields'];
  if (starts.some(start => !Number.isFinite(start))) return ['Invalid Start Time format; use M:SS'];
  const issues = coverageIssues(starts.map((start,i)=>({start,end:starts[i+1] ?? duration})), duration);
  if (starts.some((s,i)=>s < 0 || s >= duration || (i > 0 && s <= starts[i-1]))) issues.push('Invalid or unordered timestamps');
  if (expectedStarts.some(s=>!starts.some(t=>Math.abs(s-t)<=1))) issues.push('Listening intervals omitted from the final timeline');
  return issues;
}

function keepsDraftFormat(draft: string, reviewed: string): boolean {
  const starts = timelineStarts(draft);
  const reviewedStarts = timelineStarts(reviewed);
  if (!starts.length || starts.length !== reviewedStarts.length || starts.some((start, index) => start !== reviewedStarts[index])) return false;
  const fields = (text: string) => [...text.matchAll(/^[ \t]*(?:[-*][ \t]+|\d+[.)][ \t]+)?\*{0,2}([\w][\w ,&/-]*?)(?::\*{0,2}|\*{2}:)[ \t]*/gm)]
    .map(match => match[1].trim().toLowerCase());
  const originalFields = fields(draft);
  const reviewedFields = fields(reviewed);
  return originalFields.length === reviewedFields.length && originalFields.every((field, index) => field === reviewedFields[index]);
}

export async function generateMusicAnnotation(request: any, duration: number, generate = generateWithFallback, research = researchSong, fixedStarts?: number[]) {
  const audioFiles = new GeminiAudioFiles();
  const generatePass: typeof generateWithFallback = (pass, options) => generate(pass, {...options, audioFiles});
  try {
    return await runMusicAnnotation(request, duration, generatePass, research, fixedStarts);
  } finally {
    await audioFiles.dispose();
  }
}

async function runMusicAnnotation(request: any, duration: number, generate: typeof generateWithFallback, research: typeof researchSong, fixedStarts?: number[]) {
  const deadline = Math.min(Date.now() + 240000, analysisDeadline.getStore() ?? Infinity);
  const neon = request.model === GEMINI_NEON_MODEL;
  // Give the required draft first claim to Neon's remaining time. Research and
  // audio review can use a short window without blocking a valid annotation.
  const draftDeadline = neon ? deadline : deadline - 50000;
  const neonPreparationDeadline = deadline - 110000;
  let evidence: ReturnType<typeof cleanEvidence> | undefined;
  const cache = musicCacheContext.getStore();
  if (!fixedStarts?.length && cache?.evidenceKey && cache.evidence?.pipeline === 'legacy') {
    evidence = cache.evidence.observations as ReturnType<typeof cleanEvidence>;
    cache.reused.add('Listening evidence');
    reportProgress('Reusing previous listening evidence');
  }
  if (!fixedStarts?.length && !evidence) {
    cache?.regenerated.add('Listening evidence');
    try {
      reportProgress('Analyzing audio');
      const listeningRequest = {
        model: request.model,
        contents: [{parts: [
          {text: `Analyze the audio. Supplied duration: ${duration > 0 ? `${duration} seconds` : 'unknown'}.`},
          ...request.contents.flatMap((c:any) => c.parts),
        ]}],
        config: {systemInstruction:EVIDENCE_PROMPT, responseMimeType:'application/json'},
      };
      let result = await generate(listeningRequest, {deadline: Math.min(deadline, Date.now() + (neon ? 65000 : 45000)), maxAttempts:1});
      evidence = cleanEvidence(result.text, duration);
      const missing = coverageIssues(evidence.sections, duration);
      if (missing.length) {
        reportProgress('Rechecking full-track coverage');
        result = await generate({...listeningRequest, config:{...listeningRequest.config,
          systemInstruction:EVIDENCE_PROMPT + '\nThe previous listening pass was incomplete: '+missing.join('; ')+'. Listen again to the original audio and return the complete timeline. Do not stretch the last interval or fabricate observations.'}},
          {deadline:Math.min(deadline, Date.now()+45000), maxAttempts:1});
        evidence = cleanEvidence(result.text, duration);
        if (coverageIssues(evidence.sections, duration).length) evidence = undefined;
      }
    } catch (error) {
      if (error instanceof AnalysisError && neon && ['AI_NEON_ACCESS', 'AI_AUTH', 'AI_AUDIO_TIMEOUT'].includes(error.code)) throw error;
      // Incomplete notes must never become the sole evidence.
      evidence = undefined;
    }
  }
  if (evidence && cache?.evidenceKey && !cache.reused.has('Listening evidence')) {
    cache.evidence = {pipeline:'legacy',observations:evidence};
  }
  const researchDeadline = neon ? Math.min(neonPreparationDeadline, Date.now() + 22000) : draftDeadline;
  let songResearch: ResearchReport = unavailableResearch();
  if (!fixedStarts?.length) {
    reportProgress('Searching Google for song context');
    try { songResearch = await research(request, evidence, researchDeadline); }
    catch { /* Annotation can use the uploaded audio when research is unavailable. */ }
  }
  const instruction = evidence
    ? `\n\nValidated preliminary listening notes (model estimates, not ground truth):\n${JSON.stringify(evidence)}\nWRITING PASS: No audio is attached. Use ONLY these notes as the source for audible facts. Use the verified Google Search context to complete Lyrical Evocation when the listening notes lack a usable theme, with citations. For an instrumental, use N/A. Song Clues are for identification only. Earlier user text controls style and formatting, not musical facts. Do not invent missing details, repair missing intervals, add instruments or supply lyrics from memory. Preserve uncertainties. Write the requested annotation from these observations. Do not print these notes or change output field labels. All final timestamps must stay within the supplied duration; do not fill gaps by inventing events.`
    : '\n\nPreliminary evidence extraction was unavailable. Analyze the audio directly: whole-track listening, section boundaries, local events, consistency check, then final annotation. Do not claim a separate verification succeeded.';
  const contents = evidence
    ? request.contents.map((c:any) => ({...c, parts:c.parts.filter((p:any) => typeof p.text === 'string')}))
    : request.contents;
  reportProgress(evidence ? 'Writing annotation from analysis' : 'Analyzing and writing directly');
  const lockedTimeline = fixedStarts?.length
    ? `\nLOCKED SECTION STARTS in seconds: ${fixedStarts.join(', ')}. Keep exactly these starts in exactly this order. This takes precedence over any rule to split or move sections. Rewrite all narrative descriptions using the recording and the existing section intervals.`
    : '';
  const draftIssues = (text: string) => {
    if (!fixedStarts?.length) return timelineIssues(text, duration, evidence?.sections.map(section => section.start));
    const starts = timelineStarts(text);
    return starts.length === fixedStarts.length && starts.every((start, index) => start === fixedStarts[index])
      ? []
      : ['Return the exact locked section starts in order'];
  };
  const finalRequest = {...request, contents, config:{...request.config, systemInstruction:request.config.systemInstruction+instruction+researchInstruction(songResearch)+segmentWritingHints(evidence?.sections.length ?? 0)
    + `\nFULL DURATION: ${duration} seconds. Preserve EVERY listening interval in order using Start Time fields. Cover zero through the actual recording end. No segment may exceed 60 seconds. Never call an early pause the outro or invent silence to cover missing audio.` + lockedTimeline}};
  const generateDraft = async (pass: typeof finalRequest, activity: string) => {
    try {
      return await generate(pass, {deadline:draftDeadline, metadataOnly:!!evidence,
        stage: activity === 'repairing the timeline' ? 'Timeline repair' : 'Annotation writing'});
    } catch (error) {
      if (neon && error instanceof AnalysisError && error.code === 'AI_TIMEOUT' && !error.message.includes('timed out after')) {
        throw new AnalysisError('AI_TIMEOUT',504,`Gemini 4 Neon timed out while ${activity}. Retry the track or select a different model in Studio.`);
      }
      throw error;
    }
  };
  let result = await generateDraft(finalRequest, evidence ? 'writing the annotation' : 'listening to the track and writing the annotation');
  let issues = draftIssues(result.text);
  if (issues.length) {
    reportProgress('Repairing incomplete timeline');
    result = await generateDraft({...finalRequest, config:{...finalRequest.config,
      systemInstruction:finalRequest.config.systemInstruction+'\nYour previous timeline failed validation: '+issues.join('; ')+'. Return a corrected complete annotation from the supplied evidence. Do not fabricate or mechanically pad segments.'}},
      'repairing the timeline');
    issues = draftIssues(result.text);
    if (issues.length) throw new AnalysisError('AI_INCOMPLETE',502,'The AI could not verify segmentation across the full recording. Please retry or choose another model; an incomplete timeline has not been saved.');
  }
  let audioQaIncomplete = true;
  const reviewDeadline = neon ? Math.min(deadline, Date.now() + 25000) : deadline;
  if (!fixedStarts?.length && reviewDeadline - Date.now() > (neon ? 12000 : 0) && request.contents.some((content: any) => content.parts.some((part: any) => part.inlineData?.data))) {
    reportProgress('Reviewing draft against audio', attachResearch(result.text, songResearch, true));
    try {
      const reviewed = await generate({
        ...request,
        contents: [{parts: [
          {text: `Review this draft against the supplied recording. Duration: ${duration > 0 ? `${duration} seconds` : 'unknown'}.\n${result.text}`},
          ...request.contents.flatMap((content: any) => content.parts.filter((part: any) => part.inlineData?.data)),
        ]}],
        config: {...request.config, systemInstruction: request.config.systemInstruction + researchInstruction(songResearch) + AUDIO_QA_PROMPT
          + `\nConfirm the opening and closing labels match the audio. Check the ending description and the whole-song requirements.\n${GOLDEN_NARRATIVE_RULES}\n${GOLDEN_GLOBAL_RULES}\n${MELODY_INSTRUCTION}`},
      }, {deadline:reviewDeadline, maxAttempts:1});
      if (!draftIssues(reviewed.text).length && keepsDraftFormat(result.text, reviewed.text)) {
        result = reviewed;
        audioQaIncomplete = false;
      }
    } catch { /* Keep the validated draft when audio review is unavailable. */ }
  }
  const text = completeLyricalEvocationInDraft(result.text, {
    instrumental: evidence?.isInstrumental,
    heard: { lyrics: evidence?.lyricalEvocation },
    research: songResearch,
  });
  return {text:attachResearch(finishGeneratedAnnotation(text), songResearch, audioQaIncomplete)};
}
