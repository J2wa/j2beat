export type CacheOperation = 'new_audio' | 'duplicate_audio' | 'retry_audio' | 'full_revision' | 'matrix_revision'
  | 'section_revision' | 'field_revision' | 'clip_revision' | 'tag_repair';

export interface CacheReport {
  operation: CacheOperation;
  status: 'fresh' | 'miss' | 'hit' | 'partial' | 'bypassed' | 'unavailable';
  reused: string[];
  regenerated: string[];
  originalAt?: string;
  expiresAt?: string;
  bytes?: number;
  durationMs: number;
  modelCalls: number;
  audioRequests: number;
  searchRequests: number;
  inputTokens: number;
  cachedInputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  generationUsd: number;
  searchUsd?: number;
  storageUsd?: number;
  avoidedUsd?: number;
  partialUsage: boolean;
}

export interface MusicCacheSettings {
  enabled: boolean;
  evidence_days: number;
  research_days: number;
  result_days: number;
  budget_bytes: number;
}

export interface MusicCacheAdmin {
  settings: MusicCacheSettings;
  stats: {
    items: number;
    budgetedBytes: number;
    liveRowBytes: number;
    relationBytes: number;
    activity: { operation: string; requests: number; hits: number; attempts: number; avoided_usd: number }[];
  };
  songs: { account: string; trackName: string; audioHash: string; runId: string; expiresAt: string }[];
}
