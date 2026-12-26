export const IMPORT_LIFETIME_MS = 24 * 60 * 60 * 1000;
export const DIRECT_UPLOAD_LIFETIME_MS = 2 * 60 * 60 * 1000;
export const DIRECT_UPLOAD_AUDIO_PATH = /^audio\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.[a-z0-9]{2,5}$/;
export const IMPORTED_AUDIO_PATH = /^music\/(?:[a-f0-9]{32}\/)?[a-f0-9-]{36}\.mp3$/;

const SCOPED_OWNER_RE = /^(?:audio|music)\/([a-f0-9]{32})\/[a-f0-9-]{36}\.[a-z0-9]{2,5}$/;

export function extractAudioPathOwner(path: string): string | null {
  const match = SCOPED_OWNER_RE.exec(path);
  return match ? match[1] : null;
}

export function importedAudioExpiresAt(uploadedAt: Date | string): number {
  return new Date(uploadedAt).getTime() + IMPORT_LIFETIME_MS;
}

export function directUploadExpiresAt(uploadedAt: Date | string): number {
  return new Date(uploadedAt).getTime() + DIRECT_UPLOAD_LIFETIME_MS;
}

