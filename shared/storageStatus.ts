export type StorageErrorCode =
  | 'STORAGE_SUSPENDED'
  | 'STORAGE_QUOTA_EXCEEDED'
  | 'STORAGE_RATE_LIMITED'
  | 'STORAGE_UNAVAILABLE'
  | 'STATE_RECOVERY_REQUIRED';

export type AudioBackend = 'r2' | 'blob' | 'unconfigured';
export type StateBackend = 'supabase' | 'blob' | 'memory' | 'unconfigured';

export type StorageStatusPayload = {
  state: 'ok' | 'degraded' | 'unavailable';
  audioBackend: AudioBackend;
  stateBackend: StateBackend;
  code?: StorageErrorCode;
  retryAfterSeconds?: number;
  message?: string;
  recoveryRequired?: boolean;
};

const STORAGE_UNAVAILABLE_CODES = new Set<string>([
  'STORAGE_SUSPENDED',
  'STORAGE_QUOTA_EXCEEDED',
  'STORAGE_RATE_LIMITED',
  'STORAGE_UNAVAILABLE',
  'STATE_RECOVERY_REQUIRED',
  'ANNOTATION_STORAGE',
  'ANNOTATION_STORAGE_RECOVERY',
]);

export function isStorageErrorCode(value: unknown): value is StorageErrorCode {
  return typeof value === 'string' && (
    value === 'STORAGE_SUSPENDED' ||
    value === 'STORAGE_QUOTA_EXCEEDED' ||
    value === 'STORAGE_RATE_LIMITED' ||
    value === 'STORAGE_UNAVAILABLE' ||
    value === 'STATE_RECOVERY_REQUIRED'
  );
}

export function isStorageUnavailablePayload(status: number, body: unknown): boolean {
  if (status === 429 || status === 503) return true;
  if (!body || typeof body !== 'object') return false;
  const record = body as { storageUnavailable?: unknown; code?: unknown };
  if (record.storageUnavailable === true) return true;
  if (typeof record.code === 'string' && STORAGE_UNAVAILABLE_CODES.has(record.code)) return true;
  return false;
}
