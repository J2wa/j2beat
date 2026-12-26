import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { requireSession, session } from '../server/auth.js';
import { deletePrivateAudioObject, getPrivateAudioObject, isAuthorizedAudioPath } from '../server/audioStorage.js';
import { sendStorageError, StorageUnavailableError } from '../server/storageErrors.js';
import { IMPORTED_AUDIO_PATH, importedAudioExpiresAt } from '../shared/importExpiry.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'private, no-store');
  if (!requireSession(req, res)) return;
  if (!['GET', 'DELETE'].includes(req.method)) {
    res.setHeader('Allow', 'GET, DELETE');
    return res.status(405).json({ error: 'Use GET.' });
  }
  const path = req.query.path;
  if (typeof path !== 'string' || !IMPORTED_AUDIO_PATH.test(path)) {
    return res.status(400).json({ error: 'Invalid saved audio.' });
  }
  const account = session(req)!.name;
  if (!isAuthorizedAudioPath(path, account)) {
    return res.status(403).json({ error: 'You do not have access to this audio file.' });
  }
  try {
    if (req.method === 'DELETE') {
      await deletePrivateAudioObject(path);
      return res.status(200).json({ deleted: true });
    }
    const stored = await getPrivateAudioObject(path, { allowLegacyBlobFallback: true });
    if (!stored) return res.status(404).json({ error: 'Saved audio was not found.' });
    const expiresAt = importedAudioExpiresAt(stored.uploadedAt);
    if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
      await stored.body.cancel().catch(() => {});
      return res.status(410).json({ error: 'This imported track expired. Import it again to listen or analyze.' });
    }
    res.setHeader('X-Audio-Expires-At', new Date(expiresAt).toISOString());
    res.setHeader('Content-Type', stored.contentType || 'audio/mpeg');
    if (stored.size > 0) res.setHeader('Content-Length', String(stored.size));
    await pipeline(Readable.fromWeb(stored.body as any), res);
  } catch (error) {
    // pipeline handles stream destruction. Never write JSON into a partial audio response.
    if (req.aborted || res.destroyed || res.writableEnded) return;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.removeHeader?.('Content-Length');
    res.removeHeader?.('Content-Type');
    if (error instanceof StorageUnavailableError) {
      return sendStorageError(res, error);
    }
    return res.status(502).json({ error: 'Could not load saved audio.' });
  }
}
