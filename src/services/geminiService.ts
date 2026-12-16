import { DEFAULT_MODEL, type ModelId, type SwarmMode } from '../../shared/models';
import type { AcousticFingerprint, SwarmRunMeta } from '../../shared/swarmTypes';
import { splitResearch } from '../../shared/research';
import { put } from "@vercel/blob/client";
import type { CacheReport } from "../../shared/musicCache";
import type { RevisionScope } from "../../shared/scopedRevision";
const progress = (stage:string) => window.dispatchEvent(new CustomEvent('analysis-progress',{detail:stage}));

function errorMessage(value: unknown, fallback: string): string {
  if (typeof value === 'string' && value.trim()) return value;
  if (value && typeof value === 'object' && 'message' in value) {
    const message = (value as { message?: unknown }).message;
    if (typeof message === 'string' && message.trim()) return message;
  }
  return fallback;
}
export interface SwarmAnnotateResponse {
  text: string;
  runId: string | null;
  draftId?: string;
  incomplete?: boolean;
  recoveryReason?: string;
  cache?: CacheReport;
  scoped?: boolean;
  swarmMeta?: SwarmRunMeta;
}

export class AnnotationGenerationError extends Error {
  constructor(message: string, public code?: string) {
    super(message);
  }
}
// Provider calls and prompt assembly run in the server function.
async function requestPayload(audioFile: File | null, options: Record<string, unknown>, onPreview?: (text: string) => void): Promise<SwarmAnnotateResponse> {
  progress('Preparing audio upload');
  let audio: {data?:string;path?:string;type:string} | undefined;
  const type=audioFile?.type || (audioFile?.name.endsWith('.wav')?'audio/wav':'audio/mpeg');
  if(audioFile && audioFile.size > 3*1024*1024) {
    if(audioFile.size>100*1024*1024)throw new Error('Audio uploads currently support files up to 100 MB.');
    const extension=audioFile.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g,'') || 'mp3';
    const pathname = `audio/${crypto.randomUUID()}.${extension}`;
    progress('Requesting upload permission');
    let tokenResponse: Response;
    try {
      tokenResponse = await fetch('/api/upload', {method:'POST', signal:AbortSignal.timeout(30000), headers:{'Content-Type':'application/json'}, body:JSON.stringify({type:'blob.generate-client-token',payload:{pathname,multipart:true,clientPayload:null}})});
    } catch { throw new Error('Upload permission request timed out or could not connect. The AI has not started. Check your connection and retry.'); }
    const tokenBody = await tokenResponse.json().catch(()=>({}));
    if(!tokenResponse.ok || !tokenBody.clientToken) throw new Error(errorMessage(tokenBody.error, 'Could not authorize the audio upload. Sign in again and retry. The AI has not started.'));
    progress('Uploading audio — 0%');
    let blob;
    try {
      blob = await put(pathname,audioFile,{token:tokenBody.clientToken,abortSignal:AbortSignal.timeout(120000),access:'private',multipart:true,contentType:type,
        onUploadProgress:({percentage})=>progress(percentage >= 100 ? 'Finalizing audio upload' : `Uploading audio — ${Math.floor(percentage)}%`)});
    } catch { throw new Error('Audio upload failed or exceeded 2 minutes. The AI has not started. Check your connection or try a smaller audio file.'); }
    audio={path:blob.pathname,type};
  } else if (audioFile) {
  progress('Reading audio file');
  const data = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("Could not read this audio file."));
    reader.readAsDataURL(audioFile);
  });
  audio={data,type};
  }
  progress('Sending audio to server');
  const startedAt = Date.now();
  let stage = 'Sending audio';
  const timeoutMessage = () => `${stage} timed out after ${Math.round((Date.now()-startedAt)/1000)}s total. Your input is preserved. Retry the same track or switch analysis modes.`;
  const response = await fetch('/api/annotate', {
    signal: AbortSignal.timeout(300000),
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept:'application/x-ndjson' },
    body: JSON.stringify({ audio, songHint: audioFile?.name.slice(0, 500), ...options }),
  }).catch((error) => {
    if(error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error(timeoutMessage());
    throw new Error('Connection to the analysis server was lost. Check your internet connection and retry.');
  });
  if(response.ok && response.headers.get('content-type')?.includes('application/x-ndjson') && response.body) {
    const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = ''; let result: SwarmAnnotateResponse | null = null;
    try {
      while(true) {
        const {value,done} = await reader.read();
        pending += decoder.decode(value,{stream:!done});
        const lines = pending.split('\n'); pending = done ? '' : lines.pop()!;
        for(const line of lines) if(line.trim()) {
          const event = JSON.parse(line);
          if(event.stage) { stage = event.stage; progress(stage); }
          if(typeof event.preview === 'string') onPreview?.(event.preview);
          if(event.error) throw new AnnotationGenerationError(errorMessage(event.error, 'AI analysis failed. Your input is preserved. Please retry.'), event.code);
          if(event.text) result = { text: event.text, runId: event.runId ?? null, draftId: event.draftId, incomplete: event.incomplete, recoveryReason: event.recoveryReason, swarmMeta: event.swarmMeta, cache:event.cache, scoped:event.scoped };
        }
        if(done) break;
      }
    } catch(error) {
      if(error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new Error(timeoutMessage());
      throw error;
    } finally { reader.releaseLock(); }
    if(!result?.text) throw new Error('The connection ended before the annotation finished. Your input is preserved. Please retry.');
    progress('Finished'); return result;
  }
  const body = await response.json().catch(() => ({error: response.status === 504 ? timeoutMessage() : `Analysis server returned an unexpected response (HTTP ${response.status}). Please retry.`}));
  if (!response.ok) throw new AnnotationGenerationError(errorMessage(body.error, `Analysis failed (HTTP ${response.status}). Your input is preserved. Please retry.`), body.code);
  if (!body.text) throw new Error('The server returned an empty annotation. Please retry.');
  return { text: body.text, runId: body.runId ?? null, draftId: body.draftId, incomplete: body.incomplete, recoveryReason: body.recoveryReason, swarmMeta: body.swarmMeta, cache:body.cache, scoped:body.scoped };
}
async function request(audioFile: File, options: Record<string, unknown>): Promise<string> {
  return (await requestPayload(audioFile, options)).text;
}
export function annotateAudioSwarm(
  audioFile: File,
  options: {
    isSimplified?: boolean;
    creativeGuidance?: string;
    audioDuration?: number;
    model?: ModelId;
    swarmMode?: SwarmMode;
    acousticFingerprint?: AcousticFingerprint | null;
    onPreview?: (text: string) => void;
    forceFresh?: boolean;
    assignmentScope?: string;
    isHighAccuracy?: boolean;
  } = {},
) {
  return requestPayload(audioFile, {
    action: 'swarm-annotate',
    isSimplified: Boolean(options.isSimplified),
    creativeGuidance: options.creativeGuidance || '',
    audioDuration: options.audioDuration || 0,
    model: options.model ?? DEFAULT_MODEL,
    swarmMode: options.swarmMode,
    acousticFingerprint: options.acousticFingerprint ?? undefined,
    forceFresh: options.forceFresh,
    assignmentScope: options.assignmentScope,
    isHighAccuracy: options.isHighAccuracy,
  }, options.onPreview);
}
export function annotateAudioRun(audioFile: File, isSimplified = false, isHighAccuracy = false, creativeGuidance = '', audioDuration = 0, model: ModelId = DEFAULT_MODEL, swarmMode?: SwarmMode, cacheOptions?: {forceFresh?:boolean;assignmentScope?:string}) {
  return requestPayload(audioFile, {action:'annotate', isSimplified, isHighAccuracy, creativeGuidance, audioDuration, model, swarmMode, ...cacheOptions});
}
export async function annotateAudio(...args: Parameters<typeof annotateAudioRun>): Promise<string> {
  return (await annotateAudioRun(...args)).text;
}
export function refineAnnotation(audioFile: File, previousResult: string, feedback: string, isSimplified = false, isHighAccuracy = false, creativeGuidance = '', audioDuration = 0, model: ModelId = DEFAULT_MODEL, preserveSectionStarts = false) {
  return request(audioFile, {action:'refine', previousResult:splitResearch(previousResult).annotation, feedback, isSimplified, isHighAccuracy, creativeGuidance, audioDuration, model, ...(preserveSectionStarts ? {preserveSectionStarts: true} : {})});
}

export function suggestAudio(audioFile:File,audioDuration:number,model:ModelId=DEFAULT_MODEL,suggestionStarts?:number[],swarmMode?:SwarmMode){
 return request(audioFile,{action:'suggest',audioDuration,model,suggestionStarts,swarmMode});
}

export function suggestGlobalAudio(audioFile: File, audioDuration: number, model: ModelId = DEFAULT_MODEL, identity = '', swarmMode?: SwarmMode) {
 return request(audioFile, {action: 'suggest-global', audioDuration, model, swarmMode, songHint: [identity, audioFile.name].filter(Boolean).join(' — ').slice(0, 500)});
}

export async function reviseMusic(audio: File | null, options: {
  previousResult:string; feedback:string; isSimplified:boolean; isHighAccuracy:boolean; creativeGuidance:string;
  audioDuration:number; model:ModelId; revisionScope?:RevisionScope; runId?:string | null; forceFresh?:boolean; assignmentScope?:string;
}) {
  const request = {action:'refine',...options,preserveSectionStarts:options.revisionScope === 'sections'};
  if (options.revisionScope && options.runId && !options.forceFresh) {
    try { return await requestPayload(null,request); }
    catch (error) {
      if (!audio || !(error instanceof AnnotationGenerationError) || error.code !== 'AUDIO_REQUIRED') throw error;
    }
  }
  if (!audio) throw new Error('Upload the original recording to revise this annotation.');
  return requestPayload(audio,request);
}
