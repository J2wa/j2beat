import type { AnnotationDiff } from '../../shared/annotationDiff';
import type { PendingAnnotation } from '../../shared/annotationDraft';
import type { CacheReport } from '../../shared/musicCache';
import type { AnnotationLintReport } from '../../shared/annotationLint';
import type { AnnotationSection } from '../../shared/annotationParser';
import type { ModelId } from '../../shared/models';
import type {
  EvolutionMetrics,
  LibraryRunSummary,
  OptimizationReport,
  SwarmPlaybook,
} from '../../shared/swarmTypes';

export interface FinalizeRunResult {
  supabaseConfigured: boolean;
  finalId: string | null;
  isGold: boolean;
  isEvalHoldout: boolean;
  diff: AnnotationDiff;
}

export async function finalizeRun(params: {
  runId?: string | null;
  draftId?: string | null;
  trackName: string;
  originalFilename?: string;
  audioDuration: number;
  initialText?: string;
  finalText: string;
  isGold?: boolean;
  isEvalHoldout?: boolean;
}): Promise<FinalizeRunResult> {
  const response = await fetch('/api/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'finalize',
      runId: params.runId,
      draftId: params.draftId,
      trackName: params.trackName,
      originalFilename: params.originalFilename,
      audioDuration: params.audioDuration,
      initialText: params.initialText,
      finalText: params.finalText,
      isGold: params.isGold,
      isEvalHoldout: params.isEvalHoldout,
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not save finalized annotation.');
  }
  return data as FinalizeRunResult;
}

export class StorageFetchError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string,
    public readonly storageUnavailable = false,
    public readonly retryAfterSeconds?: number,
    public readonly recoveryRequired = false,
  ) {
    super(message);
    this.name = 'StorageFetchError';
  }
}

export async function fetchPendingAnnotation(signal?: AbortSignal): Promise<PendingAnnotation | null> {
  const response = await fetch('/api/runs?view=pending', { signal });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const retryHeader = Number(response.headers?.get?.('Retry-After'));
    const retryAfterSeconds = Number.isFinite(data.retryAfterSeconds)
      ? Number(data.retryAfterSeconds)
      : Number.isFinite(retryHeader) && retryHeader > 0
        ? retryHeader
        : undefined;
    const code = typeof data.code === 'string' ? data.code : undefined;
    const storageUnavailable = response.status === 429 || response.status === 503 || data.storageUnavailable === true ||
      Boolean(code && /^(?:STORAGE_|STATE_RECOVERY_REQUIRED|ANNOTATION_STORAGE)/.test(code));
    throw new StorageFetchError(
      typeof data.error === 'string' ? data.error : 'Could not load the pending annotation.',
      response.status,
      code,
      storageUnavailable,
      retryAfterSeconds,
      data.recoveryRequired === true || code === 'STATE_RECOVERY_REQUIRED' || code === 'ANNOTATION_STORAGE_RECOVERY',
    );
  }
  return data.pending ?? null;
}

export async function logRevision(params: {
  runId?: string | null;
  revisionType: string;
  fieldId?: string;
  segmentIndex?: number;
  instruction?: string;
  beforeText?: string;
  afterText?: string;
  accepted?: boolean;
  estimatedCostUsd?: number;
}): Promise<void> {
  try {
    await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'log-revision', ...params }),
    });
  } catch {
    /* Non-blocking telemetry */
  }
}

export async function fetchTeamLibrary(options: { limit?: number; goldOnly?: boolean } = {}): Promise<{
  supabaseConfigured: boolean;
  runs: LibraryRunSummary[];
}> {
  const params = new URLSearchParams();
  if (options.limit) params.set('limit', String(options.limit));
  if (options.goldOnly) params.set('goldOnly', 'true');
  const response = await fetch('/api/runs?' + params.toString());
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return { supabaseConfigured: false, runs: [] };
  return {
    supabaseConfigured: Boolean(data.supabaseConfigured),
    runs: Array.isArray(data.runs) ? data.runs : [],
  };
}

export async function toggleGoldStatus(
  id: string,
  updates: { isGold?: boolean; isEvalHoldout?: boolean },
): Promise<void> {
  const response = await fetch('/api/runs', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, ...updates }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not update Gold status.');
  }
}

export async function refineSegmentAudio(params: {
  runId?: string | null;
  fullAnnotation: string;
  segmentIndex: number;
  totalDuration: number;
  audioClip: { data: string; type: string; clipStartSec: number; clipEndSec: number };
  feedback: string;
  model: ModelId;
  forceFresh?: boolean;
  assignmentScope?: string;
}): Promise<{
  text: string;
  updatedSection: AnnotationSection;
  lintReport: AnnotationLintReport;
  estimatedCostUsd: number;
  modelUsed: string;
  cache?: CacheReport;
}> {
  const response = await fetch('/api/refine-segment', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(115000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || typeof data.text !== 'string') {
    throw new Error(typeof data.error === 'string' ? data.error : 'Segment refinement failed.');
  }
  return data;
}

export interface EvolutionDashboardData {
  metrics: EvolutionMetrics;
  activePlaybook: SwarmPlaybook;
  playbooks: SwarmPlaybook[];
  jobs: Array<{
    id: string;
    created_at: string;
    triggered_by: string;
    diffs_analyzed: number;
    candidate_version: number | null;
    status: string;
    summary: string;
  }>;
}

export async function fetchEvolutionDashboard(): Promise<EvolutionDashboardData> {
  const response = await fetch('/api/optimize');
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not load swarm evolution metrics.');
  }
  return data as EvolutionDashboardData;
}

export async function triggerOptimization(force = false): Promise<OptimizationReport> {
  const response = await fetch('/api/optimize', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ force }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Optimization run failed.');
  }
  return data as OptimizationReport;
}

export async function approvePlaybook(version: number): Promise<SwarmPlaybook> {
  const response = await fetch('/api/optimize', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'approve', version }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.activePlaybook) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not approve playbook.');
  }
  return data.activePlaybook as SwarmPlaybook;
}

export async function rollbackPlaybook(version: number): Promise<SwarmPlaybook> {
  const response = await fetch('/api/optimize', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'rollback', version }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.activePlaybook) {
    throw new Error(typeof data.error === 'string' ? data.error : 'Could not roll back playbook.');
  }
  return data.activePlaybook as SwarmPlaybook;
}

export function trainingDatasetDownloadUrl(format: 'sft' | 'dpo'): string {
  return `/api/optimize?export=${format}`;
}
