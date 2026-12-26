import { timingSafeEqual } from 'node:crypto';
import { sweepExpiredAudioObjects } from '../server/audioStorage.js';
import { cleanMusicCache } from '../server/musicCache.js';
import { sendStorageError, StorageUnavailableError } from '../server/storageErrors.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') return res.status(405).json({ error: 'Use GET.' });

  const secret = process.env.CRON_SECRET;
  if (!secret) return res.status(503).json({ error: 'Import cleanup is not configured.' });
  const expected = Buffer.from(`Bearer ${secret}`);
  const supplied = Buffer.from(String(req.headers.authorization ?? ''));
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return res.status(401).json({ error: 'Unauthorized.' });
  }

  // Runs alongside the existing scheduled import sweep.
  const cacheCleanup = cleanMusicCache().catch(() => null);
  try {
    const result = await sweepExpiredAudioObjects();
    console.info('Expired audio import cleanup completed', result);
    const cacheDeleted = await cacheCleanup;
    return res.status(200).json({
      deleted: result.deleted,
      mode: result.mode,
      ...(result.skipped ? { skipped: true } : {}),
      ...(cacheDeleted === null ? {} : { cacheDeleted }),
    });
  } catch (error) {
    console.error('Expired audio import cleanup failed');
    await cacheCleanup;
    if (error instanceof StorageUnavailableError) {
      return sendStorageError(res, error);
    }
    return res.status(502).json({ error: 'Import cleanup could not finish.' });
  }
}
