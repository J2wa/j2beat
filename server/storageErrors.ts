import type { StorageErrorCode } from '../shared/storageStatus.js';

export type ClassifiedStorageError = {
  isSuspension: boolean;
  code: StorageErrorCode;
  status: number;
  retryAfterSeconds: number;
};

export class StorageUnavailableError extends Error {
  public readonly storageUnavailable = true as const;

  constructor(
    public readonly status: number,
    public readonly code: StorageErrorCode,
    public readonly retryAfterSeconds: number,
    message: string,
  ) {
    super(message);
    this.name = 'StorageUnavailableError';
  }
}

const SUSPENSION_NAME_RE = /BlobStoreSuspendedError|BlobAccessError|BlobServiceNotAvailable|TooManyRequests/i;
const SUSPENSION_TEXT_RE = /suspend|quota|limit|rate.?limit|too many requests|\b402\b|\b429\b/i;
const RATE_LIMIT_TEXT_RE = /rate.?limit|too many requests|\b429\b/i;
const QUOTA_TEXT_RE = /quota|limits?-exceeded|exceeded/i;

function readNumericStatus(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const candidate = Number(record.status ?? record.statusCode ?? record.response?.status);
  return Number.isFinite(candidate) && candidate > 0 ? candidate : undefined;
}

export function classifyBlobError(error: unknown): ClassifiedStorageError {
  const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name ?? '') : '';
  const message = error instanceof Error ? error.message : String(error ?? '');
  const status = readNumericStatus(error);

  if (status === 429 || /TooManyRequests/i.test(name) || RATE_LIMIT_TEXT_RE.test(message)) {
    return { isSuspension: true, code: 'STORAGE_RATE_LIMITED', status: 429, retryAfterSeconds: 120 };
  }
  if (
    status === 402 ||
    status === 403 ||
    /BlobStoreSuspendedError|BlobAccessError/i.test(name) ||
    /suspend/i.test(message) ||
    QUOTA_TEXT_RE.test(message)
  ) {
    const code: StorageErrorCode = /suspend/i.test(name) || /suspend/i.test(message)
      ? 'STORAGE_SUSPENDED'
      : QUOTA_TEXT_RE.test(message)
        ? 'STORAGE_QUOTA_EXCEEDED'
        : 'STORAGE_SUSPENDED';
    return { isSuspension: true, code, status: 503, retryAfterSeconds: 300 };
  }
  if (SUSPENSION_NAME_RE.test(name) || SUSPENSION_TEXT_RE.test(message)) {
    return { isSuspension: true, code: 'STORAGE_SUSPENDED', status: 503, retryAfterSeconds: 300 };
  }
  return { isSuspension: false, code: 'STORAGE_UNAVAILABLE', status: 503, retryAfterSeconds: 60 };
}

export function classifyStorageResponse(status: number, bodyText = ''): ClassifiedStorageError {
  if (status === 429 || /SlowDown|RateLimit|TooManyRequests/i.test(bodyText)) {
    return { isSuspension: true, code: 'STORAGE_RATE_LIMITED', status: 429, retryAfterSeconds: 120 };
  }
  if (status === 402 || /suspend|quota|exceeded/i.test(bodyText)) {
    return {
      isSuspension: true,
      code: /quota|exceeded/i.test(bodyText) ? 'STORAGE_QUOTA_EXCEEDED' : 'STORAGE_SUSPENDED',
      status: 503,
      retryAfterSeconds: 300,
    };
  }
  return { isSuspension: false, code: 'STORAGE_UNAVAILABLE', status: 503, retryAfterSeconds: 60 };
}

export function isStorageUnavailableError(error: unknown): error is StorageUnavailableError {
  return error instanceof StorageUnavailableError;
}

export function sendStorageError(
  res: any,
  error: {
    status: number;
    code?: string;
    message: string;
    retryAfterSeconds?: number;
    storageUnavailable?: boolean;
    recoveryRequired?: boolean;
  },
) {
  res.setHeader('Cache-Control', 'no-store');
  const retryAfter = typeof error.retryAfterSeconds === 'number' && error.retryAfterSeconds > 0
    ? Math.ceil(error.retryAfterSeconds)
    : undefined;
  if (retryAfter) res.setHeader('Retry-After', String(retryAfter));
  return res.status(error.status).json({
    code: error.code ?? 'STORAGE_UNAVAILABLE',
    error: error.message,
    storageUnavailable: error.storageUnavailable ?? true,
    ...(retryAfter ? { retryAfterSeconds: retryAfter } : {}),
    ...(error.recoveryRequired || error.code === 'STATE_RECOVERY_REQUIRED' || error.code === 'ANNOTATION_STORAGE_RECOVERY'
      ? { recoveryRequired: true }
      : {}),
  });
}
