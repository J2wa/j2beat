import type { AnnotationLintReport } from './annotationLint.js';
import type { AnnotationDiff } from './annotationDiff.js';
import type { AnnotationSection, GlobalMetadata } from './annotationParser.js';
import type { SwarmMode } from './models.js';

export type { SwarmMode } from './models.js';

export interface AcousticFingerprint {
  durationSec: number;
  rmsDb: number[];
  energyDrops: number[];
  energyRises: number[];
  noveltyPeaks: number[];
  stereo: {
    channels: 1 | 2;
    correlation: number;
    midSideRatio: number;
    balanceDb: number;
    widthLabel: 'mono' | 'narrow' | 'balanced' | 'wide';
  };
  spectrum: {
    sub: number;
    bass: number;
    mid: number;
    high: number;
    brightnessLabel: 'dark' | 'warm' | 'balanced' | 'bright';
  };
  fidelity: {
    clippingRatio: number;
    noiseFloorDb: number;
    dynamicRangeDb: number;
  };
  ending: {
    type: 'fade-out' | 'silence-tail' | 'sustained-decay' | 'hard-cut';
    fadeStartSec?: number;
    silenceStartSec?: number;
  };
  estimatedBpm: {
    bpm: number | null;
    confidence: 'low' | 'medium' | 'high';
  };
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface ModelCallCost {
  agent: string;
  model: string;
  usage: TokenUsage;
  costUsd: number;
  durationMs: number;
}

export interface SegmentConfidence {
  startTime: string;
  level: 'high' | 'medium' | 'low';
  reason?: string;
}

export type PatchOperation =
  | {
      op: 'shift_boundary';
      segmentIndex: number;
      newStartTime: string;
      reason: string;
    }
  | {
      op: 'split_section';
      segmentIndex: number;
      splitAtTime: string;
      secondLabel: string;
      firstDescription: string;
      secondDescription: string;
      firstInstruments?: string;
      secondInstruments?: string;
      reason: string;
    }
  | {
      op: 'update_section';
      segmentIndex: number;
      type?: string;
      description?: string;
      instruments?: string;
      vibe?: string;
      melody?: string;
      reason: string;
    }
  | {
      op: 'update_global';
      key: keyof GlobalMetadata;
      value: string;
      reason: string;
    }
  | {
      op: 'flag_uncertainty';
      segmentIndex: number;
      level: 'medium' | 'low';
      reason: string;
    };

export interface InstrumentConfusion {
  commonlyTagged: string;
  correctedTo: string;
  contextHint: string;
}

export interface PlaybookRule {
  id: string;
  rule: string;
  source?: string;
  utilityScore?: number;
}

export interface EvalMetrics {
  sampleCount: number;
  baselineLintScore: number;
  candidateLintScore: number;
  baselineErrorRate: number;
  candidateErrorRate: number;
  baselineClicheRate: number;
  candidateClicheRate: number;
  baselineBurstiness: number;
  candidateBurstiness: number;
  boundaryMaeSec?: number;
  instrumentF1?: number;
  judgeWinRate?: number;
  regressionDetected: boolean;
  details?: string;
}

export interface SwarmPlaybook {
  version: number;
  createdAt?: string;
  status: 'active' | 'candidate' | 'archived';
  parentVersion?: number | null;
  learnedRules: PlaybookRule[];
  clicheBlocklist: string[];
  instrumentConfusions: InstrumentConfusion[];
  roleRouting: Record<string, string>;
  evalMetrics?: EvalMetrics | null;
  diagnosisSummary?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
}

export interface GoldExemplar {
  id: string;
  trackName: string;
  genreTags: string[];
  instrumentTags: string[];
  isVocal: boolean;
  similarity?: number;
  parsedSections: AnnotationSection[];
  parsedGlobal: GlobalMetadata;
}

export interface SwarmRunMeta {
  runId: string | null;
  swarmMode: SwarmMode;
  orchestratorModel: string;
  playbookVersion: number;
  goldExemplarIds: string[];
  lintReport: AnnotationLintReport;
  segmentConfidence: SegmentConfidence[];
  patchesApplied: PatchOperation[];
  calls: ModelCallCost[];
  totalTokens: TokenUsage;
  estimatedCostUsd: number;
  supabaseSaved: boolean;
  humanizedAutomatically: boolean;
}

export interface OptimizationReport {
  jobId: string | null;
  status: 'completed' | 'skipped' | 'regression_blocked' | 'failed';
  diffsAnalyzed: number;
  candidateVersion: number | null;
  evalDelta: EvalMetrics | null;
  summary: string;
}

export interface EvolutionMetrics {
  supabaseConfigured: boolean;
  totalRuns: number;
  totalFinalized: number;
  totalGold: number;
  totalHoldout: number;
  unanalyzedDiffs: number;
  avgEditDistanceRatio: number;
  avgCostUsd: number;
  avgLintScore: number;
  topAddedInstruments: { name: string; count: number }[];
  topRemovedInstruments: { name: string; count: number }[];
  topRelabels: { from: string; to: string; count: number }[];
  modelScorecards: { model: string; runs: number; avgCostUsd: number; avgLintScore: number }[];
}

export interface LibraryRunSummary {
  id: string;
  runId: string | null;
  createdAt: string;
  updatedAt?: string;
  finalizedBy: string | null;
  trackName: string;
  audioDurationSec: number;
  finalOutput: string;
  genreTags: string[];
  instrumentTags: string[];
  isVocal: boolean;
  isGold: boolean;
  isEvalHoldout: boolean;
  editDistanceRatio: number;
  structuredDiff?: AnnotationDiff | null;
  estimatedCostUsd?: number;
  swarmMode?: SwarmMode;
}
