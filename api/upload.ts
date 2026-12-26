import { handleUpload } from '@vercel/blob/client';
import { DIRECT_UPLOAD_AUDIO_PATH } from '../shared/importExpiry.js';
import { AudioValidationError, createPresignedAudioUpload, MAX_AUDIO_BYTES } from '../server/audioStorage.js';
import { requireSession, session } from '../server/auth.js';
import { assertBlobCircuitClosed, recordBlobFailure, recordBlobSuccess } from '../server/blobCircuitBreaker.js';
import { resolveAudioBackend } from '../server/storageConfig.js';
import { sendStorageError, StorageUnavailableError } from '../server/storageErrors.js';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (!requireSession(req, res)) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST.' });
  }

  const backend = resolveAudioBackend();
  const isLegacyBlobClientRequest = req.body?.type === 'blob.generate-client-token';

  if (backend === 'blob' && isLegacyBlobClientRequest) {
    try {
      assertBlobCircuitClosed();
      const result = await handleUpload({
        body: req.body,
        request: req,
        onBeforeGenerateToken: async pathname => {
          if (!DIRECT_UPLOAD_AUDIO_PATH.test(pathname)) throw new Error('Invalid audio path');
          return {
            allowedContentTypes: ['audio/*'],
            maximumSizeInBytes: MAX_AUDIO_BYTES,
            addRandomSuffix: false,
            allowOverwrite: false,
            validUntil: Date.now() + 30 * 60 * 1000,
          };
        },
      });
      recordBlobSuccess();
      return res.status(200).json(result);
    } catch (error) {
      const wrapped = error instanceof StorageUnavailableError ? error : recordBlobFailure(error);
      return sendStorageError(res, wrapped);
    }
  }

  if (isLegacyBlobClientRequest) {
    return res.status(400).json({
      code: 'CLIENT_UPDATE_REQUIRED',
      error: 'Reload Studio to use the updated private audio uploader.',
    });
  }

  try {
    const account = session(req)!.name;
    const presigned = createPresignedAudioUpload({
      account,
      filename: req.body?.filename,
      contentType: req.body?.contentType,
      size: req.body?.size,
    });
    return res.status(200).json(presigned);
  } catch (error) {
    if (error instanceof AudioValidationError) {
      return res.status(error.status).json({
        ...(error.code ? { code: error.code } : {}),
        error: error.message,
      });
    }
    if (error instanceof StorageUnavailableError) {
      return sendStorageError(res, error);
    }
    return sendStorageError(res, {
      status: 503,
      code: 'STORAGE_UNAVAILABLE',
      retryAfterSeconds: 60,
      message: 'Private audio storage is temporarily unavailable.',
    });
  }
}
