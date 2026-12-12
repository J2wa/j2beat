import { BlobNotFoundError, BlobPreconditionFailedError, del, get, head, put } from '@vercel/blob';
import { createHash, randomUUID } from 'node:crypto';
import { ANNOTATION_GENERATING, ANNOTATION_PENDING, type PendingAnnotation } from '../shared/annotationDraft.js';
import { getFinalizationReceipt } from './supabase.js';

type Generation = { kind: 'generation'; id: string; expiresAt: number };
type Draft = { kind: 'draft'; annotation: PendingAnnotation };
type Slot = { value: Generation | Draft | null; etag?: string; url?: string };
type Claim = { account: string; id: string; etag: string };

// Allow a new attempt if a function times out before it can release its reservation.
const GENERATION_LEASE_MS = 6 * 60_000;
const local = new Map<string, Slot>();

export class AnnotationDraftError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function pathFor(account: string) {
  const scope = process.env.VERCEL_ENV ?? (process.env.VERCEL ? 'production' : 'development');
  return `config/pending-annotations/${scope}/${createHash('sha256').update(account).digest('hex')}.json`;
}

function persistentStorage() {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.VERCEL);
}

function storageError() {
  return new AnnotationDraftError(503, 'ANNOTATION_STORAGE', 'Could not update the pending annotation. Try again shortly.');
}

async function readSlot(account: string): Promise<Slot> {
  if (!persistentStorage()) return local.get(account) ?? { value: null };
  try {
    const stored = await get(pathFor(account), { access: 'private', useCache: false });
    if (!stored) return { value: null };
    if (stored.statusCode !== 200) throw new Error('Unexpected draft storage response');
    return { value: await new Response(stored.stream).json(), etag: stored.blob.etag, url: stored.blob.url };
  } catch {
    throw storageError();
  }
}

async function mutationEtag({ etag, url }: Slot): Promise<string | undefined | null> {
  if (!url) return etag;
  if (!etag) throw storageError();
  if (!etag.startsWith('W/')) return etag;

  try {
    // Private content reads can return a weak ETag. Use the strong metadata ETag
    // only when it identifies the same revision as the content we inspected.
    const metadata = await head(url);
    return metadata.etag === etag.slice(2) ? metadata.etag : null;
  } catch (error) {
    if (error instanceof BlobNotFoundError) return null;
    throw storageError();
  }
}

async function writeSlot(account: string, value: Slot['value'], etag?: string): Promise<string | null> {
  if (!persistentStorage()) {
    if (local.get(account)?.etag !== etag) return null;
    const next = randomUUID();
    local.set(account, { value, etag: next });
    return next;
  }
  try {
    const saved = await put(pathFor(account), JSON.stringify(value), {
      access: 'private',
      addRandomSuffix: false,
      ...(etag ? { ifMatch: etag } : { allowOverwrite: false }),
      contentType: 'application/json',
    });
    return saved.etag;
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError) return null;
    // Creating a path another request just created raises an overwrite error.
    if (!etag && (await readSlot(account)).etag) return null;
    throw storageError();
  }
}

export async function getStoredPendingAnnotation(account: string): Promise<PendingAnnotation | null> {
  const { value } = await readSlot(account);
  return value?.kind === 'draft' ? value.annotation : null;
}

export async function getPendingAnnotation(account: string): Promise<PendingAnnotation | null> {
  const draft = await getStoredPendingAnnotation(account);
  return draft && !await getFinalizationReceipt(account, draft) ? draft : null;
}

export async function beginAnnotation(account: string): Promise<Claim> {
  const slot = await readSlot(account);
  const { value } = slot;
  if (value?.kind === 'draft' && !await getFinalizationReceipt(account, value.annotation)) {
    throw new AnnotationDraftError(409, ANNOTATION_PENDING, 'Finalize your current annotation before generating another.');
  }
  if (value?.kind === 'generation' && value.expiresAt > Date.now()) {
    throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'An annotation is already generating for this account.');
  }
  const id = randomUUID();
  const etag = await mutationEtag(slot);
  const next = etag === null ? null : await writeSlot(account, { kind: 'generation', id, expiresAt: Date.now() + GENERATION_LEASE_MS }, etag);
  if (!next) throw new AnnotationDraftError(409, ANNOTATION_GENERATING, 'Another annotation request is already in progress.');
  return { account, id, etag: next };
}

export async function keepAnnotationDraft(claim: Claim, annotation: Omit<PendingAnnotation, 'id'>) {
  const next = { ...annotation, id: claim.id };
  if (!await writeSlot(claim.account, { kind: 'draft', annotation: next }, claim.etag)) throw storageError();
  return next;
}

export async function releaseAnnotation(claim: Claim) {
  await writeSlot(claim.account, null, claim.etag);
}

export async function clearPendingAnnotation(account: string, id: string) {
  const slot = await readSlot(account);
  const { value, url } = slot;
  if (value?.kind !== 'draft' || value.annotation.id !== id) return;

  const etag = await mutationEtag(slot);
  if (url && etag) {
    try {
      await del(url, { ifMatch: etag });
      return;
    } catch (error) {
      if (!(error instanceof BlobPreconditionFailedError)) throw storageError();
    }
  } else if (!url && etag && await writeSlot(account, null, etag)) {
    return;
  }

  const pending = await getStoredPendingAnnotation(account);
  if (pending?.id === id) throw storageError();
}
