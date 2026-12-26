import { del, get, list } from '@vercel/blob';
import { randomUUID } from 'node:crypto';
import {
  DIRECT_UPLOAD_AUDIO_PATH,
  DIRECT_UPLOAD_LIFETIME_MS,
  IMPORTED_AUDIO_PATH,
  IMPORT_LIFETIME_MS,
  extractAudioPathOwner,
} from '../shared/importExpiry.js';
import { assertBlobCircuitClosed, isBlobCircuitOpen, recordBlobFailure, recordBlobSuccess } from './blobCircuitBreaker.js';
import {
  presignR2PutObject,
  r2DeleteObject,
  r2GetObject,
  r2ListObjects,
  type PresignedUpload,
} from './r2Storage.js';
import {
  accountAudioScope,
  allowLegacyBlobAudioReads,
  allowLegacyBlobCronCleanup,
  allowR2CronCleanup,
  resolveAudioBackend,
} from './storageConfig.js';
import { StorageUnavailableError } from './storageErrors.js';

export const MAX_AUDIO_BYTES = 100 * 1024 * 1024;
export const ALLOWED_AUDIO_MIME = /^audio\/[a-z0-9.+-]+$/i;
export const UPLOAD_URL_TTL_SECONDS = 900;

export class AudioValidationError extends Error {
  constructor(public readonly status: number, message: string, public readonly code?: string) {
    super(message);
  }
}

export type StoredAudioObject = {
  body: ReadableStream<Uint8Array>;
  contentType: string;
  size: number;
  uploadedAt: Date;
  source: 'r2' | 'blob';
};

export function normalizeAudioMime(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.split(';')[0].trim().toLowerCase();
}

export function isAuthorizedAudioPath(path: string, account: string): boolean {
  const owner = extractAudioPathOwner(path);
  if (!owner) return true;
  return owner === accountAudioScope(account);
}

export function sanitizeAudioExtension(filename: unknown, contentType: string): string {
  if (typeof filename === 'string') {
    const ext = filename.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';
    if (/^[a-z0-9]{2,5}$/.test(ext) && filename.includes('.')) return ext;
  }
  if (contentType.includes('wav')) return 'wav';
  if (contentType.includes('ogg')) return 'ogg';
  if (contentType.includes('flac')) return 'flac';
  if (contentType.includes('mp4') || contentType.includes('m4a')) return 'm4a';
  if (contentType.includes('webm')) return 'webm';
  return 'mp3';
}

export function createPresignedAudioUpload(params: {
  account: string;
  filename?: unknown;
  contentType: unknown;
  size: unknown;
  now?: Date;
}): PresignedUpload & { provider: 'r2'; maxBytes: number } {
  const mime = normalizeAudioMime(params.contentType);
  if (!mime || !ALLOWED_AUDIO_MIME.test(mime)) {
    throw new AudioValidationError(400, 'Upload a supported audio file (MP3, WAV, M4A, FLAC, OGG, or WebM).');
  }
  const size = Number(params.size);
  if (!Number.isInteger(size) || size <= 0) {
    throw new AudioValidationError(400, 'Provide a valid non-empty audio file size.');
  }
  if (size > MAX_AUDIO_BYTES) {
    throw new AudioValidationError(413, 'Audio uploads currently support files up to 100 MB.');
  }
  const backend = resolveAudioBackend();
  if (backend !== 'r2') {
    throw new StorageUnavailableError(
      503,
      'STORAGE_UNAVAILABLE',
      60,
      'Private audio storage is temporarily unavailable. Ask the project owner to configure Cloudflare R2.',
    );
  }
  const ext = sanitizeAudioExtension(params.filename, mime);
  const logicalPath = `audio/${accountAudioScope(params.account)}/${randomUUID()}.${ext}`;
  const presigned = presignR2PutObject({
    logicalPath,
    contentType: mime,
    contentLength: size,
    expiresInSeconds: UPLOAD_URL_TTL_SECONDS,
    now: params.now,
  });
  return {
    provider: 'r2',
    ...presigned,
    maxBytes: MAX_AUDIO_BYTES,
  };
}

