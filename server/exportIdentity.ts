import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, timingSafeEqual } from 'node:crypto';

function configuredDigest(name: string): string | null {
  try {
    const accounts: unknown = JSON.parse(process.env.MUSIC_EXPORT_ACCOUNT_PASSWORD_HASHES || '{}');
    if (!accounts || typeof accounts !== 'object' || !Object.hasOwn(accounts, name)) return null;
    const digest = accounts[name];
    return typeof digest === 'string' && /^[a-f\d]{64}$/.test(digest) ? digest : null;
  } catch {
    return null;
  }
}

export function exportPasswordVersion(name: string, password?: string): string | null {
  const digest = configuredDigest(name);
  if (!digest) return null;
  if (password !== undefined) {
    const supplied = createHash('sha256').update(password).digest();
    if (!timingSafeEqual(supplied, Buffer.from(digest, 'hex'))) return null;
  }
  return createHash('sha256').update(name).update('\0').update(digest).digest('base64url');
}

export const annotationScope = () => process.env.ACES_MUSIC_DATA_SCOPE ||
  `aces-music:${process.env.VERCEL_PROJECT_ID || 'j2beat'}:${process.env.VERCEL_ENV || (process.env.VERCEL ? 'production' : 'development')}`;

export const includeLegacyAnnotations = () => !process.env.VERCEL || process.env.VERCEL_ENV === 'production';

export const annotationUpload = new AsyncLocalStorage<{ audioSha256: string; originalFilename?: string } | undefined>();
