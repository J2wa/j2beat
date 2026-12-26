import type { StorageErrorCode } from '../shared/storageStatus.js';
import { classifyBlobError, StorageUnavailableError } from './storageErrors.js';

const BASE_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_MS = 30 * 60_000;

let openUntil = 0;
let consecutiveTrips = 0;
let lastCode: StorageErrorCode | undefined;
let suppressedCalls = 0;
let attemptedCalls = 0;

export function isBlobCircuitOpen(now = Date.now()): boolean {
  return openUntil > now;
}

export function blobCircuitRetryAfterSeconds(now = Date.now()): number {
  if (openUntil <= now) return 0;
  return Math.max(1, Math.ceil((openUntil - now) / 1000));
}

export function assertBlobCircuitClosed(now = Date.now()): void {
  if (openUntil > now) {
    suppressedCalls++;
    const retryAfter = blobCircuitRetryAfterSeconds(now);
    const code = lastCode ?? 'STORAGE_SUSPENDED';
    throw new StorageUnavailableError(
      code === 'STORAGE_RATE_LIMITED' ? 429 : 503,
      code,
      retryAfter,
      'Legacy Blob storage is temporarily suspended. Waiting before checking again.',
    );
  }
  attemptedCalls++;
}

export function recordBlobFailure(error: unknown, now = Date.now()): StorageUnavailableError {
  const classified = classifyBlobError(error);
  if (classified.isSuspension) {
    const cooldownMs = Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * (2 ** Math.min(consecutiveTrips, 3)));
    consecutiveTrips++;
    openUntil = Math.max(openUntil, now + cooldownMs);
    lastCode = classified.code;
    return new StorageUnavailableError(
      classified.status,
      classified.code,
      Math.max(classified.retryAfterSeconds, Math.ceil(cooldownMs / 1000)),
      classified.code === 'STORAGE_RATE_LIMITED'
        ? 'Legacy Blob storage is rate-limited. Wait before retrying.'
        : 'Legacy Blob storage is suspended or over quota. Configure Cloudflare R2 and Supabase state storage.',
    );
  }
  return new StorageUnavailableError(
    classified.status,
    classified.code,
    classified.retryAfterSeconds,
    'Legacy Blob storage is temporarily unavailable. Try again shortly.',
  );
}

export function recordBlobSuccess(): void {
  openUntil = 0;
  consecutiveTrips = 0;
  lastCode = undefined;
}

export function getBlobCircuitStats() {
  return {
    open: isBlobCircuitOpen(),
    openUntil,
    consecutiveTrips,
    lastCode: lastCode ?? null,
    suppressedCalls,
    attemptedCalls,
  };
}

export function resetBlobCircuitForTests(): void {
  openUntil = 0;
  consecutiveTrips = 0;
  lastCode = undefined;
  suppressedCalls = 0;
  attemptedCalls = 0;
}