async function getFromLegacyBlob(path: string): Promise<StoredAudioObject | null> {
  assertBlobCircuitClosed();
  try {
    const stored = await get(path, { access: 'private' });
    recordBlobSuccess();
    if (!stored || stored.statusCode !== 200) return null;
    return {
      body: stored.stream as ReadableStream<Uint8Array>,
      contentType: stored.blob.contentType || 'audio/mpeg',
      size: stored.blob.size,
      uploadedAt: new Date(stored.blob.uploadedAt),
      source: 'blob',
    };
  } catch (error) {
    throw recordBlobFailure(error);
  }
}

export async function getPrivateAudioObject(
  path: string,
  options?: { allowLegacyBlobFallback?: boolean },
): Promise<StoredAudioObject | null> {
  const backend = resolveAudioBackend();
  if (backend === 'r2') {
    const object = await r2GetObject(path);
    if (object) {
      return {
        body: object.body,
        contentType: object.contentType,
        size: object.size,
        uploadedAt: object.uploadedAt,
        source: 'r2',
      };
    }
    if (options?.allowLegacyBlobFallback && allowLegacyBlobAudioReads() && !isBlobCircuitOpen()) {
      return await getFromLegacyBlob(path);
    }
    return null;
  }
  if (backend === 'blob') {
    return await getFromLegacyBlob(path);
  }
  throw new StorageUnavailableError(
    503,
    'STORAGE_UNAVAILABLE',
    60,
    'Private audio storage is temporarily unavailable.',
  );
}

export async function deletePrivateAudioObject(path: string): Promise<void> {
  const backend = resolveAudioBackend();
  if (backend === 'r2') {
    await r2DeleteObject(path);
    return;
  }
  if (backend === 'blob') {
    assertBlobCircuitClosed();
    try {
      await del(path);
      recordBlobSuccess();
      return;
    } catch (error) {
      throw recordBlobFailure(error);
    }
  }
  throw new StorageUnavailableError(
    503,
    'STORAGE_UNAVAILABLE',
    60,
    'Private audio storage is temporarily unavailable.',
  );
}

export async function sweepExpiredAudioObjects(now = Date.now()): Promise<{
  deleted: number;
  mode: 'r2-lifecycle' | 'r2-cron' | 'blob-cron' | 'blob-skipped' | 'unconfigured';
  skipped?: boolean;
}> {
  const backend = resolveAudioBackend();
  const policies = [
    { prefix: 'music/', pattern: IMPORTED_AUDIO_PATH, lifetime: IMPORT_LIFETIME_MS },
    { prefix: 'audio/', pattern: DIRECT_UPLOAD_AUDIO_PATH, lifetime: DIRECT_UPLOAD_LIFETIME_MS },
  ];

  if (backend === 'r2') {
    if (!allowR2CronCleanup()) {
      return { deleted: 0, mode: 'r2-lifecycle', skipped: true };
    }
    let deleted = 0;
    for (const { prefix, pattern, lifetime } of policies) {
      let token: string | undefined;
      do {
        const page = await r2ListObjects(prefix, token, 500);
        for (const obj of page.objects) {
          if (pattern.test(obj.logicalPath) && obj.lastModified.getTime() + lifetime <= now) {
            await r2DeleteObject(obj.logicalPath);
            deleted++;
          }
        }
        token = page.isTruncated ? page.nextContinuationToken : undefined;
      } while (token);
    }
    return { deleted, mode: 'r2-cron' };
  }

  if (backend === 'blob') {
    if (!allowLegacyBlobCronCleanup() || isBlobCircuitOpen(now)) {
      return { deleted: 0, mode: 'blob-skipped', skipped: true };
    }
    let deleted = 0;
    try {
      for (const { prefix, pattern, lifetime } of policies) {
        let cursor: string | undefined;
        do {
          assertBlobCircuitClosed(now);
          const page = await list({ prefix, cursor, limit: 500 });
          recordBlobSuccess();
          const expired = page.blobs
            .filter(blob => pattern.test(blob.pathname) && new Date(blob.uploadedAt).getTime() + lifetime <= now)
            .map(blob => blob.pathname);
          if (expired.length) {
            assertBlobCircuitClosed(now);
            await del(expired);
            recordBlobSuccess();
            deleted += expired.length;
          }
          cursor = page.hasMore ? page.cursor : undefined;
        } while (cursor);
      }
      return { deleted, mode: 'blob-cron' };
    } catch (error) {
      throw recordBlobFailure(error, now);
    }
  }

  return { deleted: 0, mode: 'unconfigured', skipped: true };
}
